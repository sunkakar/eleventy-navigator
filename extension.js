// Eleventy Navigator — VS Code extension
// Provides "Go to Definition" (Ctrl/Cmd+click) for Eleventy include paths.

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');

// Matches the major Eleventy/Nunjucks/Liquid include-style tags.
// Captures: tag name in group 1, quoted path in group 2.
//   {% include "file" %}        (Nunjucks, Liquid)
//   {% extends "file" %}        (Nunjucks)
//   {% import "file" as m %}    (Nunjucks)
//   {% from "file" import m %}  (Nunjucks)
//   {% render "file" %}         (Liquid)
//   {% layout "file" %}         (some setups / Shopify Liquid)
//   {%- include "file" -%}      (whitespace control, also handled)
const TAG_RE = /\{%-?\s*(include|extends|import|from|render|layout)\s+["']([^"']+)["']/g;

// Front-matter layout line, e.g.:
//   layout: base.njk
//   layout: "layouts/base.njk"
const FRONTMATTER_LAYOUT_RE = /^\s*layout\s*:\s*["']?([^"'#\n\r]+?)["']?\s*$/;

class EleventyDefinitionProvider {
  /**
   * @param {vscode.TextDocument} document
   * @param {vscode.Position} position
   */
  async provideDefinition(document, position) {
    const line = document.lineAt(position.line).text;
    const col = position.character;
    const lineNum = position.line;

    // 1. Check templating tags on this line.
    TAG_RE.lastIndex = 0;
    let m;
    while ((m = TAG_RE.exec(line)) !== null) {
      const ref = m[2];
      // Find where the quoted path actually starts in the line.
      const pathStart = m.index + m[0].lastIndexOf(ref);
      const pathEnd = pathStart + ref.length;
      if (col >= pathStart && col <= pathEnd) {
        const originRange = new vscode.Range(lineNum, pathStart, lineNum, pathEnd);
        return this.resolveRef(ref, document, /*isLayout*/ m[1] === 'extends' || m[1] === 'layout', originRange);
      }
    }

    // 2. Check front-matter `layout:` (only inside the leading --- block).
    if (this.isInsideFrontMatter(document, lineNum)) {
      const fm = line.match(FRONTMATTER_LAYOUT_RE);
      if (fm) {
        const ref = fm[1].trim();
        const pathStart = line.indexOf(ref);
        const pathEnd = pathStart + ref.length;
        if (col >= pathStart && col <= pathEnd) {
          const originRange = new vscode.Range(lineNum, pathStart, lineNum, pathEnd);
          return this.resolveRef(ref, document, /*isLayout*/ true, originRange);
        }
      }
    }

    return null;
  }

  /** True if `lineNumber` sits between the opening --- and the closing --- of YAML front matter. */
  isInsideFrontMatter(document, lineNumber) {
    if (lineNumber === 0) return false;
    const first = document.lineAt(0).text.trim();
    if (first !== '---') return false;
    for (let i = 1; i < Math.min(document.lineCount, 200); i++) {
      const text = document.lineAt(i).text.trim();
      if (text === '---' || text === '...') {
        return lineNumber < i;
      }
    }
    return false;
  }

  /**
   * Resolve a reference string to a file on disk and return a LocationLink[].
   * Returning LocationLink lets us set `originSelectionRange` so VS Code
   * highlights the WHOLE quoted path (e.g. `partials/js.njk`) on hover,
   * not just the word fragment under the cursor.
   *
   * @param {string} ref
   * @param {vscode.TextDocument} document
   * @param {boolean} isLayout
   * @param {vscode.Range} originRange  Range to highlight in the source file.
   */
  async resolveRef(ref, document, isLayout, originRange) {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!workspaceFolder) return null;
    const root = workspaceFolder.uri.fsPath;

    const cfg = vscode.workspace.getConfiguration('eleventyNavigator');
    const inputDir = cfg.get('inputDir', '.');
    const includesDir = cfg.get('includesDir', '_includes');
    const layoutsDir = cfg.get('layoutsDir', '');
    const fallbackExts = cfg.get('fallbackExtensions', [
      '.njk', '.html', '.liquid', '.md', '.hbs', '.ejs', '.mustache', '.11ty.js', '.11ty.cjs'
    ]);
    const extraDirs = cfg.get('extraSearchDirs', []);

    const inputAbs = path.resolve(root, inputDir);
    const includesAbs = path.resolve(inputAbs, includesDir);
    const layoutsAbs = layoutsDir ? path.resolve(inputAbs, layoutsDir) : null;

    /** @type {string[]} */
    const bases = [];

    // Relative paths resolve against the current file's directory.
    if (ref.startsWith('./') || ref.startsWith('../')) {
      bases.push(path.dirname(document.uri.fsPath));
    } else {
      // Layout references prefer dir.layouts, then dir.includes.
      if (isLayout && layoutsAbs) bases.push(layoutsAbs);
      bases.push(includesAbs);
      // Fall through to input dir (covers things like `layout: layouts/base.njk`).
      bases.push(inputAbs);
      // Common conventions in case settings weren't configured.
      bases.push(path.join(root, '_includes'));
      bases.push(path.join(root, 'src', '_includes'));
      // User-provided extra dirs (relative to workspace root).
      for (const d of extraDirs) bases.push(path.resolve(root, d));
    }

    const hasExt = !!path.extname(ref);
    for (const base of bases) {
      const direct = path.resolve(base, ref);
      const found = await this.tryPath(direct, hasExt, fallbackExts);
      if (found) return this.makeLink(found, originRange);
    }

    return null;
  }

  async tryPath(candidate, hasExt, fallbackExts) {
    if (await isFile(candidate)) return candidate;
    if (!hasExt) {
      for (const ext of fallbackExts) {
        const withExt = candidate + ext;
        if (await isFile(withExt)) return withExt;
      }
    }
    return null;
  }

  makeLink(targetFsPath, originRange) {
    return [{
      originSelectionRange: originRange,
      targetUri: vscode.Uri.file(targetFsPath),
      targetRange: new vscode.Range(0, 0, 0, 0)
    }];
  }
}

function isFile(p) {
  return new Promise((resolve) => {
    fs.stat(p, (err, stats) => resolve(!err && stats.isFile()));
  });
}

function activate(context) {
  const provider = new EleventyDefinitionProvider();
  const selectors = [
    { language: 'njk', scheme: 'file' },
    { language: 'nunjucks', scheme: 'file' },
    { language: 'liquid', scheme: 'file' },
    { language: 'html', scheme: 'file' },
    { language: 'markdown', scheme: 'file' },
    { language: 'handlebars', scheme: 'file' }
  ];
  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider(selectors, provider)
  );
}

function deactivate() {}

module.exports = { activate, deactivate };

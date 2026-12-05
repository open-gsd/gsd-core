#!/usr/bin/env node
'use strict';

/**
 * lint-changeset-fragment-pin.cjs — a test or script must not read a
 * `.changeset/<name>.md` fragment from the repository by name (#6911).
 *
 * A release consumes every fragment into CHANGELOG.md and the back-merge of
 * that release carries the deletion, so a named read breaks it (#6911: ENOENT
 * plus lint-removed-but-needed). That lint only fires once the deletion is in
 * the diff; this one fires on the PR that adds the pin. Scans `.cjs`/`.js`/`.mjs`
 * under `tests/` and `scripts/` line by line. Exempt: `README.md`, comment-only
 * lines, temp-dir fixtures (no root token), and `// allow-changeset-pin: <reason>`.
 * Limit: a path assembled across statements is not seen (text heuristic).
 */

const fs = require('node:fs');
const path = require('node:path');
const { ExitError, runMain } = require('./lib/cli-exit.cjs');

const ROOT = path.join(__dirname, '..');
const SCAN_ROOTS = ['tests', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.worktrees', '.claude']);
const SOURCE_EXT = new Set(['.cjs', '.js', '.mjs']);

// `.changeset` then, within 80 chars and before any `)`, a `<name>.md` literal: the join form,
// the slash form, a backslash form and extra segments.
const FRAGMENT_RE = /\.changeset[^\n)]{0,80}?([\w.-]{1,200}\.md)\b/g;
// A repository-rooted base: any identifier holding "root", __dirname, or process.cwd().
const REPO_ROOT_RE = /\w{0,40}root\w{0,40}|__dirname|process\.cwd\(\)/i;
const ALLOW_RE = /allow-changeset-pin:\s*\S/;
const COMMENT_ONLY_RE = /^\s*(?:\/\/|\*|\/\*)/;

/**
 * Pure: every repository-rooted named-fragment reference in `content`.
 * @param {string} content
 * @returns {{ line: number, fragment: string }[]}
 */
function findViolations(content) {
  const lines = content.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const prev = lines[i - 1] || '';
    if (COMMENT_ONLY_RE.test(text)) continue; // prose naming a fragment is not a read
    // The root may sit on the previous line when the call wraps.
    if (!REPO_ROOT_RE.test(text) && !(REPO_ROOT_RE.test(prev) && !COMMENT_ONLY_RE.test(prev))) continue;
    // A marker exempts its own line, or the next one only when it stands alone in a comment line.
    if (ALLOW_RE.test(text) || (COMMENT_ONLY_RE.test(prev) && ALLOW_RE.test(prev))) continue;
    FRAGMENT_RE.lastIndex = 0;
    let m;
    while ((m = FRAGMENT_RE.exec(text)) !== null) {
      if (m[1] === 'README.md') continue;
      out.push({ line: i + 1, fragment: m[1] });
    }
  }
  return out;
}

function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && SOURCE_EXT.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

/**
 * Scan `tests/` and `scripts/` under `root`.
 * @param {string} root
 * @returns {{ file: string, line: number, fragment: string }[]}
 */
function scan(root) {
  const out = [];
  for (const sub of SCAN_ROOTS) {
    for (const abs of walk(path.join(root, sub))) {
      let content;
      try {
        content = fs.readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      for (const v of findViolations(content)) out.push({ file: rel, ...v });
    }
  }
  return out;
}

function main() {
  const violations = scan(ROOT);
  if (violations.length > 0) {
    const detail = violations.map((v) => `  ${v.file}:${v.line} -> .changeset/${v.fragment}`).join('\n');
    throw new ExitError(
      1,
      'lint-changeset-fragment-pin: a test or script reads a changeset fragment by name.\n'
        + 'A release deletes every .changeset/*.md (it moves into CHANGELOG.md), so the pin\n'
        + 'breaks the release back-merge (#6911). Read the note from any pending fragment or\n'
        + 'CHANGELOG.md, or enumerate .changeset/, or add `// allow-changeset-pin: <reason>`:\n'
        + detail,
    );
  }
  console.log('ok lint-changeset-fragment-pin: no test or script pins a changeset fragment by name');
}

module.exports = { findViolations, scan };

if (require.main === module) runMain(main);

#!/usr/bin/env node
'use strict';

/**
 * lint-changeset-fragment-pin.cjs — a test or script must not read a
 * `.changeset/<name>.md` fragment from the repository by name (#6911).
 *
 * ## Why
 *
 * A changeset fragment is deleted by design: a release consumes every
 * `.changeset/*.md` into CHANGELOG.md, and the back-merge of that release into
 * `next` carries the deletion. #6911: `tests/plan-phase-stall-detection.test.cjs`
 * read one named fragment from the repository root with readFileSync,
 * so the 1.24.0 back-merge went red (ENOENT in one shard, plus
 * lint-removed-but-needed in another) on a bot-authored PR no author was
 * waiting on. `lint-removed-but-needed` only fires once the deletion is in the
 * diff, which is the release back-merge, far from the PR that wrote the pin.
 * This lint fires on the PR that adds the pin.
 *
 * ## What this checks
 *
 * Every `.cjs`/`.js`/`.mjs` under `tests/` and `scripts/` is scanned line by
 * line for a repository-rooted path to one named fragment: `.changeset` as a
 * path segment followed by a `<name>.md` literal (`'.changeset', 'x.md'` or
 * `.changeset/x.md`), on a line that also names a repository root
 * (`REPO_ROOT`, `ROOT`, `repoRoot`, `__dirname`, `process.cwd()`). Fixtures a
 * test writes into its own temp directory are not repository-rooted and pass.
 * `README.md` is permanent and passes.
 *
 * Read the release note from "any pending fragment OR CHANGELOG.md" instead
 * (see the #5182 test), or enumerate the directory. A genuine exception carries
 * a trailing/preceding `// allow-changeset-pin: <reason>` comment.
 */

const fs = require('node:fs');
const path = require('node:path');
const { ExitError, runMain } = require('./lib/cli-exit.cjs');

const ROOT = path.join(__dirname, '..');
const SCAN_ROOTS = ['tests', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.worktrees', '.claude']);
const SOURCE_EXT = new Set(['.cjs', '.js', '.mjs']);

const FRAGMENT_RE = /\.changeset(?:['"`]\s{0,20},\s{0,20}['"`]|\/)([\w.-]{1,200}\.md)\b/g;
const REPO_ROOT_RE = /\b(?:REPO_ROOT|ROOT|repoRoot|__dirname)\b|process\.cwd\(\)/;
const ALLOW_RE = /allow-changeset-pin:\s*\S/;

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
    if (!REPO_ROOT_RE.test(text)) continue;
    if (ALLOW_RE.test(text) || ALLOW_RE.test(lines[i - 1] || '')) continue;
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

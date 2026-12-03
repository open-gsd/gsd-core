'use strict';

/**
 * stop-tracking-recipe-parity: every copy of the stop-tracking recipe carries the same guarded
 * commands in order (#5211). Was a test in tests/commit-files-pathspec.test.cjs that only read
 * markdown; it is a static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');

const RECIPE = 'if git -c diff.relative=false diff --cached --quiet --ignore-submodules=none -- \':!.planning\'; then git rm -r --cached .planning/ && git commit -m "chore: stop tracking planning docs"; else echo "unrelated staged paths; unstage them first" >&2; false; fi';
const COPIES = ['gsd-core/references/planning-config.md', 'docs/how-to/keep-planning-docs-private.md', 'docs/zh-CN/references/planning-config.md', 'docs/ja-JP/CONFIGURATION.md', 'docs/ko-KR/CONFIGURATION.md'];
const SCAN_DECLARATION = '# gsd-scan-ignore:';

const norm = (s) => s.replace(/;/g, ' ').replace(/\s+/g, ' ');

/** @returns {boolean} whether `md` holds the recipe; the scan declaration sits on the commit line only and is not part of it */
function holdsRecipe(md) {
  const stripped = splitLines(md).map((l) => (l.includes(SCAN_DECLARATION) ? l.slice(0, l.indexOf(SCAN_DECLARATION)) : l)).join('\n');
  return norm(stripped).includes(norm(RECIPE));
}

function run({ root }) {
  return COPIES.filter((f) => !holdsRecipe(fs.readFileSync(path.join(root, f), 'utf8'))).map((f) => ({
    file: f,
    line: 0,
    message: 'the stop-tracking recipe is missing or out of order',
  }));
}

module.exports = { name: 'stop-tracking-recipe-parity', run, holdsRecipe, RECIPE };

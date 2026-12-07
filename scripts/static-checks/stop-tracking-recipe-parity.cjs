'use strict';

/**
 * stop-tracking-recipe-parity: every doc that shows the stop-tracking recipe carries the same guarded
 * commands in order (#5211). Every scanned doc is judged by the copies it holds, so a new copy is
 * checked with no list to extend (ADR-3180). Was a test in tests/commit-files-pathspec.test.cjs
 * that only read markdown; it is a static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { PROMPT_ROOTS, listScanFiles } = require('../../tests/helpers/planning-add-guard.cjs');
const { SCAN_IGNORE_MARKER } = require('../../tests/helpers/shipped-command-scan.cjs');

const RECIPE = 'if git -c diff.relative=false diff --cached --quiet --ignore-submodules=none -- \':!.planning\'; then git rm -r --cached .planning/ && git commit -m "chore: stop tracking planning docs"; else echo "unrelated staged paths; unstage them first" >&2; false; fi';
const RECIPE_COMMAND = 'git rm -r --cached .planning/';
const RECIPE_COMMIT = 'git commit -m "chore: stop tracking planning docs"';
const DOC_ROOTS = [...PROMPT_ROOTS, 'docs'];
const SCAN_DECLARATION = `# ${SCAN_IGNORE_MARKER}`;

// Whitespace runs collapse to one space by a per-character split: no quantifier runs over the document.
// A `;` and a line break join alike; `&&` stays, it is the guard between the untrack and its commit.
const collapse = (s) => s.replace(/;/g, ' ').split(/\s/).filter(Boolean).join(' ');
// Without `&&` too, so a copy is found however its commands are joined.
const unjoined = (s) => collapse(s.replace(/&&/g, ' '));

// A copy is the untrack followed by a commit, or the recipe's own commit in any order; a lone mention of the `git rm` (a quoted warning) is neither.
const COPY = `${RECIPE_COMMAND} git commit`;

/** @returns {boolean} whether every copy of the recipe in `md` is the whole guarded one */
function holdsRecipe(md) {
  // The scan declaration sits on the commit line only and is not part of the recipe.
  const text = (splitLines(md).map((l) => (l.includes(SCAN_DECLARATION) ? l.slice(0, l.indexOf(SCAN_DECLARATION)) : l)).join('\n'));
  const count = (norm, part) => norm(text).split(norm(part)).length - 1;
  const recipes = count(collapse, RECIPE);
  return [COPY, RECIPE_COMMIT].every((part) => count(unjoined, part) === recipes);
}

function run({ root }) {
  return listScanFiles(root, DOC_ROOTS).sort().filter((f) => !holdsRecipe(fs.readFileSync(path.join(root, f), 'utf8'))).map((f) => ({
    file: f,
    line: 0,
    message: 'the stop-tracking recipe is missing or out of order',
  }));
}

module.exports = { name: 'stop-tracking-recipe-parity', run, holdsRecipe, RECIPE };

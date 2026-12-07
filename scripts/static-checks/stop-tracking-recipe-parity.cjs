'use strict';

/**
 * stop-tracking-recipe-parity: every doc that shows the stop-tracking recipe carries the same guarded
 * commands in order (#5211). A doc holds the recipe when it holds the `git rm` command of it, so a new
 * copy is checked with no list to extend (ADR-3180). Was a test in tests/commit-files-pathspec.test.cjs
 * that only read markdown; it is a static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { PROMPT_ROOTS, listScanFiles } = require('../../tests/helpers/planning-add-guard.cjs');

const RECIPE = 'if git -c diff.relative=false diff --cached --quiet --ignore-submodules=none -- \':!.planning\'; then git rm -r --cached .planning/ && git commit -m "chore: stop tracking planning docs"; else echo "unrelated staged paths; unstage them first" >&2; false; fi';
const RECIPE_COMMAND = 'git rm -r --cached .planning/';
const DOC_ROOTS = [...PROMPT_ROOTS, 'docs'];
const SCAN_DECLARATION = '# gsd-scan-ignore:';

// Whitespace runs collapse to one space by a per-character split: no quantifier runs over the document.
const norm = (s) => s.replace(/;|&&/g, ' ').split(/\s/).filter(Boolean).join(' ');

/** @returns {boolean} whether `md` shows the recipe command at all */
const showsRecipe = (md) => norm(md).includes(RECIPE_COMMAND);

// A copy is the untrack followed by its commit; a lone mention of the `git rm` (a quoted warning) is not one.
const COPY = `${RECIPE_COMMAND} git commit`;

/** @returns {boolean} whether `md` holds the recipe and every copy in it is the whole guarded one */
function holdsRecipe(md) {
  // The scan declaration sits on the commit line only and is not part of the recipe.
  const text = norm(splitLines(md).map((l) => (l.includes(SCAN_DECLARATION) ? l.slice(0, l.indexOf(SCAN_DECLARATION)) : l)).join('\n'));
  const [recipes, copies] = [RECIPE, COPY].map((part) => text.split(norm(part)).length - 1);
  return recipes > 0 && recipes === copies;
}

function run({ root }) {
  return listScanFiles(root, DOC_ROOTS).sort().filter((f) => {
    const md = fs.readFileSync(path.join(root, f), 'utf8');
    return showsRecipe(md) && !holdsRecipe(md);
  }).map((f) => ({
    file: f,
    line: 0,
    message: 'the stop-tracking recipe is missing or out of order',
  }));
}

module.exports = { name: 'stop-tracking-recipe-parity', run, holdsRecipe, RECIPE };

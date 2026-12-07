'use strict';

/**
 * commit-condition-line: every shipped prompt that stages test files guards that commit with a
 * condition line (#5211). With no test files the pathspec is empty and the commit would take the whole
 * index; the condition covers its own fence only. Was a test in tests/commit-files-pathspec.test.cjs
 * that only read markdown; it is a static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { scanFencedBlocks } = require('../../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { PROMPT_ROOTS, listScanFiles } = require('../../tests/helpers/planning-add-guard.cjs');

/** @returns {string[]} the problems of every test-file commit guard in `md` */
function conditionLineProblems(md) {
  const lines = splitLines(md);
  const blocks = scanFencedBlocks(lines);
  // A fence inside a list item is indented, and so is its condition line.
  const trimmed = lines.map((l) => l.trimStart());
  return trimmed.flatMap((line, add) => {
    if (!/^git add \{test[ _]files\}/.test(line)) return [];
    const blk = blocks.find((b) => b.openLineIdx === add - 1);
    const problems = [];
    // `If ... test ... commit`, found by position so no quantifier or length cap runs over the line.
    const cond = trimmed[add - 3] ?? '';
    const test = cond.indexOf('test');
    if (!(blk?.infoString === 'bash' && cond.startsWith('If ') && test !== -1 && cond.indexOf('commit', test) !== -1)) problems.push('a condition line must precede the test-file commit');
    if (blk && lines.slice(add, blk.closeLineIdx).some((l) => l.includes('gsd_run query commit'))) problems.push('the test-file fence must hold no other commit');
    return problems;
  });
}

function run({ root }) {
  return listScanFiles(root, PROMPT_ROOTS).sort().flatMap((f) => conditionLineProblems(fs.readFileSync(path.join(root, f), 'utf8')).map((message) => ({ file: f, line: 0, message })));
}

module.exports = { name: 'commit-condition-line', run, conditionLineProblems };

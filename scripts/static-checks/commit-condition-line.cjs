'use strict';

/**
 * commit-condition-line: add-tests.md and validate-phase.md guard the test-file commit with a
 * condition line (#5211). With no test files the pathspec is empty and the commit would take the whole
 * index; the condition covers its own fence only. Was a test in tests/commit-files-pathspec.test.cjs
 * that only read markdown; it is a static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { scanFencedBlocks } = require('../../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');

const FILES = ['gsd-core/workflows/add-tests.md', 'gsd-core/workflows/validate-phase.md'];

/** @returns {string[]} the problems of the test-file commit guard in `md` */
function conditionLineProblems(md) {
  const lines = splitLines(md);
  const add = lines.findIndex((l) => /^git add \{test[ _]files\}/.test(l));
  const blk = scanFencedBlocks(lines).find((b) => b.openLineIdx === add - 1);
  const fence = blk ? lines.slice(add, blk.closeLineIdx) : [];
  const problems = [];
  if (!(add > 2 && blk?.infoString === 'bash' && /^If .{0,200}test.{0,200}commit/.test(lines[add - 3]))) problems.push('a condition line must precede the test-file commit');
  if (fence.some((l) => l.includes('gsd_run query commit'))) problems.push('the test-file fence must hold no other commit');
  return problems;
}

function run({ root }) {
  return FILES.flatMap((f) => conditionLineProblems(fs.readFileSync(path.join(root, f), 'utf8')).map((message) => ({ file: f, line: 0, message })));
}

module.exports = { name: 'commit-condition-line', run, conditionLineProblems };

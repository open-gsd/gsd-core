'use strict';

/**
 * wip-worktree-root-note: WIP and recovery examples that use `-- .` say they run from the worktree
 * root (#5211). The example lines are what the agent runs, so the root note beside `-- .` is the
 * shipped contract. Was a test in tests/commit-files-pathspec.test.cjs that only read markdown; it is
 * a static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');

const FILES = ['gsd-core/workflows/execute-phase.md', 'agents/gsd-executor.md', 'pi/package-agents/gsd-executor.md'];

const KIND = Object.freeze({ NO_EXAMPLE: 'no-example', NO_ROOT_NOTE: 'no-root-note', NO_STAGE_ALL: 'no-stage-all' });

/** @returns {{kind: string, message: string}[]} the problems of the `-- .` example lines of `md` */
function wipRootNoteProblems(md) {
  const hits = splitLines(md).filter((l) => /git add -A( --)? \.?.{0,200}git commit .{0,200} -- \./.test(l));
  if (hits.length === 0) return [{ kind: KIND.NO_EXAMPLE, message: 'no `git add -A ... git commit ... -- .` example line' }];
  return hits.flatMap((l) => [
    ...(l.includes("# from THIS worktree's root") ? [] : [{ kind: KIND.NO_ROOT_NOTE, message: `example lacks the worktree-root note: ${l}` }]),
    ...(l.includes('git add -A -- .') ? [] : [{ kind: KIND.NO_STAGE_ALL, message: `example does not stage with \`git add -A -- .\`: ${l}` }]),
  ]);
}

function run({ root }) {
  return FILES.flatMap((f) => wipRootNoteProblems(fs.readFileSync(path.join(root, f), 'utf8')).map(({ message }) => ({ file: f, line: 0, message })));
}

module.exports = { name: 'wip-worktree-root-note', run, wipRootNoteProblems, KIND };

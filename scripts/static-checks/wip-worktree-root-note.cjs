'use strict';

/**
 * wip-worktree-root-note: WIP and recovery examples that use `-- .` say they run from the worktree
 * root (#5211). The example lines are what the agent runs, so the root note beside `-- .` is the
 * shipped contract. An example is one shell command line with `git add -A` before `git commit ... -- .`,
 * read from the shell tokenizer (ADR-3180), not from a character window. Was a test in
 * tests/commit-files-pathspec.test.cjs that only read markdown; it is a static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { tokenize } = require('../../tests/helpers/shipped-command-scan.cjs');

const { PROMPT_ROOTS, listScanFiles } = require('../lib/scan-files.cjs');

// The files that must hold the example; any other shipped prompt that holds one is held to the same note.
const REQUIRED_FILES = ['gsd-core/workflows/execute-phase.md', 'agents/gsd-executor.md', 'pi/package-agents/gsd-executor.md'];

const KIND = Object.freeze({ NO_EXAMPLE: 'no-example', NO_ROOT_NOTE: 'no-root-note', NO_STAGE_ALL: 'no-stage-all' });

// The words of a line, and of each quoted word that holds a command (`echo "1. git add ... && git commit ..."`); a leading backtick of an inline code span is not part of `git`.
const wordsOf = (line, depth = 0) => tokenize(line).flatMap((t) => [
  t.op ? t.value : t.value.replace(/^`/, ''),
  ...(depth < 2 && !t.op && !t.redir && /\s/.test(t.value) ? wordsOf(t.value, depth + 1) : []),
]);
const startsWith = (w, i, seq) => seq.every((s, n) => w[i + n] === s);

/** @returns {{kind: string, line: number, message: string}[]} the problems of the `-- .` example lines of `md` (1-based `line`; 0 when no example exists) */
function wipRootNoteProblems(md) {
  const hits = splitLines(md).flatMap((l, i) => {
    const w = wordsOf(l);
    const add = w.findIndex((_, n) => startsWith(w, n, ['git', 'add', '-A']));
    const commit = w.findIndex((_, n) => n > add && startsWith(w, n, ['git', 'commit']));
    if (add === -1 || commit === -1) return [];
    const rest = w.slice(commit);
    const stop = rest.findIndex((x) => x === '&&' || x === '||' || x === ';' || x === '|');
    const argv = stop === -1 ? rest : rest.slice(0, stop);
    return argv.some((x, n) => x === '--' && argv[n + 1] === '.') ? [{ l, w, line: i + 1 }] : [];
  });
  if (hits.length === 0) return [{ kind: KIND.NO_EXAMPLE, line: 0, message: 'no `git add -A ... git commit ... -- .` example line' }];
  return hits.flatMap(({ l, w, line }) => [
    ...(l.includes("# from THIS worktree's root") ? [] : [{ kind: KIND.NO_ROOT_NOTE, line, message: `example lacks the worktree-root note: ${l}` }]),
    ...(w.some((_, n) => startsWith(w, n, ['git', 'add', '-A', '--', '.'])) ? [] : [{ kind: KIND.NO_STAGE_ALL, line, message: `example does not stage with \`git add -A -- .\`: ${l}` }]),
  ]);
}

function run({ root }) {
  const files = [...new Set([...REQUIRED_FILES, ...listScanFiles(root, PROMPT_ROOTS)])].sort();
  return files.flatMap((f) => wipRootNoteProblems(fs.readFileSync(path.join(root, f), 'utf8'))
    .filter(({ kind }) => kind !== KIND.NO_EXAMPLE || REQUIRED_FILES.includes(f))
    .map(({ line, message }) => ({ file: f, line, message })));
}

module.exports = { name: 'wip-worktree-root-note', run, wipRootNoteProblems, KIND, REQUIRED_FILES };

'use strict';

// execute-phase's close_phase_todos step stages the pending/ deletion alongside the completed/ destination (#2415)
// and, since #4208, names each moved todo instead of passing the two directories to --files (a --files entry alone
// cannot record a deletion, #2014). Since #7879 the verb `todos close-phase` does the move and the commit. It does not
// use `git mv`, so untracked todos and non-git .planning dirs still work. cleanup.md routes its moved-away archive
// directories through --files-removed, not --files, while the destinations and STATE.md stay under --files. Was
// tests/close-phase-todos-stage-deletion.test.cjs.

// The step body with bash comment lines removed, so a rationale comment naming `git mv` does not count.
const withoutComments = (stepBody) => stepBody.replace(/^[ \t]{0,200}#[^\n]{0,2000}$/gm, '');

// `git mv` as two consecutive words, however much whitespace (spaces, tabs, newlines) lies between them: a linear
// walk over the words, so a long gap cannot hide the command. `git` and `mv` keep the word boundaries of `\bgit` and `mv\b`.
function hasGitMv(text) {
  const isWord = (ch) => ch !== undefined && /\w/.test(ch);
  const words = [];
  let current = '';
  for (const ch of text) {
    if (/\s/.test(ch)) { // any whitespace (non-breaking space, U+2028, U+3000 included), as the old `\s` was
      if (current !== '') words.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current !== '') words.push(current);
  for (let i = 0; i + 1 < words.length; i++) {
    const git = words[i];
    const mv = words[i + 1];
    if (git.endsWith('git') && !isWord(git[git.length - 4]) && mv.startsWith('mv') && !isWord(mv[2])) return true;
  }
  return false;
}

// The cleanup.md archive commit line, split into the --files half and the --files-removed half.
function archiveCommit(text) {
  const line = text.split('\n').find((l) => /gsd_run\s{1,20}query\s{1,20}commit\b/.test(l) && l.includes('--files-removed'));
  if (!line) return { error: 'cleanup.md must commit the archive via gsd_run query commit ... --files-removed' };
  const [added, removed] = line.split('--files-removed');
  return { line, added, removed };
}

const onArchive = (check) => (text) => {
  const archive = archiveCommit(text);
  return archive.error || check(archive);
};

module.exports = {
  id: 'close-phase-todos-stage-deletion',
  issue: '#2415',
  check(ctx) {
    // Since #7879 the step calls one verb. tests/execute-run-gates.process.test.cjs ("todos of this phase move to
    // completed, others stay") holds the move. No verb test holds the committed deletion, so this contract holds the
    // two file lists of the verb's commit.
    ctx.doc('gsd-core/workflows/execute-phase.md').step('close_phase_todos')
      .has('gsd_run query todos close-phase', 'close_phase_todos must close the todos through todos close-phase')
      .satisfies((body) => !hasGitMv(withoutComments(body)) || 'a git mv command', 'close_phase_todos must NOT use git mv as the move command: it fails on untracked todos and on non-git .planning dirs');

    ctx.doc('src/commands.cts')
      .has("'--files', ...added, path.join(planningDir(ctx), 'STATE.md')", 'todos close-phase must commit the completed/ destinations and STATE.md under --files')
      .has("'--files-removed', ...removed,", 'todos close-phase must commit the pending/ deletions under --files-removed');

    ctx.doc('gsd-core/workflows/cleanup.md')
      .satisfies(onArchive((archive) => {
        for (const dir of ['${PLANNING_ROOT}/phases/', '${PLANNING_ROOT}/quick/']) {
          if (!archive.removed.includes(dir)) return `${dir} is not under --files-removed`;
          if (archive.added.includes(dir)) return `${dir} is under --files`;
        }
        return true;
      }), 'the archive commit must route the moved-away directories through --files-removed, not --files (a directory under --files sweeps in concurrent writes)')
      .satisfies(onArchive((archive) => {
        if (!/--files\s/.test(archive.added)) return 'the additive half does not carry --files';
        if (!archive.added.includes('${PLANNING_ROOT}/milestones/')) return 'the milestones destination is not under --files';
        return archive.added.includes('${PLANNING_ROOT}/STATE.md') || 'STATE.md is not under --files';
      }), 'the destinations and STATE.md must stay under --files, which cannot record a deletion');
  },
};

'use strict';

// #5482: the placeholder rows that tests/gate-predicate-evaluator.test.cjs (the check) and
// tests/gate-predicate-evaluator.process.test.cjs (the real shell) share. `@` is the braced placeholder `${NAME}`, `%` the bare `$NAME`.

const spell = (template, name) => template.replaceAll('@', `\${${name}}`).replaceAll('%', `$${name}`);

// Each row makes `sh` print its placeholder in plain double quotes, so the real shell proves the check keeps them.
const ALLOWED = [
  'echo "@"',
  'echo "%"',
  'echo "@/x" "@"',
  'echo "it\'s" "@"',
  'echo "a # b" "@"',
  'echo \\" "@"',
  'echo "${x:-@}"',
  'echo "@"; echo \'single\' "it\'s"',
  'd="@"; echo "$d"',
  'd="@"; echo "$(echo "$d")"',
  'ids="@"; for id in $ids; do echo "$id"; done',
  "sh -c 'echo \"$1\"' sh \"@\"",
  'd="@"; eval \'echo "$d"\'',
  // A single-quoted script word, or an argument of eval or trap, reads the variable from the environment of the inner shell.
  "sh -c 'echo \"@\"'", "sh -c 'echo \"%\"'", "bash -ec 'echo \"@\"'", "eval 'echo \"@\"'", "trap 'echo \"@\"' EXIT", "find . -prune -exec sh -c 'echo \"@\"' \\;",
  'echo "@" | tr "\\n" "\\0" | xargs -0 echo',
  'echo "@" | xargs -0r echo',
  'echo "@" | xargs -r0 echo',
  'echo "@" | xargs -n 1 -0 echo',
  'echo "@"; xargs -s 100 -0 echo < /dev/null',
  'echo "@"; xargs -L 1 -0 echo < /dev/null',
  'echo "@"; xargs -E x -0 echo < /dev/null',
  'echo "@"; xargs -a /dev/null -0 echo',
  'echo "@"; xargs --max-procs 2 -0 echo < /dev/null',
  'echo "@"; xargs --max-lines 1 -0 echo < /dev/null',
  'echo "@"; xargs --max-chars 99999 -0 echo < /dev/null',
  'echo "@"; xargs --arg-file /dev/null -0 echo < /dev/null',
  'grep -c x /dev/null; echo "@"',
  'eval true && echo "@"',
  'eval true & echo "@"',
  'eval true <&0; echo "@"',
  'echo "uses xargs" "@"',
  'A="eval x" echo "@"',
  'echo x >&2; eval true; echo "@"',
  "trap 'rm -f tmp' EXIT; echo \"@\"",
  'sh -c true; echo "@"',
  'echo "@"; bash scripts/check.sh -c "@"',
  'echo "@"; bash -eo pipefail check.sh "@"',
  'echo "@"; bash -oo pipefail errexit check.sh -c "@"',
  'echo "@"; bash --noprofile -c "a" "@"',
  'echo "@"; sh -c "a" -c "@"',
  'echo "@"; bash -c[ "echo @"',
  'echo "@"; bash \'-c`\' "echo @"',
  'echo "@"; bash -c{ "echo @"',
  'echo "@"; bash -[c "echo @"',
  'echo "@"; bash \'-`c\' "echo @"',
  'echo "@"; bash -{c "echo @"',
  'grep -q "xargs rm" "@"; echo "@"',
  'echo "@"; sh -c',
  'echo "@"; sh -c "" "@"',
  'echo "@"; xargs -0 -- echo < /dev/null',
  'echo \\\n"@"',
  'echo "$\\\nd" "@"',
];

// The rows come from the docs (ADR-2008, gate-predicates.md). `hazard` says what a real shell does with the refused
// spelling when the value is hostile: `words` (the value splits or globs) or `code` (the value runs as a command). The
// two tests after the parity test show it in a shell, so each row guards a hazard that the shell makes. The two
// refusals that guard none (nested quotes in `$(...)`, a comment line before the command) are in CONSERVATIVE below.
const PAIRS = [
  { hazard: 'words', refused: 'for id in $GSD_PHASE_REQ_IDS; do :; done', rewrite: 'ids="${GSD_PHASE_REQ_IDS}"; for id in $ids; do :; done' },
  { hazard: 'words', refused: 'sh -c \'test -d $GSD_PHASE_DIR\'', rewrite: 'sh -c \'test -d "$GSD_PHASE_DIR"\'' },
  { hazard: 'code', refused: 'sh -c "test -d ${GSD_PHASE_DIR}"', rewrite: 'sh -c \'test -d "$1"\' sh "${GSD_PHASE_DIR}"' },
  { hazard: 'code', refused: 'eval "test -d \\"${GSD_PHASE_DIR}\\""', rewrite: 'd="${GSD_PHASE_DIR}"; eval \'test -d "$d"\'' },
  { hazard: 'code', refused: 'trap "rm ${GSD_PHASE_DIR}" EXIT', rewrite: 'd="${GSD_PHASE_DIR}"; trap \'rm "$d"\' EXIT' },
  { hazard: 'words', refused: 'echo "${GSD_PHASE_DIR}" | xargs ls', rewrite: 'printf \'%s\\0\' "${GSD_PHASE_DIR}" | xargs -0 ls' },
];
const CONSERVATIVE = [
  { refused: 'test -z "$(ls -A "${GSD_PHASE_DIR}")"', rewrite: 'd="${GSD_PHASE_DIR}"; test -z "$(ls -A "$d")"' },
  { refused: '# note\ntest -d "${GSD_PHASE_DIR}"', rewrite: 'test -d "${GSD_PHASE_DIR}" # note' },
];

module.exports = { spell, ALLOWED, PAIRS, CONSERVATIVE };

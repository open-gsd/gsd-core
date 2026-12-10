'use strict';

// #5482: the placeholder rows that tests/gate-predicate-evaluator.test.cjs (the check) and
// tests/gate-predicate-evaluator.process.test.cjs (the real shell) share. `@` is the braced placeholder `${NAME}`, `%` the bare `$NAME`.

const spell = (template, name) => template.replaceAll('@', `\${${name}}`).replaceAll('%', `$${name}`);

// Each row makes `sh` print its placeholder in plain double quotes, so the real shell proves the check keeps them.
const ALLOWED = [
  'echo "@"',
  'echo "@/x" "@"',
  'echo "%" "%/x"',
  'echo "@" "@"',
  'grep -c x /dev/null; echo "@"',
  'eval true && echo "@"',
  'eval true & echo "@"',
  'eval true <&0; echo "@"',
  'echo x >&2; eval true; echo "@"',
  'sh -c true; echo "@"',
  'echo "@" || true',
];

// The PAIRS rows come from the docs (ADR-2008, gate-predicates.md); ADR_2008_COMMAND below does not. `hazard` says what a real shell does with the refused
// spelling when the value is hostile: `words` (the value splits or globs) or `code` (the value runs as a command). The
// two tests after the parity test show it in a shell, so each row guards a hazard that the shell makes.
const PAIRS = [
  { hazard: 'words', refused: 'for id in $GSD_GATE_PHASE_REQ_IDS; do :; done', rewrite: 'sh check.sh "${GSD_GATE_PHASE_REQ_IDS}"' },
  { hazard: 'words', refused: 'sh -c \'test -d $GSD_GATE_PHASE_DIR\'', rewrite: 'sh check.sh "${GSD_GATE_PHASE_DIR}"' },
  { hazard: 'code', refused: 'sh -c "test -d ${GSD_GATE_PHASE_DIR}"', rewrite: 'sh check.sh "${GSD_GATE_PHASE_DIR}"' },
  { hazard: 'code', refused: 'eval "test -d \\"${GSD_GATE_PHASE_DIR}\\""', rewrite: 'sh check.sh "${GSD_GATE_PHASE_DIR}"' },
  { hazard: 'code', refused: 'trap "rm ${GSD_GATE_PHASE_DIR}" EXIT', rewrite: 'sh check.sh "${GSD_GATE_PHASE_DIR}"' },
  { hazard: 'words', refused: 'echo "${GSD_GATE_PHASE_DIR}" | xargs ls', rewrite: 'ls "${GSD_GATE_PHASE_DIR}"' },
  // Correct commands that the check cannot prove: no hazard, so only the unit test runs them.
  { hazard: 'none', refused: 'test -d "${GSD_GATE_PHASE_DIR}" # exists', rewrite: 'test -d "${GSD_GATE_PHASE_DIR}"' },
  { hazard: 'none', refused: 'test -z "$(ls -A "${GSD_GATE_PHASE_DIR}")"', rewrite: 'sh check.sh "${GSD_GATE_PHASE_DIR}"' },
];

// Accepted row from a source that does not know this check: the gate command of the #5318 amendment, verbatim from the
// base copy of docs/adr/2008-command-exit-zero-gate.md, written and merged before the check (#5482) existed.
const ADR_2008_COMMAND = 'node checks/pre-ship.js "$GSD_GATE_PHASE_DIR" "$GSD_GATE_PHASE_NUMBER" "$GSD_GATE_PHASE_REQ_IDS"';

module.exports = { spell, ALLOWED, PAIRS, ADR_2008_COMMAND };

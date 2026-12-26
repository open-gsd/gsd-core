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

// PAIRS is the parity table of the docs examples (ADR-2008, gate-predicates.md): each refused spelling is refused and its
// rewrite passes. It does not prove the check on its own; the independent rows below do that. `hazard` says what a real shell does with the refused
// spelling when the value is hostile: `words` (the value splits or globs) or `code` (the value runs as a command). The
// shell tests in tests/gate-predicate-evaluator.process.test.cjs show it, so each row guards a hazard that the shell makes.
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

// Rows from sources that do not know this check. The accepted one is the command of the #4354 path-containment test in
// tests/check-predicate.test.cjs. The refused one is the VALIDATION.md probe of gsd-core/workflows/plan-phase.md,
// with its PHASE_DIR renamed to the gate variable.
const INDEPENDENT_COMMAND = 'test -f "$GSD_GATE_PHASE_DIR/marker.txt"';
const INDEPENDENT_REFUSED = 'test -f "${GSD_GATE_PHASE_DIR}/${PADDED_PHASE}-VALIDATION.md" && echo "VALIDATION_CREATED=true" || echo "VALIDATION_CREATED=false"';

module.exports = { spell, ALLOWED, PAIRS, INDEPENDENT_COMMAND, INDEPENDENT_REFUSED };

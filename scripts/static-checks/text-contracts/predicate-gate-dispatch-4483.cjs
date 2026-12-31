'use strict';

// Each of these loop points dispatches its predicate gate through `gsd_exec` (#4483): `check predicate`, or for the
// points of execute-phase `check hook-gate`, which reads the predicate itself (#7879; its phase values are held by
// tests/execute-run-gates.process.test.cjs). Only the
// presence of the call is judged here: rule R3 of lint-shipped-contract judges the flags of every such call and
// rule R4 the values they carry (ADR-4909). Was tests/check-predicate-dispatch-phase-flags-4483.test.cjs.
// Limit: it sees the text of a call, so one inside `echo` or `if false` counts.

const { shellFences } = require('../../lib/shipped-markdown.cjs');

// The text without what no one runs: HTML comments, and the comment lines of its shell fences.
function liveText(text) {
  const lines = text.replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r\n?|\n/);
  for (const { startLine, body } of shellFences(lines.join('\n'))) {
    body.split('\n').forEach((line, i) => {
      if (/^\s*#/.test(line)) lines[startLine + i] = '';
    });
  }
  return lines.join('\n');
}

const WORKFLOWS = 'gsd-core/workflows';
// [loop point, file under gsd-core/workflows, the verb of the call]
const LOOP_POINTS = [
  ['execute:post', 'execute-phase/steps/verify-phase-goal.md', 'check hook-gate'],
  ['plan:post', 'plan-phase/steps/plan-post-gates.md'],
  ['plan:pre', 'plan-phase/steps/plan-pre-dispatch.md'],
  ['ship', 'ship.md'],
  ['verify:pre', 'verify-work.md'],
  ['execute:wave:post', 'execute-phase/steps/wave-post-gate-hooks.md', 'check hook-gate'],
  ['execute:pre', 'execute-phase/steps/pre-execute-gate-hooks.md', 'check hook-gate'],
];

module.exports = {
  id: 'predicate-gate-dispatch-4483',
  issue: '#4483',
  check(ctx) {
    for (const [loopPoint, file, verb = 'check predicate'] of LOOP_POINTS) {
      ctx.doc(`${WORKFLOWS}/${file}`).satisfies(
        (text) => liveText(text).includes(`gsd_exec ${verb}`) || `no ${verb} dispatch found`,
        `the ${loopPoint} loop point must dispatch its predicate gate`,
      );
    }
  },
};

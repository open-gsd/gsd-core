'use strict';

// #6533 (ADR-6178 D3): a hook finds a quick task's work through `check evaluation-scope --quick <id>`, which matches
// commits whose message names the quick id. The /gsd-quick executor prompt therefore requires every commit subject
// to name the task as `<type>(quick-<quick_id>): …`, the form Step 8 already uses, with `quick-${quick_id}` in the
// place gsd-executor's own format puts `{phase}-{plan}`. tests/quick-execution-contexts.test.cjs shows that commits
// in that form resolve through the resolver.

const QUICK = 'gsd-core/workflows/quick.md';
const STEP_6 = '**Step 6: Spawn executor**';
const RULE = '- Every commit subject names this task as `<type>(quick-${quick_id}): <description>`: put `quick-${quick_id}` where your commit format puts `{phase}-{plan}`';

module.exports = {
  id: 'quick-executor-commit-subject',
  issue: '#6533',
  check(ctx) {
    ctx.doc(QUICK).satisfies((text) => {
      const step6 = text.indexOf(STEP_6);
      const spawn = text.indexOf('subagent_type="gsd-executor"', step6);
      if (step6 === -1 || spawn === -1) return 'no executor spawn in Step 6';
      const prompt = text.slice(step6, spawn);
      const constraints = prompt.lastIndexOf('<constraints>');
      const end = prompt.indexOf('</constraints>', constraints);
      if (constraints === -1 || end === -1) return 'no <constraints> block in the executor prompt';
      return prompt.slice(constraints, end).includes(RULE) || 'the rule is not in the executor constraints';
    }, 'the /gsd-quick executor prompt must require the `<type>(quick-<quick_id>): …` commit subject');
  },
};

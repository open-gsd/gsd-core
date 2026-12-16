'use strict';

/**
 * #6533 (ADR-6178): the quick-hook text contracts. The shipped tree passes each; each mutation below, made to a copy
 * of the quick workflows, is exactly the findings named.
 *
 * `quick-legacy-hook-dispatch` is the text half of the compatibility test (tests/quick-hooks-compat.test.cjs): the
 * legacy render calls of /gsd-quick and /gsd-quick-batch, where they sit and which kinds they dispatch.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');

const ROOT = path.join(__dirname, '..');
const WORKFLOWS = path.join('gsd-core', 'workflows');
const COPIED = ['quick.md', 'quick', 'quick-batch.md', 'quick-batch'];

/** A tree holding `contract` and the quick workflows, with `edits` ({ file: (text) => text }) applied. */
function makeTree(t, contract, edits) {
  const root = createTempDir('gsd-quick-hooks-contract-');
  t.after(() => cleanup(root));
  const dir = path.join(root, 'contracts');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'static-checks', 'text-contracts', `${contract}.cjs`), path.join(dir, `${contract}.cjs`));
  for (const entry of COPIED) {
    fs.cpSync(path.join(ROOT, WORKFLOWS, entry), path.join(root, WORKFLOWS, entry), { recursive: true });
  }
  for (const [rel, edit] of Object.entries(edits)) {
    const abs = path.join(root, ...rel.split('/'));
    const before = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
    const after = edit(before);
    assert.notEqual(after, before, `the mutation must change ${rel}`);
    fs.writeFileSync(abs, after);
  }
  return { root, dir };
}

/** The text with exactly one occurrence of `from` replaced by `to`. */
const replaceOnce = (from, to) => (text) => {
  assert.equal(text.split(from).length, 2, `expected ${JSON.stringify(from)} exactly once`);
  return text.replace(from, () => to);
};

// A temporary tree holds just one contract, so the engine's shipped-count minimum is lowered to that one.
const messages = (tree) => textContracts.run({ ...tree, minContracts: 1 }).map((f) => f.message);

const QUICK = 'gsd-core/workflows/quick.md';
const LEGACY_PLAN_PRE_LINE = /^PLAN_PRE_HOOKS_JSON=\$\(gsd_run loop render-hooks plan:pre[^\n]*$/m;
const LEGACY_EXECUTE_POST_LINE = /^EXECUTE_POST_HOOKS_JSON=\$\(gsd_run loop render-hooks execute:post[^\n]*$/m;
const lineOf = (text, re) => {
  const m = re.exec(text);
  assert.ok(m, `no line matches ${re}`);
  return m[0];
};

describe('quick-legacy-hook-dispatch (#6533)', () => {
  const CONTRACT = 'quick-legacy-hook-dispatch';

  test('theShippedTreePasses: the legacy quick render calls keep their v1.21.0 places and kinds', () => {
    assert.deepEqual(textContracts.run({ root: ROOT, only: [CONTRACT], minContracts: 1 }), []);
  });

  const MUTATIONS = [
    ['aThirdLegacyQuickCall', {
      'gsd-core/workflows/quick/steps/quick-verification.md': replaceOnce('**Step 6.5: Verification (only when `$VALIDATE_MODE`)**', '**Step 6.5: Verification (only when `$VALIDATE_MODE`)**\n\n```bash\nVERIFY_PRE_HOOKS_JSON=$(gsd_run loop render-hooks verify:pre --raw)\n```'),
    }, /exactly one legacy render call at plan:pre and one at execute:post/],
    ['planPreInsideASection', {
      [QUICK]: (text) => {
        const line = lineOf(text, LEGACY_PLAN_PRE_LINE);
        return replaceOnce(`${line}\n\`\`\`\n`, `${line}\n\`\`\`\n<!-- /gsd:section -->\n`)(replaceOnce('**Step 5: Spawn planner (quick mode)**\n', '**Step 5: Spawn planner (quick mode)**\n<!-- gsd:section id="x" when="flag:--validate" -->\n')(text));
      },
    }, /outside every gsd:section \(the call sits inside a gsd:section block\)/],
    ['planPreDispatchesSteps', {
      [QUICK]: replaceOnce('Reuse this snapshot for revisions; do not render again.', 'Reuse this snapshot for revisions; do not render again. Dispatch every `kind == "step"` entry first.'),
    }, /never steps or gates \(the plan:pre snapshot dispatches a step or gate\)/],
    ['revisionRendersAgain', {
      'gsd-core/workflows/quick/steps/plan-checker-loop.md': replaceOnce('Reuse the `PLAN_PRE_HOOKS_JSON` snapshot captured by Quick Step 5; do not render hooks again.', 'Render the hooks again.'),
    }, /the revision planner must reuse the Step 5 snapshot/],
    ['executePostOutsideFull', {
      [QUICK]: replaceOnce('Skip this step entirely if `$FULL_MODE` is false.\n', ''),
    }, /only under --full\) and dispatch steps only \(the call is not in Step 6\.25 after its --full skip\)/],
    ['executePostDispatchesGates', {
      [QUICK]: replaceOnce('The code-review specialization below is one such hook', 'Then dispatch every `kind == "gate"` entry. The code-review specialization below is one such hook'),
    }, /dispatch steps only \(Step 6\.25 dispatches a gate\)/],
    ['aSecondLegacyBatchCall', {
      'gsd-core/workflows/quick-batch/steps/merge-wave.md': (text) => `${text}\n\`\`\`bash\nEXECUTE_POST_HOOKS_JSON=$(gsd_run loop render-hooks execute:post --raw)\n\`\`\`\n`,
    }, /exactly one legacy render call, at plan:pre \(legacy calls at: execute:post, plan:pre\)/],
    ['batchStopsInjecting', {
      'gsd-core/workflows/quick-batch/steps/planner-wave.md': replaceOnce('inject only active entries with `kind == "contribution"`', 'inject only active entries with `kind == "step"`'),
    }, /feed contributions into each planner prompt/],
    ['aResumeGuardedLegacyCall', {
      [QUICK]: (text) => {
        const line = lineOf(text, LEGACY_EXECUTE_POST_LINE);
        return replaceOnce(line, `[ -z "$RESUME_SLUG" ] && ${line}`)(text);
      },
    }, /no legacy render call may be skipped on a resumed run \(resume-guarded: execute:post\)/],
  ];
  for (const [name, edits, expected] of MUTATIONS) {
    test(`${name} is exactly one finding`, (t) => {
      const found = messages(makeTree(t, CONTRACT, edits));
      assert.equal(found.length, 1, found.join('\n'));
      assert.match(found[0], expected);
    });
  }

  test('anAnnotatedCallIsNotALegacyCall: a `--context quick` render beside the legacy one is no finding', (t) => {
    const found = messages(makeTree(t, CONTRACT, {
      [QUICK]: replaceOnce('**Step 5: Spawn planner (quick mode)**\n', '**Step 5: Spawn planner (quick mode)**\n\n```bash\nQ=$(gsd_run loop render-hooks plan:pre --context quick --quick "${quick_id}" --quick-modes "$QUICK_MODES" --raw)\n```\n'),
    }));
    assert.deepEqual(found, []);
  });
});

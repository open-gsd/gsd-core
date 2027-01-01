'use strict';

/**
 * #6533, #6534 (ADR-6178): the quick-hook text contracts. The shipped tree passes each; each mutation below, made to a copy
 * of the quick workflows, is exactly the findings named.
 *
 * `quick-legacy-hook-dispatch` is the text half of the compatibility test (tests/quick-hooks-compat.test.cjs): the
 * legacy render calls of /gsd-quick and /gsd-quick-batch, where they sit and which kinds they dispatch.
 * `quick-annotated-hook-dispatch` holds the annotated call sites (their guards, places, arguments and stop report)
 * and `quick-executor-commit-subject` the executor prompt's commit-subject rule. `quick-mode-gated-hooks` holds the
 * `discuss:*` and `verify:*` call sites and the flag gates in front of them.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');

const ROOT = path.join(__dirname, '..');
const WORKFLOWS = path.join('gsd-core', 'workflows');
const COPIED = ['quick.md', 'quick', 'quick-batch.md', 'quick-batch'];
const REFERENCE = path.join('gsd-core', 'references', 'loop-hook-dispatch.md');
const COMMAND = path.join('commands', 'gsd', 'quick.md');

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
  for (const file of [REFERENCE, COMMAND]) fs.cpSync(path.join(ROOT, file), path.join(root, file));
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

/** Each contract's shipped-tree pass, its mutations (each exactly one finding) and their expected messages. */
function contractSuite(contract, summary, mutations, issue = '#6533') {
  describe(`${contract} (${issue})`, () => {
    test(`theShippedTreePasses: ${summary}`, () => {
      assert.deepEqual(textContracts.run({ root: ROOT, only: [contract], minContracts: 1 }), []);
    });
    for (const [name, edits, expected] of mutations) {
      test(`${name} is exactly one finding`, (t) => {
        const found = messages(makeTree(t, contract, edits));
        assert.equal(found.length, 1, found.join('\n'));
        assert.match(found[0], expected);
      });
    }
  });
}

const VERIFICATION = 'gsd-core/workflows/quick/steps/quick-verification.md';
const CHECKER = 'gsd-core/workflows/quick/steps/plan-checker-loop.md';
const PLANNER_WAVE = 'gsd-core/workflows/quick-batch/steps/planner-wave.md';
const DISPATCH_REFERENCE = 'gsd-core/references/loop-hook-dispatch.md';
const ANNOTATED_EXECUTE_POST_LINE = /^QUICK_EXECUTE_POST_JSON=""; [^\n]*$/m;
const ANNOTATED_PLAN_PRE_LINE = /^QUICK_PLAN_PRE_JSON=""; [^\n]*$/m;
const TASK_JSON_LINE = /^QUICK_TASK_JSON=""; [^\n]*$/m;
/** Drops the last line that matches `re` before the fence's own call line `callRe`: that fence loses it, no other does. */
const withoutInFence = (re, callRe) => (text) => {
  const call = text.search(callRe);
  const at = [...text.slice(0, call).matchAll(new RegExp(re.source, 'gm'))].at(-1);
  assert.ok(call !== -1 && at && at.index > text.lastIndexOf('```bash', call));
  return text.slice(0, at.index) + text.slice(at.index + at[0].length + 1);
};
/** The shipped quick.md. */
const shippedQuick = () => fs.readFileSync(path.join(ROOT, QUICK), 'utf8').replace(/\r\n/g, '\n');
/** The task-file call with the lines above it that read the typed arguments and the description. */
const taskJsonLines = (text) => {
  const from = text.lastIndexOf('QUICK_RESUMED=""; case', text.search(TASK_JSON_LINE));
  const line = lineOf(text, TASK_JSON_LINE);
  assert.ok(from !== -1);
  return text.slice(from, text.indexOf(line) + line.length);
};
const FENCES = { taskJson: TASK_JSON_LINE, planPre: ANNOTATED_PLAN_PRE_LINE, executePost: ANNOTATED_EXECUTE_POST_LINE };
const PLANNER_PROMPT_LINE = /^\{If `QUICK_PLAN_PRE_JSON` has an active entry[^\n]*$/m;
const ARGUMENTS = 'Give a command step or query gate `--quick "${quick_id}" --quick-modes "${QUICK_MODES}"` in place of `--phase`';
const withLine = (re, edit) => (text) => replaceOnce(lineOf(text, re), edit(lineOf(text, re)))(text);

contractSuite('quick-annotated-hook-dispatch', 'the annotated /gsd-quick call sites keep their guards, places and arguments', [
  ['aLegacyQuickCallWithoutContext', {
    [QUICK]: withLine(LEGACY_PLAN_PRE_LINE, (l) => l.replace(' --context quick-legacy', '')),
  }, /every legacy \/gsd-quick render call must name --context quick-legacy \(unnamed: plan:pre\)/],
  ['theBatchCallWithoutContext', {
    [PLANNER_WAVE]: replaceOnce(' --context quick-batch-legacy', ''),
  }, /must name --context quick-batch-legacy \(unnamed: plan:pre\)/],
  ...Object.entries(FENCES).flatMap(([name, callRe]) => ['QUICK_RESUMED', 'QUICK_MODES'].map((v) => [`${name}ReadsNo${v}`, {
    [QUICK]: withoutInFence(new RegExp(`^${v}=""; [^\\n]*$`), callRe),
  }, new RegExp(`from the typed arguments before the call \\(no ${v} from the arguments: `)])),
  ['resumeReadFromAnEarlierFence', {
    [QUICK]: (text) => text.replace(/^QUICK_RESUMED=""; case [^\n]*$/m, 'QUICK_RESUMED="$RESUME_SLUG"'),
  }, /\(no QUICK_RESUMED from the arguments: QUICK_TASK_JSON/],
  ['theDescriptionFromAnEarlierFence', {
    [QUICK]: replaceOnce('[ -n "$QUICK_RESUMED" ] || DESCRIPTION=$(cat "$DESCRIPTION_FILE")\n', ''),
  }, /with the description on stdin \(the fence does not read DESCRIPTION_FILE\)/],
  ['anUnguardedExecutePost', {
    [QUICK]: withLine(ANNOTATED_EXECUTE_POST_LINE, (l) => l.replace('QUICK_EXECUTE_POST_JSON=""; [ -n "$QUICK_RESUMED" ] || ', '')),
  }, /skipped when \$QUICK_RESUMED is set.* \(not skipped when \$QUICK_RESUMED is set: /],
  ['aFailedPlanPreRenderContinues', {
    [QUICK]: withLine(ANNOTATED_PLAN_PRE_LINE, (l) => l.replace(/ \|\| \{ .*exit 1; \}.*$/, ' || true')),
  }, /stop the task when it fails \(a failed call does not stop the task: /],
  ['theTaskJsonOnArgv', {
    [QUICK]: withLine(TASK_JSON_LINE, (l) => l.replace(`printf '%s' "$DESCRIPTION" | gsd_run quick-tasks-task-json`, 'gsd_run quick-tasks-task-json --task "$DESCRIPTION"')),
  }, /with the description on stdin \(the description is not on stdin\)/],
  ['aSecondTaskJsonCall', {
    [VERIFICATION]: (text) => `${text}\n\`\`\`bash\n${taskJsonLines(shippedQuick())}\n\`\`\`\n`,
  }, /quick-tasks-task-json exactly once \(2 calls\)/],
  ['planPreStepsAfterThePlanner', {
    [QUICK]: replaceOnce('In registry order, before the planner spawns,', 'In registry order, after the planner returns,'),
  }, /steps and gates before the planner, contributions into it \(steps and gates are not dispatched before the planner\)/],
  ['thePlannerPromptLosesThem', {
    [QUICK]: withLine(PLANNER_PROMPT_LINE, () => ''),
  }, /contributions into it \(the planner prompt does not inject them\)/],
  ['theRevisionPlannerLosesThem', {
    [CHECKER]: withLine(PLANNER_PROMPT_LINE, () => ''),
  }, /the revision planner prompt must carry the annotated planner contributions/],
  ['executePostUnderFull', {
    [QUICK]: replaceOnce('<!-- gsd:quick-cell host=quick point=execute:post', 'Skip this block if `$FULL_MODE` is false.\n<!-- gsd:quick-cell host=quick point=execute:post'),
  }, /whatever the flags, before Step 6\.25 \(gated on \$FULL_MODE\)/],
  ['executePostAfterAFailedMerge', {
    [QUICK]: replaceOnce('When the executor or the merge-back failed, dispatch nothing.', ''),
  }, /whatever the flags, before Step 6\.25 \(no success condition\)/],
  ['executePostWithoutTheExecutorsSuccess', {
    [QUICK]: replaceOnce('the executor returned success, the summary exists', 'the summary exists'),
  }, /whatever the flags, before Step 6\.25 \(no success condition\)/],
  ['executePostPassesPhase', {
    [QUICK]: (text) => {
      const at = text.indexOf('QUICK_EXECUTE_POST_JSON=""');
      const from = text.indexOf(ARGUMENTS, at);
      assert.ok(from !== -1);
      return text.slice(0, from) + 'Give a command step or query gate `--phase "${quick_id}"`' + text.slice(from + ARGUMENTS.length);
    },
  }, /quick arguments in place of --phase.* \(execute:post: no quick arguments\)/],
  ['executePostGivesEveryGateTheQuickContext', {
    [QUICK]: (text) => {
      const from = text.indexOf('agent-verdict gate', text.indexOf('QUICK_EXECUTE_POST_JSON=""'));
      assert.ok(from !== -1);
      return text.slice(0, from) + text.slice(from).replace('agent-verdict gate', 'gate');
    },
  }, /\(execute:post: the quick context for the wrong hooks\)/],
  ['executePostBeforeTheMergeBack', {
    [QUICK]: (text) => {
      const from = text.indexOf('**Annotated `execute:post` (ADR-6178 D2):**');
      const to = text.indexOf('**Gate stop (ADR-6178 D2):**', from);
      assert.ok(from !== -1 && to !== -1);
      const block = text.slice(from, to);
      return replaceOnce('**Step 6: Spawn executor**\n', `**Step 6: Spawn executor**\n\n${block}`)(text.slice(0, from) + text.slice(to));
    },
  }, /whatever the flags, before Step 6\.25 \(not after the merge-back and summary check, before Step 6\.25\)/],
  ['theTaskJsonAfterTheDiscussion', {
    [QUICK]: (text) => {
      const line = taskJsonLines(text);
      return replaceOnce('**Step 5: Spawn planner (quick mode)**\n', `\`\`\`bash\n${line}\n\`\`\`\n\n**Step 5: Spawn planner (quick mode)**\n`)(replaceOnce(`${line}\n`, '')(text));
    },
  }, /after Step 4 and before the first stage.* \(not between Step 4 and the discussion stage\)/],
  ['theLegacyPlanPreFirst', {
    [QUICK]: (text) => {
      const line = lineOf(text, LEGACY_PLAN_PRE_LINE);
      return replaceOnce('**Annotated hooks (ADR-6178 D2):**', `\`\`\`bash\n${line}\n\`\`\`\n\n**Annotated hooks (ADR-6178 D2):**`)(replaceOnce(`${line}\n`, '')(text));
    },
  }, /must sit in Step 5 before the legacy one.* \(not in Step 5 before the legacy call\)/],
  ['theStopReportWithoutTheGateMessage', {
    [QUICK]: replaceOnce('names the gate and its message', 'names the gate'),
  }, /skip every later step \(missing: its message\)/],
  ['planPreWithoutTheGateStop', {
    [QUICK]: replaceOnce(' A gate that stops the task, or a failed render above, follows **Gate stop (ADR-6178 D2):** in Step 6.', ''),
  }, /a gate stop its stop report \(plan:pre: no gate stop\)/],
  ...['a failed annotated render', 'names the gate', 'the render error', '`${QUICK_DIR}`', 'the commits left behind', 'not recorded', 'First remove the description file', 'Skip every later step', 'after a stop at `plan:pre`, the rest of Step 5 and Step 6 too'].map((part) => [`theStopReportWithout ${part}`, {
    [QUICK]: replaceOnce(part, 'something'),
  }, new RegExp(`skip every later step \\(missing: ${escapeRegex(part)}\\)`)]),
  ['theTaskFileNotCommitted', {
    [QUICK]: withLine(/^- If `\$\{QUICK_DIR\}\/\$\{quick_id\}-TASK\.json` exists[^\n]*$/m, () => ''),
  }, /Step 8 must commit <quick_id>-TASK\.json and DESCRIPTION\.md/],
  ['theStopReportOffersResume', {
    [QUICK]: replaceOnce('does not offer `/gsd:quick resume', 'offers `/gsd:quick resume'),
  }, /offer no resume, remove the description file and skip every later step \(missing: does not offer/],
  ['theStatusLineWithoutTheHookNote', {
    'commands/gsd/quick.md': withLine(/^\{If `resume\.has_task_file` is true: [^\n]*$/m, () => ''),
  }, /must say that a resumed run does not evaluate annotated hooks and gates again \(the status display has no note\)/],
  ['theResumedRunSaysNothing', {
    [QUICK]: withLine(/^if \[ -n "\$QUICK_RESUMED" \] && \[ -f [^\n]*$/m, () => ''),
  }, /must say that a resumed run does not evaluate annotated hooks and gates again \(Step 4 prints no note\)/],
  ['theGapsRerunUndefined', {
    [VERIFICATION]: replaceOnce('run Step 6 again under the same isolation', 'run the executor again'),
  }, /the gaps_found re-run must be Step 6 again/],
  ['anEmptyScopeIsAFailure', {
    [DISPATCH_REFERENCE]: replaceOnce('nothing to evaluate', 'a failure'),
  }, /an empty resolved scope is nothing to evaluate.* \(missing: nothing to evaluate\)/],
  ...['A `query` gate gets', 'A `predicate` gate gets neither', 'An `agentVerdict` gate gets'].map((part) => [`theReferenceWithout ${part}`, {
    [DISPATCH_REFERENCE]: replaceOnce(part, 'something'),
  }, new RegExp(`what each form of a gate's check gets \\(missing: ${escapeRegex(part)}\\)`)]),
]);

const COMMIT_RULE = '- Every commit subject names this task as `<type>(quick-${quick_id}): <description>`: put `quick-${quick_id}` where your commit format puts `{phase}-{plan}`';
contractSuite('quick-executor-commit-subject', 'the executor prompt requires the quick commit subject', [
  ['theRuleRemoved', {
    [QUICK]: replaceOnce(`${COMMIT_RULE}\n`, ''),
  }, /must require the `<type>\(quick-<quick_id>\): …` commit subject \(the rule is not in the executor constraints\)/],
  ['theRuleNamesThePhase', {
    [QUICK]: replaceOnce(COMMIT_RULE, COMMIT_RULE.replace('`<type>(quick-${quick_id}): <description>`', '`<type>({phase}-{plan}): <description>`')),
  }, /\(the rule is not in the executor constraints\)/],
]);

const DISCUSSION = 'gsd-core/workflows/quick/steps/discussion-phase.md';
const GUARD = { [DISCUSSION]: 'Skip this step entirely if NOT `$DISCUSS_MODE`.\n', [VERIFICATION]: 'Skip this step entirely if NOT `$VALIDATE_MODE`.\n' };
const VERIFY_POST_LINE = /^QUICK_VERIFY_POST_JSON=""; [^\n]*$/m;
/** Moves the text from `from` up to `to` in front of the first `before`. */
const moved = (from, to, before) => (text) => {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  assert.ok(start !== -1 && end !== -1);
  const rest = text.slice(0, start) + text.slice(end);
  const at = rest.indexOf(before);
  assert.ok(at !== -1);
  return rest.slice(0, at) + text.slice(start, end) + rest.slice(at);
};
contractSuite('quick-mode-gated-hooks', 'the discuss:* and verify:* call sites keep their mode gates, places and target', [
  ...Object.entries(GUARD).flatMap(([file, guard]) => [
    [`theSkipGuardRemoved ${file}`, { [file]: replaceOnce(guard, '') }, /line 3 must be the skip guard on \$(?:DISCUSS|VALIDATE)_MODE/],
    [`theSkipGuardOnAnotherMode ${file}`, { [file]: replaceOnce(guard, guard.replace(/\$\w+/, '$FULL_MODE')) }, /line 3 must be the skip guard/],
  ]),
  ['fullImpliesNoDiscuss', {
    [QUICK]: replaceOnce('`$FULL_MODE=true`, `$DISCUSS_MODE=true`,', '`$FULL_MODE=true`,'),
  }, /Step 1 must map --discuss, --validate and --full .* \(missing: - `--full` flag/],
  ['fullImpliesNoValidate', {
    [QUICK]: replaceOnce('`$RESEARCH_MODE=true`, `$VALIDATE_MODE=true`', '`$RESEARCH_MODE=true`'),
  }, /\(missing: - `--full` flag/],
  ['theValidateFlagUnread', { [QUICK]: replaceOnce('- `--validate` flag → store `$VALIDATE_MODE=true`\n', '') }, /\(missing: - `--validate` flag/],
  ['theDiscussFlagUnread', { [QUICK]: replaceOnce('- `--discuss` flag → store `$DISCUSS_MODE=true`\n', '') }, /\(missing: - `--discuss` flag/],
  ['theThreeFlagsAreNotFull', {
    [QUICK]: replaceOnce('are all true, set `$FULL_MODE=true`', 'are all true, continue'),
  }, /\(missing: if `\$DISCUSS_MODE` and/],
  ...['DISCUSS', 'VALIDATE', 'FULL'].map((flag) => [`initQuickWithout${flag}`, {
    [QUICK]: withLine(/^INIT=\$\(gsd_run query init\.quick [^\n]*$/m, (l) => l.replace(` $${flag}_PARAM`, '')),
  }, /Step 2 must pass --discuss, --research, --validate and --full to init\.quick/]),
  ['discussPreAfterTheQuestions', {
    [DISCUSSION]: moved('**Annotated `discuss:pre`', '\nDisplay banner:', '**4.5b. Present gray areas**'),
  }, /discuss:pre must run before the first question.* \(discuss:pre is not before 4\.5a\)/],
  ['discussPreFeedsThePlanner', {
    [DISCUSSION]: replaceOnce('`into == "orchestrator"`', '`into == "planner"`'),
  }, /\(its contributions do not reach the orchestrator\)/],
  ['discussPostBeforeTheContext', {
    [DISCUSSION]: (text) => moved('**4.5e. ', '\u0000', '**4.5d. Write CONTEXT.md**')(`${text}\u0000`).replace('\u0000', ''),
  }, /\(discuss:post is not last, in 4\.5e\)/],
  ['allClearSkipsDiscussPost', {
    [DISCUSSION]: replaceOnce('skip 4.5c and 4.5d and go to 4.5e.', 'skip to Step 5.'),
  }, /\("All clear" skips discuss:post\)/],
  ['discussPostTakesAContribution', {
    [DISCUSSION]: (text) => `${text}\nInject every \`kind == "contribution"\` entry.\n`,
  }, /\(discuss:post takes a contribution\)/],
  ['verifyPreAfterTheVerifier', {
    [VERIFICATION]: moved('**Annotated `verify:pre`', 'Display banner:', 'Read verification status via'),
  }, /verify:pre must run before the verifier.* \(verify:pre is not before the verifier\)/],
  ['verifyPreFeedsTheVerifier', {
    [VERIFICATION]: replaceOnce('`into == "orchestrator"`', '`into == "verifier"`'),
  }, /\(its contributions do not reach the orchestrator\)/],
  ['verifyPreWithoutTheVerifierRule', {
    [VERIFICATION]: replaceOnce('Never put them into the `gsd-verifier` prompt', 'Use them'),
  }, /\(nothing keeps them out of the verifier prompt\)/],
  ['theVerifierPromptCarriesTheFragments', {
    [VERIFICATION]: replaceOnce('${AGENT_SKILLS_VERIFIER}\n', '${AGENT_SKILLS_VERIFIER}\n\n{each `fragment.inline` of the verify:pre entries}\n'),
  }, /\(the verifier prompt carries hook content\)/],
  ['verifyPostBeforeTheVerifier', {
    [VERIFICATION]: moved('**Annotated `verify:post`', '**Re-run executor to fix gaps', 'Display banner:'),
  }, /verify:post must run after the verifier.* \(verify:post is not after the verifier and the routing table\)/],
  ['thePassedRowSkipsVerifyPost', {
    [VERIFICATION]: replaceOnce('| `passed` | Run **Annotated', '| `passed` | Skip **Annotated'),
  }, /\(the passed row does not run it\)/],
  ...[['discussion-phase', 'quick-verification'], ['quick-verification', 'discussion-phase']].flatMap(([id, other]) => [
    [`${id} loadedUnderAnotherSection`, {
      [QUICK]: replaceOnce(`or \`"${id}"\` is in its`, `or \`"${other}"\` is in its`),
    }, /each mode-gated step file must load in its own section/],
    [`${id} loadsAnotherFile`, {
      [QUICK]: replaceOnce(`read and execute \`gsd-core/workflows/quick/steps/${id}.md\``, `read and execute \`gsd-core/workflows/quick/steps/${other}.md\``),
    }, /each mode-gated step file must load in its own section/],
  ]),
  ['verifyPostOnAnyVerdict', {
    [VERIFICATION]: withLine(VERIFY_POST_LINE, (l) => l.replace('[ "$STATUS" != passed ] || ', '')),
  }, /\(the call does not need the passed verdict\)/],
  ['verifyPostOnACarriedVerdict', {
    [VERIFICATION]: (text) => {
      const at = text.lastIndexOf('STATUS=$(gsd_run', text.search(VERIFY_POST_LINE));
      assert.ok(at !== -1);
      return text.slice(0, at) + text.slice(text.indexOf('\n', at) + 1);
    },
  }, /\(its block does not read the verdict\)/],
  ['verifyPostAfterHumanNeeded', {
    [VERIFICATION]: replaceOnce('| `human_needed` | Display', '| `human_needed` | Run **Annotated `verify:post`** below. Display'),
  }, /\(routed from: `passed`, `human_needed`\)/],
  ['passedSkipsVerifyPost', {
    [VERIFICATION]: replaceOnce('| `passed` | Run **Annotated `verify:post`** below, then store', '| `passed` | Store'),
  }, /\(routed from: no status\)/],
  ['acceptAsIsCountsAsPassed', {
    [VERIFICATION]: replaceOnce(', and after "Accept as-is", dispatch nothing', ', dispatch nothing'),
  }, /\(the text does not limit it to passed\)/],
  ['verifiedWithoutASecondRead', {
    [VERIFICATION]: replaceOnce('run the canonical status query above again', 'continue'),
  }, /\(the status is not read again after its hooks\)/],
  ['theSecondReadIsNotRouted', {
    [VERIFICATION]: replaceOnce('If the new `$STATUS` is not `passed`, take its row in the table', 'Report the new `$STATUS`'),
  }, /\(the status is not read again after its hooks\)/],
  ['theSecondReadBeforeTheHooks', {
    [VERIFICATION]: moved('A hook can change a file', '**Re-run executor to fix gaps', 'In registry order, dispatch every `kind == "step"` hook and evaluate every `kind == "gate"` hook from `QUICK_VERIFY_POST_JSON`'),
  }, /\(the status is not read again after its hooks\)/],
  ['theSecondReadDispatchesAgain', {
    [VERIFICATION]: replaceOnce(' Dispatch no `verify:post` hook again for this verifier run.', ''),
  }, /\(the second read can dispatch its hooks again\)/],
  ['thePassedRowIgnoresTheSecondRead', {
    [VERIFICATION]: replaceOnce(' if the status is still `passed`', ''),
  }, /\(the passed row ignores the second read\)/],
  ['verifyPostTakesAContribution', {
    [VERIFICATION]: (text) => `${text}\nInject every \`kind == "contribution"\` entry.\n`,
  }, /\(verify:post takes a contribution\)/],
  ['theGapsRerunSkipsTheVerifyHooks', {
    [VERIFICATION]: replaceOnce(' from its start, with its annotated `verify:*` hooks', ''),
  }, /each new verifier run must pass through verify:pre and verify:post again/],
  ['theVerifierRerunSkipsThem', {
    [VERIFICATION]: replaceOnce('also runs this step again from its start', 'spawns the verifier again'),
  }, /each new verifier run must pass through verify:pre and verify:post again/],
  ...['at `discuss:*`, `plan:pre`, `verify:*` or here', 'After a stop at `discuss:*`, the research, Step 5 and Step 6 do not run', 'After a stop at `verify:*`, Step 7 and Step 8 do not run'].map((part) => [`theGateStopWithout ${part}`, {
    [QUICK]: replaceOnce(part, 'something'),
  }, new RegExp(`the gate stop must cover .* \\(missing: ${escapeRegex(part)}\\)`)]),
], '#6534');

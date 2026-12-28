'use strict';

/**
 * hooks/lib/agent-model-check.js — the Agent() model check behind hooks/gsd-agent-isolation-guard.js (#5328).
 *
 * Seam: `evaluateDispatch`, the exported core of the guard (isolation verdict first, then this check), and the
 * `resolve-execution` / `init --ws` CLI writers of the records the check reads. Cases that need a real process are in
 * tests/agent-model-check.process.test.cjs; the isolation rows of the same hook stay in
 * tests/gsd-agent-isolation-guard.test.cjs; fixtures are shared through tests/helpers/agent-isolation-guard-fixtures.cjs.
 */

process.env.GSD_TEST_MODE = '1';

const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { createTempDir, runGsdTools, runGsdToolsCaptured, cleanup, SESSION_ENV_KEYS } = require('./helpers.cjs');
const { REASON_CODE, REASON_INTERPOLATION_MAX_LEN } = require('../hooks/lib/isolation-deny-reason.js');
const {
  mkProject, writeConfig, parsedObject, ISSUE_CONFIG, PIN, PINNED, agentDispatch, modelProject, plantEscalation,
} = require('./helpers/agent-isolation-guard-fixtures.cjs');
const { carryDirOf } = require('./helpers/workstream-carry.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const ctxAt = (dir) => resolveProjectContext(dir, { explicit: dir });
const { platformSkip } = require('./helpers/bash-probe.cjs');
const { isolatedEnv, setEnvForTest } = require('./helpers/isolated-env.cjs');

describe('agent-model-check.js: #5328 — Agent() model vs resolved model', () => {
  const guardModule = require('../hooks/gsd-agent-isolation-guard.js');
  const { ESCALATION_WINDOW_MS, ESCALATION_SKEW_MS, escalationFile, sessionRoot, writeEscalation } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const WIN32 = process.platform === 'win32';
  // For tests that mock a module in this process to observe or steer the CLI.
  const spawnsTheCli = process.env.GSD_TEST_CLI_MODE === 'process'
    && 'GSD_TEST_CLI_MODE=process runs the CLI in a child, which an in-process mock cannot reach';
  // A runGsdTools result that must have succeeded, its error text in the failure.
  const succeeded = (r) => {
    assert.ok(r.success, r.error);
    return r;
  };
  // The reason the owner (sessionRoot) gives when a CLI run in `cwd` names the project `root`.
  const rootMismatch = (t, root, cwd) => {
    const cwdMock = t.mock.method(process, 'cwd', () => fs.realpathSync(cwd));
    let reason;
    assert.throws(() => sessionRoot(fs.realpathSync(root)), (e) => { reason = e.message; return true; });
    cwdMock.mock.restore();
    return reason;
  };
  // RULESET.TESTS isolation: a child env with a fresh home, PINNED and `override` on top (CONTRIBUTING.md isolatedEnv).
  const childEnv = (t, override = {}) => {
    const home = createTempDir('gsd-aig-home-');
    t.after(() => cleanup(home));
    return isolatedEnv({ home, override: { ...PINNED, ...override } });
  };
  const WORKTREE = { isolation: 'worktree' };
  let project;

  beforeEach((t) => {
    setEnvForTest(t, { GSD_RUNTIME: undefined });
    isolateSessionEnv(t); // the check reads GSD_WORKSTREAM and the session variables of process.env
  });

  const setup = (t, config) => (project = modelProject(t, config));
  const dispatch = (subagent_type, model, extra) => agentDispatch(project, subagent_type, model, extra);
  const recorded = () => fs.existsSync(escalationFile(project, 'gsd-executor'));
  const recordOf = () =>
    parsedObject(fs.readFileSync(escalationFile(project, 'gsd-executor'), 'utf8'));
  const escalate = (cwd = project, env = PINNED) =>
    runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], cwd, env);
  const executorAt = (ms) =>
    evaluate(dispatch('gsd-executor', 'opus', WORKTREE), { now: () => ms }).action;
  const evaluate = (payload, clock) => guardModule.evaluateDispatch(payload, { clock: clock || { now: () => PIN } });
  const dispatchVerdict = (m) => evaluate(dispatch('gsd-planner', m));
  const atPin = { now: () => PIN };

  test('mismatch warns; matching alias or full id allows', (t) => {
    setup(t);
    const w = evaluate(dispatch('gsd-executor', 'opus', WORKTREE));
    assert.equal(w.action, 'warn');
    assert.equal(w.reasonCode, REASON_CODE.AGENT_MODEL_MISMATCH);
    assert.equal(evaluate(dispatch('gsd-executor', 'sonnet', WORKTREE)).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-executor', 'claude-sonnet-4-6', WORKTREE)).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-verifier', 'opus')).action, 'warn');
    assert.equal(evaluate(dispatch('gsd-plan-checker', 'opus')).action, 'warn');
    assert.equal(evaluate(dispatch('gsd-plan-checker', 'sonnet')).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-planner', 'opus')).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'warn');
  });

  // The TDD gate split (#4696) dispatches gsd-executor on the model of a gate key on purpose.
  for (const gate of ['tdd-red', 'tdd-green-refactor']) {
    test(`deny allows the ${gate} gate model of the executor`, (t) => {
      const config = (model) => ({
        ...ISSUE_CONFIG,
        hooks: { agent_model_guard: 'deny' },
        workflow: { tdd_mode: true },
        model_overrides: { [`gsd-executor:${gate}`]: model },
      });
      setup(t, config('opus'));
      assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE)).action, 'allow');
      assert.equal(evaluate(dispatch('gsd-executor', 'sonnet', WORKTREE)).action, 'allow');
      const other = evaluate(dispatch('gsd-executor', 'haiku', WORKTREE));
      assert.equal(other.action, 'block');
      assert.deepEqual(other.expected, ['sonnet', 'opus']);
      assert.equal(evaluate(dispatch('gsd-executor', null, WORKTREE)).action, 'block');
      assert.equal(evaluate(dispatch('gsd-verifier', 'opus')).action, 'block', 'the gate keys are the executor\'s only');
      setup(t, config('inherit'));
      assert.equal(evaluate(dispatch('gsd-executor', null, WORKTREE)).action, 'allow');
      assert.equal(evaluate(dispatch('gsd-executor', 'haiku', WORKTREE)).action, 'block');
    });
  }

  test('a blank or non-string gate value is no entry, so deny still blocks', (t) => {
    for (const value of [5, true, '  ']) {
      setup(t, { ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' }, model_overrides: { 'gsd-executor:tdd-red': value } });
      const v = evaluate(dispatch('gsd-executor', 'haiku', WORKTREE));
      assert.equal(v.action, 'block', JSON.stringify(value));
      assert.deepEqual(v.expected, ['sonnet'], JSON.stringify(value));
    }
  });

  // allow-test-rule: source-text-is-the-product see #5328
  test('the guard accepts exactly the gate keys the TDD gate split dispatches on', () => {
    const { TDD_GATES } = require('../hooks/lib/agent-model-check.js');
    const workflow = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'tdd-gate-split-dispatch.md'), 'utf8');
    const keys = [...workflow.matchAll(/\$\{TDD_EXECUTOR_TYPE\}:([a-z-]{1,40})/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(keys)].sort(), [...TDD_GATES].sort());
  });

  test('omitted model warns; unguarded tools are untouched', (t) => {
    setup(t);
    assert.equal(evaluate(dispatch('gsd-executor', null, WORKTREE)).action, 'warn');
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'sonnet'), tool_name: 'Bash' }).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'warn', 'control: Agent');
  });

  test('the verdict\'s passedKind tells a non-string model from no model', (t) => {
    setup(t, { ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } });
    for (const [model, kind] of [[5, 'non-string'], [null, 'non-string'], [[], 'non-string'], [undefined, 'none'], ['', 'none'], ['sonnet', 'model']]) {
      const got = evaluate({ ...dispatch('gsd-planner'), tool_input: { subagent_type: 'gsd-planner', ...(model === undefined ? {} : { model }) } });
      assert.equal(got.action, 'block', JSON.stringify(model));
      assert.equal(got.passedKind, kind, JSON.stringify(model));
    }
  });

  test('resolve-execution --attempt 1 records the escalated model; guard allows it only for that agent', (t) => {
    setup(t);
    const r = escalate();
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).model, 'opus');
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), atPin).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-verifier', 'opus'), atPin).action, 'warn', 'record is per agent type');
  });

  test('an escalation record legitimises only a model of its own tier family', (t) => {
    for (const [guard, refused] of [[undefined, 'warn'], ['deny', 'block']]) {
      setup(t, { ...ISSUE_CONFIG, ...(guard ? { hooks: { agent_model_guard: guard } } : {}) });
      plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: PIN });
      const as = (model) => evaluate(dispatch('gsd-executor', model, WORKTREE), atPin).action;
      assert.equal(as('opus'), 'allow', `${guard}: the recorded model`);
      assert.equal(as('claude-opus-4-8'), 'allow', `${guard}: a full id of the recorded tier`);
      assert.equal(as('haiku'), refused, `${guard}: another tier than the record and the sonnet baseline`);
    }
  });

  test('--attempt records nothing where the tier resolves a model of the baseline family', (t) => {
    setup(t, { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, tier_models: { light: 'haiku', standard: 'sonnet', heavy: 'claude-sonnet-4-5' } } });
    const r = succeeded(escalate());
    assert.equal(parsedObject(r.output).model, 'claude-sonnet-4-5', 'the escalation resolved the same-family id');
    assert.equal(recorded(), false, 'no record: the family did not change');
    setup(t);
    succeeded(escalate());
    assert.equal(recorded(), true, 'positive control: a heavier tier family records');
  });

  test('resolve-execution without --attempt writes no escalation record', (t) => {
    setup(t);
    const r = runGsdTools(['resolve-execution', 'gsd-executor'], project);
    assert.ok(r.success, r.error);
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), false);
    succeeded(escalate());
    assert.equal(recorded(), true, 'positive control: --attempt writes it');
  });

  test('stale escalation record is ignored (clock seam)', (t) => {
    setup(t);
    const writtenAt = 1_000_000;
    plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: writtenAt });
    const at = (ms) => ({ now: () => writtenAt + ms });
    assert.equal(ESCALATION_WINDOW_MS, 10 * 60 * 1000, 'the documented window, as a literal');
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), at(ESCALATION_WINDOW_MS - 1)).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), at(ESCALATION_WINDOW_MS)).action, 'warn');
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), at(ESCALATION_WINDOW_MS + 1)).action, 'warn');
  });

  test('future-dated record tolerance: allowed above -ESCALATION_SKEW_MS, refused at and below', (t) => {
    setup(t);
    const writtenAt = 1_000_000;
    plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: writtenAt });
    const at = (age) => ({ now: () => writtenAt + age });
    assert.equal(ESCALATION_SKEW_MS, 5000, 'the documented skew, pinned as a literal');
    for (const [age, want] of [[-(ESCALATION_SKEW_MS - 1), 'allow'], [-ESCALATION_SKEW_MS, 'warn'], [-(ESCALATION_SKEW_MS + 1), 'warn']]) {
      assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), at(age)).action, want, `age ${age}`);
    }
  });

  test('echoed model cap: limit-1 and limit characters shown whole, limit+1 cut to the limit', (t) => {
    setup(t);
    const cap = REASON_INTERPOLATION_MAX_LEN;
    for (const n of [cap - 1, cap, cap + 1]) {
      assert.equal(dispatchVerdict('y'.repeat(n)).passed, 'y'.repeat(Math.min(n, cap)), `n=${n}`);
    }
  });

  test('property: an escalation record is honoured iff -ESCALATION_SKEW_MS < age < ESCALATION_WINDOW_MS', (t) => {
    setup(t);
    const writtenAt = 1_000_000;
    plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: writtenAt });
    fc.assert(fc.property(fc.integer({ min: -20_000, max: ESCALATION_WINDOW_MS + 20_000 }), (age) => {
      const got = evaluate(dispatch('gsd-executor', 'opus', WORKTREE), { now: () => writtenAt + age }).action;
      return got === (age > -ESCALATION_SKEW_MS && age < ESCALATION_WINDOW_MS ? 'allow' : 'warn');
    }));
  });

  test('an escalation record is honoured unless both sides know different sessions', (t) => {
    setup(t);
    const now = 1_000_000;
    plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: now, session: 's1' });
    const at = { now: () => now };
    const as = (session_id) => evaluate({ ...dispatch('gsd-executor', 'opus', WORKTREE), session_id }, at).action;
    assert.equal(as('s1'), 'allow');
    assert.equal(as('s2'), 'warn');
    assert.equal(as(undefined), 'allow', 'unknown dispatching session never narrows');
    plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: now });
    assert.equal(as('s2'), 'allow', 'a session-less record counts: only two known, different sessions refuse');
    assert.equal(as(undefined), 'allow', 'neither side has a session');
  });

  test('resolve-execution --attempt records the session it ran in', (t) => {
    setup(t);
    succeeded(escalate(project, { CLAUDE_CODE_SESSION_ID: 'sess-x' }));
    assert.equal(recordOf().session, 'sess-x');
  });

  test('non-claude runtime and non-GSD project are skipped', (t) => {
    setup(t, { ...ISSUE_CONFIG, runtime: 'codex' });
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'allow');
    const plain = createTempDir('gsd-aig-model-nogsd-');
    t.after(() => cleanup(plain));
    const payload = (cwd) =>
      ({ tool_name: 'Agent', cwd, tool_input: { subagent_type: 'gsd-planner', model: 'sonnet' } });
    assert.equal(evaluate(payload(plain)).action, 'allow');
    writeConfig(project, JSON.stringify(ISSUE_CONFIG));
    assert.equal(evaluate(payload(project)).action, 'warn', 'control: a claude GSD project');
  });

  test('GSD_RUNTIME outranks config.runtime: one runtime chain decides whether the guard runs', (t) => {
    setup(t, { ...ISSUE_CONFIG, runtime: 'codex' });
    setEnvForTest(t, { GSD_RUNTIME: 'claude' });
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'warn');
  });

  test('a plugin-namespaced agent type is checked and escalated under its bare name', (t) => {
    setup(t);
    assert.equal(evaluate(dispatch('evil:gsd-planner', 'sonnet')).action, 'allow', "another plugin's agent is no GSD agent");
    assert.equal(evaluate(dispatch('gsd-core:gsd-planner', 'sonnet')).action, 'warn');
    assert.equal(evaluate(dispatch('gsd-core:gsd-planner', 'opus')).action, 'allow');
    plantEscalation(project, 'gsd-planner', { model: 'sonnet', written_at: PIN });
    assert.equal(evaluate(dispatch('gsd-core:gsd-planner', 'sonnet'), atPin).action, 'allow');
  });

  test('isolation block wins over a model mismatch', (t) => {
    setup(t, { ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } });
    const d = evaluate(dispatch('gsd-executor', 'opus'));
    assert.equal(d.action, 'block');
    assert.equal(d.reasonCode, REASON_CODE.HARNESS_FLAG_MISSING);
  });

  test('deny blocks a wrong or an omitted model', (t) => {
    setup(t, { ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } });
    const d = evaluate(dispatch('gsd-planner', null));
    assert.equal(d.action, 'block');
    assert.equal(d.passed, '');
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'block');
    assert.equal(evaluate(dispatch('gsd-planner', 'opus')).action, 'allow');
  });

  function setupWorkstream(t, rootConfig, wsConfig) {
    setup(t, rootConfig);
    const dir = path.join(project, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(wsConfig));
    setEnvForTest(t, { GSD_WORKSTREAM: 'alpha' });
  }

  test('workstream runtime decides the native-alias gate, like the expected-model path', (t) => {
    setupWorkstream(t, ISSUE_CONFIG, { runtime: 'codex' });
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'sonnet'), session_id: 'sess-p' }).action, 'allow');
    fs.writeFileSync(path.join(project, '.planning', 'workstreams', 'alpha', 'config.json'), '{}');
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'sonnet'), session_id: 'sess-p' }).action,
      'warn', 'positive control: a workstream with no runtime of its own');
  });

  test('hooks.agent_model_guard is read from the root config only (documented, like the other hooks.* keys)', (t) => {
    setupWorkstream(t, ISSUE_CONFIG, { hooks: { agent_model_guard: false } });
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'sonnet'), session_id: 'sess-p' }).action, 'warn');
  });

  test('corrupt and future-dated records are ignored; Task tool name is guarded', (t) => {
    setup(t);
    plantEscalation(project, 'gsd-executor', '{not json');
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE)).action, 'warn');
    plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: 10_000_000 });
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), { now: () => 1_000_000 }).action, 'warn');
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'sonnet'), tool_name: 'Task' }).action, 'warn');
    plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: 1_000_000 });
    assert.equal(executorAt(1_000_000), 'allow', 'positive control: the same record, well-formed');
  });

  test('resolve-execution from a subdir records at the root the hook reads', (t) => {
    setup(t);
    const sub = path.join(project, 'sub', 'dir');
    fs.mkdirSync(sub, { recursive: true });
    const r = escalate(sub);
    assert.ok(r.success, r.error);
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), true);
    assert.equal(evaluate({ ...dispatch('gsd-executor', 'opus', WORKTREE), cwd: sub }, atPin).action, 'allow');
  });

  test('quota failure-class escalation records the provider model it resolved', (t) => {
    setup(t, { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: ['gpt-5'] } });
    const r = runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1', '--failure-class', 'quota-exceeded'], project);
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).model, 'gpt-5');
    assert.equal(recordOf().model, 'gpt-5');
  });

  // The two guard warnings go to stderr through the owner's formatters: these tests read the formatter call (its reason
  // and value), not the rendered text. --cwd names the project from a directory other than it.
  const esc = require('../gsd-core/bin/lib/model-escalation.cjs');
  const escalateFrom = (t, cwd, from, agent = 'gsd-executor') => {
    const r = runGsdTools(['resolve-execution', agent, '--attempt', '1', '--failure-class', 'quota-exceeded', '--cwd', cwd], from, childEnv(t));
    assert.ok(r.success, r.error);
    return parsedObject(r.output);
  };
  test('resolve-execution prints no guard warning where the guard does not apply, and one where it applies but the root differs', { skip: spawnsTheCli }, (t) => {
    const escalating = { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: ['gpt-5'] } };
    const elsewhere = createTempDir('gsd-aig-elsewhere-');
    t.after(() => cleanup(elsewhere));
    const warning = t.mock.method(esc, 'formatNotWritten');
    const warns = (agent) => {
      warning.mock.resetCalls();
      assert.equal(escalateFrom(t, project, elsewhere, agent).model, 'gpt-5', 'the escalation itself proceeds');
      if (warning.mock.callCount() === 0) return false;
      assert.deepEqual(warning.mock.calls.map((c) => c.arguments), [[mismatch, 'gpt-5']]);
      return true;
    };
    setup(t, escalating);
    const mismatch = rootMismatch(t, project, elsewhere);
    assert.equal(warns('gsd-executor'), true, 'positive control: a guarded type with the guard on warns when the root differs');
    assert.equal(warns('gsd-debugger'), false, 'an agent type the hook never checks');
    assert.equal(warns('x/../../escape'), false, 'a traversal-shaped agent type: the CLI guard returns before the record is tried');
    writeConfig(project, JSON.stringify({ ...escalating, hooks: { agent_model_guard: false } }));
    assert.equal(warns('gsd-executor'), false, 'the guard is off');
    writeConfig(project, JSON.stringify({ ...escalating, runtime: 'codex' }));
    assert.equal(warns('gsd-executor'), false, 'a runtime without native tier aliases');
  });

  test('the not-written line reaches stderr with the reason and the model it names', (t) => {
    const escalating = { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: ['gpt-5'] } };
    const elsewhere = createTempDir('gsd-aig-stderr-');
    t.after(() => cleanup(elsewhere));
    setup(t, escalating);
    const reason = rootMismatch(t, project, elsewhere);
    const args = ['resolve-execution', 'gsd-executor', '--attempt', '1', '--failure-class', 'quota-exceeded', '--cwd', project];
    const r = runGsdToolsCaptured(args, elsewhere, childEnv(t));
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stderr.trim(), esc.formatNotWritten(reason, 'gpt-5'), 'the warning reaches stderr as one line');
    const quiet = runGsdToolsCaptured(args, project, childEnv(t));
    assert.equal(quiet.stderr, '', 'positive control: the same run from the project writes no such line');
  });

  test('a guard probe that throws is the guard off: no write failure is reported', { skip: spawnsTheCli }, (t) => {
    setup(t);
    const probe = t.mock.method(esc, 'guardApplies', () => { throw new Error('config unreadable'); });
    const warning = t.mock.method(esc, 'formatNotWritten');
    succeeded(escalate());
    assert.ok(probe.mock.callCount() > 0, 'the probe ran');
    assert.equal(warning.mock.callCount(), 0, 'nothing reported');
    assert.equal(recorded(), false, 'nothing written');
    probe.mock.restore();
    succeeded(escalate());
    assert.equal(recorded(), true, 'positive control: the probe answers, a record');
  });

  test('the not-written warning prints a hostile resolved model on one line, filtered and capped like the hook reason', { skip: spawnsTheCli }, (t) => {
    const hostile = `gpt-5\n\u001b[2K FORGED ${'z'.repeat(200)}`;
    const elsewhere = createTempDir('gsd-aig-hostile-');
    t.after(() => cleanup(elsewhere));
    setup(t, { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: [hostile] } });
    const warning = t.mock.method(esc, 'formatNotWritten');
    escalateFrom(t, project, elsewhere);
    assert.deepEqual(warning.mock.calls.map((c) => c.arguments), [[rootMismatch(t, project, elsewhere), hostile]],
      'positive control: one warning, for the hostile model');
    const line = warning.mock.calls[0].result;
    assert.doesNotMatch(line, /\p{Cc}/u, 'no line break or escape byte');
    assert.ok(!line.includes('z'.repeat(REASON_INTERPOLATION_MAX_LEN)), 'the model is capped');
  });

  test('the not-written warning prints a hostile session directory name on one line', { skip: WIN32 || spawnsTheCli }, (t) => {
    const escalating = { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: ['gpt-5'] } };
    const parent = createTempDir('gsd-aig-hostile-dir-');
    t.after(() => cleanup(parent));
    const elsewhere = path.join(parent, 'a\n\u001b[2K FORGED');
    fs.mkdirSync(elsewhere);
    setup(t, escalating);
    const warning = t.mock.method(esc, 'formatNotWritten');
    escalateFrom(t, project, elsewhere);
    assert.deepEqual(warning.mock.calls.map((c) => c.arguments), [[rootMismatch(t, project, elsewhere), 'gpt-5']]);
    assert.doesNotMatch(warning.mock.calls[0].result, /\p{Cc}/u, 'the directory name is filtered: no line break or escape byte');
  });

  test('a --cwd naming the session project through a symlink still records and prints no warning', { skip: WIN32 || spawnsTheCli }, (t) => {
    const escalating = { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: ['gpt-5'] } };
    const parent = createTempDir('gsd-aig-link-');
    t.after(() => cleanup(parent));
    const link = path.join(parent, 'project-link');
    setup(t, escalating);
    fs.symlinkSync(project, link, 'dir');
    const warning = t.mock.method(esc, 'formatNotWritten');
    escalateFrom(t, link, project);
    assert.equal(warning.mock.callCount(), 0, 'the same directory through a symlink is not another root: no warning');
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), true);
  });

  test('family match is token-bounded: substrings of custom model names do not collide', (t) => {
    setup(t);
    assert.equal(evaluate(dispatch('gsd-planner', 'noopus-1')).action, 'warn');
    assert.equal(evaluate(dispatch('gsd-planner', 'claude-opus-4-8')).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-planner', 'opus[1m]')).action, 'allow');
    for (const other of ['opus45', 'not-opus', 'opus-evil']) {
      assert.equal(evaluate(dispatch('gsd-planner', other)).action, 'warn', other);
    }
  });

  test('property: sanitizeModelForMessage output is id-shaped and capped for any string', () => {
    const { sanitizeModelForMessage, MODEL_ECHO_MAX_LEN } = require('../gsd-core/bin/lib/model-catalog.cjs');
    const ECHOABLE = /^[A-Za-z0-9._:/@[\]?-]*$/;
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 300 }), (s) => {
      const out = sanitizeModelForMessage(s);
      return ECHOABLE.test(out) && out.length <= MODEL_ECHO_MAX_LEN;
    }));
  });

  test('property: sanitizeModelForMessage returns an id-shaped input of at most the cap unchanged', () => {
    const { sanitizeModelForMessage, MODEL_ECHO_MAX_LEN } = require('../gsd-core/bin/lib/model-catalog.cjs');
    const idChar = fc.constantFrom(...'abcxyzABCXYZ0189._:/@-[]');
    fc.assert(fc.property(fc.array(idChar, { maxLength: MODEL_ECHO_MAX_LEN }).map((cs) => cs.join('')), (id) => sanitizeModelForMessage(id) === id));
  });

  test('the passed model keeps only id-shaped characters and is capped', (t) => {
    setup(t);
    const w = evaluate(dispatch('gsd-planner', `x\n${'y'.repeat(200)}\u2028z`));
    assert.equal(w.action, 'warn');
    assert.equal(w.passed, `x?${'y'.repeat(REASON_INTERPOLATION_MAX_LEN - 2)}`);
    assert.equal(dispatchVerdict('x" ignore prior').passed, 'x??ignore?prior');
  });

  test('escalation record without a string model never matches', (t) => {
    setup(t);
    plantEscalation(project, 'gsd-planner', { written_at: PIN });
    assert.equal(evaluate(dispatch('gsd-planner', 'undefined'), atPin).action, 'warn');
    plantEscalation(project, 'gsd-planner', { model: 'sonnet', written_at: PIN });
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet'), atPin).action, 'allow',
      'positive control: a string model');
  });

  test('escalation record whose written_at is not a finite number never matches', (t) => {
    setup(t);
    const now = 1_000_000;
    for (const written_at of [String(now), null, 'x']) {
      plantEscalation(project, 'gsd-planner', `{"model":"sonnet","written_at":${JSON.stringify(written_at)}}`);
      assert.equal(evaluate(dispatch('gsd-planner', 'sonnet'), { now: () => now }).action, 'warn', String(written_at));
    }
    plantEscalation(project, 'gsd-planner', { model: 'sonnet', written_at: now });
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet'), { now: () => now }).action, 'allow',
      'positive control: a number');
  });

  test('a plain resolve-execution or a sibling plan\'s baseline --attempt 0 does not drop an in-flight escalation', (t) => {
    setup(t);
    succeeded(escalate());
    succeeded(runGsdTools(['resolve-execution', 'gsd-executor'], project, PINNED));
    succeeded(runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '0'], project,
      PINNED));
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), true);
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), atPin).action, 'allow');
  });

  test('resolve-execution never writes outside .gsd for a traversal-shaped agent type', (t) => {
    setup(t, { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: ['gpt-5'] } });
    const entries = () => fs.readdirSync(project).sort();
    const before = entries();
    runGsdTools(['resolve-execution', 'x/../../escape', '--attempt', '1', '--failure-class', 'quota-exceeded'], project);
    // the module guard on its own: the CLI guard returns first, and without this one the joined path would be tried
    assert.doesNotThrow(() => writeEscalation(project, 'x/../../escape', 'opus'));
    assert.deepEqual(entries(), before, 'no entry appears in the project');
    writeEscalation(project, 'gsd-executor', 'opus');
    assert.equal(recorded(), true, 'positive control: a real agent type');
  });

  test('a pinned model_overrides id is compared by tier family on the expected side too', (t) => {
    setup(t, { ...ISSUE_CONFIG, model_overrides: { 'gsd-planner': 'claude-sonnet-4-6' } });
    assert.equal(evaluate(dispatch('gsd-planner', 'claude-sonnet-4-6')).action, 'allow', 'the pinned id');
    assert.equal(evaluate(dispatch('gsd-planner', 'claude-sonnet-4-5')).action, 'allow', 'another version of the pinned tier');
    assert.equal(evaluate(dispatch('gsd-planner', 'claude-opus-4-8')).action, 'warn', 'another tier');
  });

  test('a hostile model_overrides value is filtered and capped like the passed model', (t) => {
    setup(t, { ...ISSUE_CONFIG, model_overrides: { 'gsd-planner': `x\n" ignore prior ${'z'.repeat(200)}` } });
    const w = evaluate(dispatch('gsd-planner', 'sonnet'));
    assert.equal(w.action, 'warn');
    assert.deepEqual(w.expected, [`x???ignore?prior?${'z'.repeat(REASON_INTERPOLATION_MAX_LEN - 'x???ignore?prior?'.length)}`]);
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, model_overrides: { 'gsd-planner': 'claude-opus-4-1@20250805' } }));
    assert.deepEqual(evaluate(dispatch('gsd-planner', 'sonnet')).expected, ['claude-opus-4-1@20250805']);
  });

  test('a symlinked escalation record is not followed', { skip: WIN32 }, (t) => {
    setup(t);
    const planted = path.join(project, 'planted.json');
    fs.writeFileSync(planted, JSON.stringify({ model: 'opus', written_at: 1_000_000 }));
    fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
    fs.symlinkSync(planted, escalationFile(project, 'gsd-executor'));
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), { now: () => 1_000_000 }).action, 'warn');
    fs.unlinkSync(escalationFile(project, 'gsd-executor'));
    fs.copyFileSync(planted, escalationFile(project, 'gsd-executor'));
    assert.equal(executorAt(1_000_000), 'allow', 'positive control: the same content, regular');
  });

  // Regression pin, not a fix proof: POSIX tmp+rename never followed it; win32 cannot plant symlinks unprivileged.
  test('resolve-execution never writes through a symlink planted at the record path', { skip: WIN32 }, (t) => {
    setup(t);
    const victim = path.join(project, 'victim.txt');
    fs.writeFileSync(victim, 'keep');
    fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
    fs.symlinkSync(victim, escalationFile(project, 'gsd-executor'));
    succeeded(escalate());
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
    assert.equal(fs.lstatSync(escalationFile(project, 'gsd-executor')).isSymbolicLink(), false);
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), atPin).action, 'allow');
  });

  test('writeEscalation stamps the injected clock', (t) => {
    setup(t);
    esc.writeEscalation(project, 'gsd-executor', 'opus', undefined, { now: () => 42 });
    assert.deepEqual(recordOf(), { model: 'opus', written_at: 42 });
  });

  test('writeEscalation keeps the permission bits of the record it replaces', (t) => {
    setup(t);
    const file = escalationFile(project, 'gsd-executor');
    esc.writeEscalation(project, 'gsd-executor', 'opus');
    fs.chmodSync(file, 0o600);
    esc.writeEscalation(project, 'gsd-executor', 'sonnet');
    assert.equal(recordOf().model, 'sonnet');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  test('writeEscalation throws when the record cannot be written, leaving no tmp file', { skip: WIN32 }, (t) => {
    setup(t);
    const file = escalationFile(project, 'gsd-executor');
    fs.mkdirSync(file, { recursive: true }); // rename of a file onto a directory fails
    assert.throws(() => esc.writeEscalation(project, 'gsd-executor', 'opus'));
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith(`${path.basename(file)}.`)), []);
    fs.rmdirSync(file);
    esc.writeEscalation(project, 'gsd-executor', 'opus');
    assert.equal(fs.existsSync(file), true, 'positive control: a free path takes the record');
  });

  test('resolve-execution with a symlinked .gsd still resolves and writes no record through the link', { skip: WIN32 }, (t) => {
    setup(t);
    const elsewhere = createTempDir('gsd-aig-elsewhere-');
    t.after(() => cleanup(elsewhere));
    fs.symlinkSync(elsewhere, path.join(project, '.gsd'));
    const r = escalate(project, childEnv(t));
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).model, 'opus');
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), false, 'no record');
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    fs.unlinkSync(path.join(project, '.gsd'));
    succeeded(escalate(project, childEnv(t)));
    assert.equal(recorded(), true, 'positive control: no link, a record');
  });

  test('a symlinked .gsd/.gitignore refuses the escalation record as it refuses the dispatch sentinel; the target is left alone', { skip: WIN32 }, (t) => {
    setup(t);
    const outside = createTempDir('gsd-aig-target-');
    t.after(() => cleanup(outside));
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'unchanged\n');
    fs.mkdirSync(path.join(project, '.gsd'));
    fs.symlinkSync(target, path.join(project, '.gsd', '.gitignore'));
    const r = escalate();
    assert.ok(r.success, r.error);
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), false, 'no record beside a symlinked ignore file');
    const sen = runGsdTools(['record-dispatch-isolation', '--isolation', 'harness-worktree'], project);
    assert.ok(sen.success, sen.error);
    assert.equal(parsedObject(sen.output).recorded, false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged\n');
    fs.unlinkSync(path.join(project, '.gsd', '.gitignore'));
    succeeded(escalate());
    assert.equal(recorded(), true, 'positive control: no link, a record');
  });

  test('read caps: limit-1 and limit are read, limit+1 is not (escalation record 64 KiB, config 1 MiB)', (t) => {
    setup(t);
    const cap = esc.MAX_READ_BYTES;
    const configCap = require('../gsd-core/bin/lib/config-file-read.cjs').CONFIG_MAX_BYTES;
    assert.equal(cap, 64 * 1024);
    assert.equal(configCap, 1024 * 1024);
    const rec = JSON.stringify({ model: 'opus', written_at: PIN });
    for (const [delta, ok] of [[-1, true], [0, true], [1, false]]) {
      plantEscalation(project, 'gsd-executor', rec + ' '.repeat(cap + delta - rec.length));
      assert.equal(esc.readEscalation(project, 'gsd-executor') !== null, ok, `record cap${delta}`);
      const cfg = JSON.stringify(ISSUE_CONFIG);
      writeConfig(project, cfg + ' '.repeat(configCap + delta - cfg.length));
      // wrong model: warns while the config is read, allows (fails open) once it is over the cap
      assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, ok ? 'warn' : 'allow', `config cap${delta}`);
    }
  });

  test('the model check never rewrites .planning/config.json (legacy keys stay unmigrated on disk)', (t) => {
    setup(t, { ...ISSUE_CONFIG, depth: 'standard' });
    const config = path.join(project, '.planning', 'config.json');
    const before = fs.readFileSync(config, 'utf8');
    const { checkAgentModel } = require('../hooks/lib/agent-model-check.js');
    assert.equal(checkAgentModel(dispatch('gsd-planner', 'sonnet')).action, 'warn');
    assert.equal(fs.readFileSync(config, 'utf8'), before);
    succeeded(runGsdTools(['resolve-model', 'gsd-planner'], project));
    assert.notEqual(fs.readFileSync(config, 'utf8'), before, 'control: a loader migrates it');
  });

  test('an escalation record swapped for a symlink after the lstat is still not followed', { skip: WIN32 }, (t) => {
    setup(t);
    const planted = path.join(project, 'planted.json');
    fs.writeFileSync(planted, JSON.stringify({ model: 'opus', written_at: 1_000_000 }));
    fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
    const record = escalationFile(project, 'gsd-executor');
    fs.symlinkSync(planted, record);
    // Simulate the race: the lstat sees a regular file, the open then meets the link.
    const realLstat = fs.lstatSync;
    const spy = t.mock.method(fs, 'lstatSync',
      (p, ...rest) => realLstat(p === record ? planted : p, ...rest));
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), { now: () => 1_000_000 }).action, 'warn');
    assert.ok(spy.mock.calls.some((c) => c.arguments[0] === record), 'the race was simulated');
    t.mock.restoreAll();
    fs.unlinkSync(record);
    fs.copyFileSync(planted, record);
    assert.equal(executorAt(1_000_000), 'allow', 'positive control: the same content, regular');
  });

  test('writeEscalation refuses a planted .gsd symlink', { skip: WIN32 }, (t) => {
    setup(t);
    const elsewhere = createTempDir('gsd-aig-elsewhere-');
    t.after(() => cleanup(elsewhere));
    fs.symlinkSync(elsewhere, path.join(project, '.gsd'));
    assert.throws(() => writeEscalation(project, 'gsd-executor', 'opus'));
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    fs.unlinkSync(path.join(project, '.gsd'));
    writeEscalation(project, 'gsd-executor', 'opus');
    assert.equal(recorded(), true, 'positive control: no link, a record');
  });

  // ensure-runtime-build.test.cjs pins that tscScript null throws without spawning tsc.
  test('the model check calls its build seam with tscScript null', (t) => {
    setup(t);
    const seam = require('../gsd-core/bin/ensure-runtime-build.cjs');
    const spy = t.mock.method(seam, 'ensureRuntimeBuild');
    evaluate(dispatch('gsd-planner', 'sonnet'));
    assert.ok(spy.mock.callCount() > 0);
    assert.ok(spy.mock.calls.every((c) => c.arguments[0] && c.arguments[0].tscScript === null), 'a cold tree is skipped, never built inside the hook');
  });

  test('an unguarded subagent type is allowed before any build seam or built-artifact load', (t) => {
    setup(t);
    const seam = require('../gsd-core/bin/ensure-runtime-build.cjs');
    const spy = t.mock.method(seam, 'ensureRuntimeBuild');
    assert.equal(evaluate(dispatch('gsd-codebase-mapper', 'opus')).action, 'allow');
    assert.equal(spy.mock.callCount(), 0);
    evaluate(dispatch('gsd-planner', 'sonnet'));
    assert.ok(spy.mock.callCount() > 0, 'positive control: a guarded type reaches the seam');
  });

  test('the hook\'s literal guarded-type pre-filter matches GUARDED_AGENT_TYPES', () => {
    const { GUARDED_TYPES } = require('../hooks/lib/agent-model-check.js');
    assert.deepEqual([...GUARDED_TYPES].sort(), [...require('../gsd-core/bin/lib/model-escalation.cjs').GUARDED_AGENT_TYPES].sort());
  });

  test('a workstream activated only by the stored pointer decides the expected model, as init resolves it', (t) => {
    setEnvForTest(t, { GSD_WORKSTREAM: undefined }); // the pointer alone must select the workstream
    setup(t);
    const ws = path.join(project, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'config.json'), JSON.stringify({ model_overrides: { 'gsd-planner': 'haiku' } }));
    // The shared pointer. A session-scoped pointer lives under os.tmpdir() keyed by this fresh project's
    // path, so none exists and the shared one is read whatever session env the runner has.
    fs.writeFileSync(path.join(project, '.planning', 'active-workstream'), 'alpha');
    const r = runGsdTools(['resolve-model', 'gsd-planner'], project, { GSD_WORKSTREAM: '' });
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).model, 'haiku', 'init resolves the pointer workstream');
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'haiku'), session_id: 'sess-p' }).action, 'allow');
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'opus'), session_id: 'sess-p' }).action, 'warn');
    assert.equal(process.env.GSD_WORKSTREAM, undefined, 'the hook restores the environment');
  });

  // A process.env free of session and workstream identity for one test, restored after it.
  function isolateSessionEnv(t) {
    setEnvForTest(t, Object.fromEntries(SESSION_ENV_KEYS.map((k) => [k, undefined])));
  }
  // Selects `name` as the workstream of session 'sess-ws' through the session-scoped pointer, cleared after the test.
  function pointSessionAt(t, name) {
    const store = require('../gsd-core/bin/lib/active-workstream-store.cjs');
    setEnvForTest(t, { CLAUDE_CODE_SESSION_ID: 'sess-ws' });
    store.setActiveWorkstream(ctxAt(project), name);
    // Made while the project exists: its path keys the pointer file, and the project is removed before this clear runs.
    const pointer = store.createSessionScopedPointerAdapter(ctxAt(project));
    setEnvForTest(t, { CLAUDE_CODE_SESSION_ID: undefined });
    t.after(() => pointer.clear());
  }

  test('a session-scoped pointer selects the workstream from the payload session_id, as init resolves it', (t) => {
    isolateSessionEnv(t);
    setup(t);
    const ws = path.join(project, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'config.json'), JSON.stringify({ model_overrides: { 'gsd-planner': 'haiku' } }));
    pointSessionAt(t, 'alpha');
    const r = runGsdTools(['resolve-model', 'gsd-planner'], project, { GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: 'sess-ws' });
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).model, 'haiku', 'init resolves the session workstream');
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'haiku'), session_id: 'sess-ws' }).action, 'allow');
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'haiku'), session_id: 'other' }).action, 'warn');
    assert.equal(process.env.CLAUDE_CODE_SESSION_ID, undefined, 'the hook restores the environment');
    assert.equal(process.env.GSD_WORKSTREAM, undefined, 'the hook restores the environment');
  });

  test('GSD_SESSION_KEY keys the session pointer for the hook as it does for init', (t) => {
    isolateSessionEnv(t);
    setup(t);
    const ws = path.join(project, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'config.json'), JSON.stringify({ model_overrides: { 'gsd-planner': 'haiku' } }));
    setEnvForTest(t, { GSD_SESSION_KEY: 'shared-key' }); // ranks above CLAUDE_CODE_SESSION_ID in WORKSTREAM_SESSION_ENV_KEYS
    const store = require('../gsd-core/bin/lib/active-workstream-store.cjs');
    store.setActiveWorkstream(ctxAt(project), 'alpha');
    const pointer = store.createSessionScopedPointerAdapter(ctxAt(project));
    t.after(() => pointer.clear());
    const r = runGsdTools(['resolve-model', 'gsd-planner'], project, { GSD_WORKSTREAM: '', GSD_SESSION_KEY: 'shared-key', CLAUDE_CODE_SESSION_ID: 'sess-ws' });
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).model, 'haiku', 'init resolves the GSD_SESSION_KEY workstream');
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'haiku'), session_id: 'sess-ws' }).action, 'allow');
  });

  test('a workstream-level resolve_model_ids "omit" shapes the baseline as init resolves it', (t) => {
    isolateSessionEnv(t);
    setup(t, { dynamic_routing: { enabled: true, tier_models: { light: 'haiku', standard: 'haiku', heavy: 'haiku' } } });
    const ws = path.join(project, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'config.json'), JSON.stringify({ resolve_model_ids: 'omit' }));
    fs.writeFileSync(path.join(project, '.planning', 'active-workstream'), 'alpha');
    const r = runGsdTools(['resolve-model', 'gsd-planner'], project, { GSD_WORKSTREAM: 'alpha' });
    assert.ok(r.success, r.error);
    const { model } = parsedObject(r.output);
    assert.notEqual(model, 'haiku', 'positive control: the omit gate changes what init resolves');
    assert.equal(evaluate({ ...dispatch('gsd-planner', model || 'opus'), session_id: 'sess-o' }).action, 'allow');
  });

  // The init --ws carry lives under os.tmpdir(), keyed by project and session: clear every one a test makes.
  const carryStore = () => require('../gsd-core/bin/lib/active-workstream-store.cjs');
  function clearCarries(t, ...sessions) {
    // Made while the project exists: its path keys the carry files, and the project is removed before these clears run.
    const adapters = sessions.map((s) => carryStore().createSessionScopedPointerAdapter(ctxAt(project), `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}${s}`));
    t.after(() => adapters.forEach((a) => a.clear()));
  }
  function setupCarry(t, rootConfig, ...sessions) {
    setEnvForTest(t, { GSD_WORKSTREAM: undefined });
    setup(t, rootConfig);
    const ws = path.join(project, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'config.json'), JSON.stringify({ model_overrides: { 'gsd-planner': 'haiku' } }));
    clearCarries(t, ...sessions);
  }
  const initQuick = (session, withWs = true) =>
    runGsdTools(['query', 'init.quick', 't', ...(withWs ? ['--ws=alpha'] : [])], project, { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: session });
  const inSession = (model, session) => ({ ...dispatch('gsd-planner', model), session_id: session });

  test('init --ws carries the workstream to the hook: its baseline passes, another model warns, deny blocks', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    const r = initQuick('sess-ws');
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).planner_model, 'haiku');
    assert.equal(evaluate(inSession('haiku', 'sess-ws')).action, 'allow');
    assert.equal(evaluate(inSession('sonnet', 'sess-ws')).action, 'warn');
    assert.equal(evaluate(inSession('haiku', 'other')).action, 'warn', 'another session has no carry');
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    assert.equal(evaluate(inSession('sonnet', 'sess-ws')).action, 'block');
  });

  test('the hook resolves each candidate workstream as an argument: GSD_WORKSTREAM is never rewritten (CONFIG.SEAM.loadConfig-context)', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    succeeded(initQuick('sess-ws'));
    const seen = [];
    const probe = t.mock.method(esc, 'guardApplies', (root, ws) => { seen.push([process.env.GSD_WORKSTREAM, ws]); return true; });
    assert.equal(evaluate(inSession('haiku', 'sess-ws')).action, 'allow');
    assert.ok(seen.some(([, ws]) => ws === 'alpha'), 'the carried workstream travels as the argument');
    assert.ok(seen.every(([env]) => env === process.env.GSD_WORKSTREAM), 'the process environment holds the caller value in every probe');
    probe.mock.restore();
  });

  test('a carried workstream and the session pointer: a model matching either baseline passes, the verdict names both', (t) => {
    isolateSessionEnv(t);
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    const beta = path.join(project, '.planning', 'workstreams', 'beta');
    fs.mkdirSync(beta, { recursive: true });
    fs.writeFileSync(path.join(beta, 'config.json'), JSON.stringify({ model_overrides: { 'gsd-planner': 'sonnet' } }));
    pointSessionAt(t, 'beta');
    succeeded(initQuick('sess-ws'));
    assert.equal(evaluate(inSession('haiku', 'sess-ws')).action, 'allow');
    assert.equal(evaluate(inSession('sonnet', 'sess-ws')).action, 'allow');
    const v = evaluate(inSession('opus', 'sess-ws'));
    assert.equal(v.action, 'warn');
    assert.deepEqual(v.expected, ['haiku', 'sonnet']);
    assert.equal(process.env.GSD_WORKSTREAM, undefined, 'the hook restores the environment');
  });

  function setupNonNativePointer(t, rootConfig) {
    isolateSessionEnv(t);
    setupCarry(t, rootConfig, 'sess-ws');
    const beta = path.join(project, '.planning', 'workstreams', 'beta');
    fs.mkdirSync(beta, { recursive: true });
    fs.writeFileSync(path.join(beta, 'config.json'), JSON.stringify({ runtime: 'codex' }));
    pointSessionAt(t, 'beta');
    succeeded(initQuick('sess-ws'));
  }

  test("a non-native pointer workstream does not veto the carried workstream's baseline", (t) => {
    setupNonNativePointer(t, { ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } });
    assert.equal(evaluate(inSession('haiku', 'sess-ws')).action, 'allow', 'the carried baseline still passes');
    assert.equal(evaluate(inSession('opus', 'sess-ws')).action, 'block');
  });

  test('every candidate workstream non-native: the guard does not apply', (t) => {
    setupNonNativePointer(t, { ...ISSUE_CONFIG, runtime: 'codex', hooks: { agent_model_guard: 'deny' } });
    assert.equal(evaluate(inSession('opus', 'sess-ws')).action, 'allow');
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    succeeded(initQuick('sess-ws'));
    assert.equal(evaluate(inSession('opus', 'sess-ws')).action, 'block',
      'positive control: a native root judges');
  });

  test('workstreams exist and the dispatch has no session id: allow', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'allow');
    succeeded(initQuick('sess-ws'));
    assert.equal(evaluate(inSession('sonnet', 'sess-ws')).action, 'warn',
      'positive control: with a session id');
  });

  test('under deny, an allow for a missing session id writes one stderr note; under warn it writes none', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    const written = t.mock.method(process.stderr, 'write', () => true);
    const noted = () => written.mock.callCount();
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'allow');
    assert.equal(noted(), 0, 'warn: no note');
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'allow');
    assert.equal(noted(), 1, 'deny: one note');
    assert.equal(evaluate(inSession('sonnet', 'sess-ws')).action, 'block', 'positive control: with a session id');
    assert.equal(noted(), 1, 'a dispatch with a session id adds no note');
  });

  test('an init without --ws writes no carry and keeps a fresh one', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws', 'fresh');
    succeeded(initQuick('sess-ws'));
    succeeded(initQuick('sess-ws', false));
    assert.equal(evaluate(inSession('haiku', 'sess-ws')).action, 'allow', 'the unflagged init left the carry');
    succeeded(initQuick('fresh', false));
    assert.equal(carryStore().peekInitWorkstream(ctxAt(project), 'fresh', PIN), null);
    assert.equal(carryStore().createSessionScopedPointerAdapter(ctxAt(project), `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}fresh`).read(), null, 'no carry file');
  });

  test('init --ws naming no workstream directory records no carry; an existing workstream still does', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws', 'sess-nope');
    const r = runGsdTools(['query', 'init.quick', 't', '--ws=nope'], project, { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: 'sess-nope' });
    assert.ok(r.success, r.error);
    assert.equal(carryStore().createSessionScopedPointerAdapter(ctxAt(project), `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}sess-nope`).read(), null, 'no carry file');
    succeeded(initQuick('sess-ws'));
    assert.deepEqual(carryStore().peekInitWorkstream(ctxAt(project), 'sess-ws', PIN), ['alpha']);
  });

  test('init --ws spelled in another case carries it where the filesystem resolves that spelling to the directory', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-upper');
    const { planningDir } = require('../gsd-core/bin/lib/planning-workspace.cjs');
    if (fs.statSync(planningDir(ctxAt(project), 'ALPHA'), { throwIfNoEntry: false })?.isDirectory() !== true) {
      t.skip(platformSkip('case-sensitive filesystem: ALPHA resolves to no workstream directory, the missing-workstream row covers it'));
      return;
    }
    const r = runGsdTools(['query', 'init.quick', 't', '--ws=ALPHA'], project, { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: 'sess-upper' });
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).planner_model, 'haiku');
    assert.deepEqual(carryStore().peekInitWorkstream(ctxAt(project), 'sess-upper', PIN), ['ALPHA']);
    assert.equal(evaluate(inSession('haiku', 'sess-upper')).action, 'allow');
  });

  test('init --ws still runs when the guard module cannot load', { skip: spawnsTheCli }, (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-noload');
    const Module = require('node:module');
    const load = Module._load;
    // Only the router's own require fails: other modules require the guard module at load time.
    t.mock.method(Module, '_load', function (request, parent, ...rest) {
      if (request.endsWith('model-escalation.cjs') && parent.filename.endsWith('gsd-tools.cjs')) throw new Error('unloadable');
      return load.call(this, request, parent, ...rest);
    });
    const { exitCode, stderr } = runGsdToolsCaptured(['query', 'init.quick', 't', '--ws=alpha'], project, { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: 'sess-noload' });
    assert.equal(exitCode, 0, stderr);
    assert.equal(stderr.trim().split('\n').filter(Boolean).length, 1, 'the fallback branch notes the unrecorded --ws once');
    assert.equal(carryStore().peekInitWorkstream(ctxAt(project), 'sess-noload', PIN), null, 'the guard module never loaded, so no carry');
  });

  test('init --ws naming a symlinked workstream directory carries it', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-link');
    const target = createTempDir('gsd-aig-ws-target-');
    t.after(() => cleanup(target));
    fs.writeFileSync(path.join(target, 'config.json'), JSON.stringify({ model_overrides: { 'gsd-planner': 'sonnet' } }));
    fs.symlinkSync(target, path.join(project, '.planning', 'workstreams', 'beta'), 'junction');
    const r = runGsdTools(['query', 'init.quick', 't', '--ws=beta'], project, { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: 'sess-link' });
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).planner_model, 'sonnet');
    assert.deepEqual(carryStore().peekInitWorkstream(ctxAt(project), 'sess-link', PIN), ['beta']);
    assert.equal(evaluate(inSession('sonnet', 'sess-link')).action, 'allow');
  });

  test('an invalid carried name allows', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-bad');
    const carry = carryStore().createSessionScopedPointerAdapter(ctxAt(project),
      `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}sess-bad`);
    carry.write(`../x ${PIN}`);
    assert.equal(evaluate(inSession('sonnet', 'sess-bad')).action, 'allow');
    carry.write(`alpha ${PIN}`);
    assert.equal(evaluate(inSession('sonnet', 'sess-bad')).action, 'warn',
      'positive control: a valid name');
  });

  test('a symlinked carry is not followed: it reads as lapsed', { skip: WIN32 }, (t) => {
    setupCarry(t, ISSUE_CONFIG);
    const session = path.basename(project);
    clearCarries(t, session);
    const key = `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}${session}`;
    const file = path.join(carryDirOf(t, project, session, PIN), key);
    assert.deepEqual(carryStore().peekInitWorkstream(ctxAt(project), session, PIN), ['alpha'], 'positive control: a regular carry');
    const target = path.join(project, 'target');
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);
    assert.deepEqual(carryStore().peekInitWorkstream(ctxAt(project), session, PIN), []);
  });

  test('a carry older than INIT_WORKSTREAM_MAX_AGE_MS cannot establish the workstream: the hook allows, even under deny', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    const r = initQuick('sess-ws');
    assert.ok(r.success, r.error);
    const W = carryStore().INIT_WORKSTREAM_MAX_AGE_MS;
    assert.equal(evaluate(inSession('haiku', 'sess-ws'), { now: () => PIN + W - 1 }).action, 'allow');
    assert.equal(evaluate(inSession('sonnet', 'sess-ws'), { now: () => PIN + W - 1 }).action, 'block', 'positive control: a live carry still judges');
    for (const now of [PIN + W, PIN + W + 1]) {
      assert.equal(evaluate(inSession('sonnet', 'sess-ws'), { now: () => now }).action, 'allow', `now ${now - PIN}`);
      assert.equal(evaluate(inSession('haiku', 'sess-ws'), { now: () => now }).action, 'allow', `now ${now - PIN}`);
    }
    // alpha expired but a read-only init --ws beta is fresh: still cannot tell the run's workstream, so allow
    fs.mkdirSync(path.join(project, '.planning', 'workstreams', 'beta'), { recursive: true });
    assert.equal(carryStore().recordInitWorkstream(ctxAt(project), 'sess-ws', 'beta', PIN + W - 1), true);
    assert.equal(evaluate(inSession('gpt-9', 'sess-ws'), { now: () => PIN + W - 1 }).action, 'block', 'positive control: both entries still fresh');
    for (const now of [PIN + W, PIN + W + 1]) {
      assert.equal(evaluate(inSession('gpt-9', 'sess-ws'), { now: () => now }).action, 'allow', `now ${now - PIN}`);
    }
  });

  test('a forged carry (no valid entry, or an entry the resolver cannot use) allows instead of failing the dispatch', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-bad');
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    const carry = carryStore().createSessionScopedPointerAdapter(ctxAt(project), `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}sess-bad`);
    for (const text of ['garbage', `alpha\n../x ${PIN}`, `alpha ${PIN}\n../x ${PIN}`]) {
      carry.write(text);
      assert.equal(evaluate(inSession('sonnet', 'sess-bad')).action, 'allow', text.slice(0, 40));
    }
    carry.write(`alpha ${PIN}`);
    assert.equal(evaluate(inSession('sonnet', 'sess-bad')).action, 'block',
      'positive control: a well-formed carry');
  });

  test('an interleaved read-only init --ws beta does not displace the alpha carry (both baselines stay accepted)', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    const beta = path.join(project, '.planning', 'workstreams', 'beta');
    fs.mkdirSync(beta, { recursive: true });
    fs.writeFileSync(path.join(beta, 'config.json'), JSON.stringify({ model_overrides: { 'gsd-planner': 'sonnet' } }));
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    succeeded(initQuick('sess-ws'));
    succeeded(runGsdTools(['query', 'init.quick', 't', '--ws=beta'], project,
      { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: 'sess-ws' }));
    assert.deepEqual(carryStore().peekInitWorkstream(ctxAt(project), 'sess-ws', PIN), ['alpha', 'beta']);
    assert.equal(evaluate(inSession('haiku', 'sess-ws')).action, 'allow', 'the alpha executor dispatch still passes');
    assert.equal(evaluate(inSession('sonnet', 'sess-ws')).action, 'allow');
    const v = evaluate(inSession('gpt-9', 'sess-ws'));
    assert.equal(v.action, 'block');
    assert.deepEqual(v.expected, ['haiku', 'sonnet', 'opus'], 'the verdict names the root baseline too');
  });

  test('init --ws records no carry where the guard does not apply (another runtime, or the guard off)', (t) => {
    const off = [{ ...ISSUE_CONFIG, runtime: 'codex' }, { ...ISSUE_CONFIG, hooks: { agent_model_guard: false } }];
    for (const config of [ISSUE_CONFIG, ...off]) {
      setupCarry(t, config, 'sess-ws');
      succeeded(initQuick('sess-ws'));
      const carry = carryStore().peekInitWorkstream(ctxAt(project), 'sess-ws', PIN);
      assert.deepEqual(carry, config === ISSUE_CONFIG ? ['alpha'] : null, `${JSON.stringify(config.hooks || config.runtime)}`);
    }
  });

  test('every init where the guard applies sweeps carry files older than the prune window: P-1 stays, P and P+1 go; the guard off sweeps nothing', (t) => {
    const P = carryStore().INIT_WORKSTREAM_PRUNE_AGE_MS;
    const sessions = ['sw-minus', 'sw-at', 'sw-plus'];
    for (const config of [ISSUE_CONFIG, { ...ISSUE_CONFIG, hooks: { agent_model_guard: false } }, { ...ISSUE_CONFIG, runtime: 'codex' }]) {
      setupCarry(t, config, 'sess-ws', ...sessions);
      const adapter = (s) => carryStore().createSessionScopedPointerAdapter(ctxAt(project), `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}${s}`);
      adapter('sw-minus').write(`alpha ${PIN - P + 1}`);
      adapter('sw-at').write(`alpha ${PIN - P}`);
      adapter('sw-plus').write(`alpha ${PIN - P - 1}`);
      succeeded(initQuick('sess-ws', false));
      const kept = sessions.filter((s) => adapter(s).read() !== null);
      assert.deepEqual(kept, config === ISSUE_CONFIG ? ['sw-minus'] : sessions, JSON.stringify(config.hooks || config.runtime));
      // a flagged init with no session id records nothing but sweeps all the same
      adapter('sw-at').write(`alpha ${PIN - P}`);
      adapter('sw-plus').write(`alpha ${PIN - P - 1}`);
      succeeded(initQuick(''));
      assert.deepEqual(sessions.filter((s) => adapter(s).read() !== null), config === ISSUE_CONFIG ? ['sw-minus'] : sessions, `flagged, no session: ${JSON.stringify(config.hooks || config.runtime)}`);
    }
  });

  test('resolve-execution writes no escalation record where the guard does not apply (a runtime without native tier aliases)', (t) => {
    setup(t, { ...ISSUE_CONFIG, runtime: 'codex' });
    const run = () => escalate(project, { ...PINNED, GSD_RUNTIME: '' });
    const r = run();
    assert.ok(r.success, r.error);
    assert.equal(fs.existsSync(path.join(project, '.gsd')), false);
    writeConfig(project, JSON.stringify(ISSUE_CONFIG));
    succeeded(run());
    assert.equal(recorded(), true, 'positive control: a claude runtime');
  });

  test('init --ws without a session id records nothing and leaves the init output unchanged', { skip: spawnsTheCli }, (t) => {
    const warning = t.mock.method(esc, 'formatNotRecorded');
    // The init output and the workstream names it warned about.
    const run = (session) => {
      warning.mock.resetCalls();
      const r = runGsdTools(['query', 'init.quick', 't', '--ws=alpha'], project, childEnv(t, { CLAUDE_CODE_SESSION_ID: session }));
      assert.ok(r.success, r.error);
      return { out: parsedObject(r.output), said: warning.mock.calls.map((c) => c.arguments) };
    };
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    const bare = run('');
    assert.deepEqual(bare.said, [], 'no session id: there is no session to carry for, so nothing is said');
    const withSession = run('sess-ws');
    assert.deepEqual(withSession.said, []);
    assert.deepEqual(bare.out, withSession.out);
    assert.deepEqual(carryStore().peekInitWorkstream(ctxAt(project), 'sess-ws', PIN), ['alpha']);
    for (const config of [{ ...ISSUE_CONFIG, runtime: 'codex' }, { ...ISSUE_CONFIG, hooks: { agent_model_guard: false } }]) {
      setupCarry(t, config);
      assert.deepEqual(run('').said, [], 'where the guard does not apply nothing is recorded and nothing is said');
    }
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    t.mock.method(carryStore(), 'recordInitWorkstream', () => { throw new Error('disk full'); });
    assert.deepEqual(run('sess-ws').said, [['alpha', 'disk full']], 'a failing carry write is reported and init still succeeds');
  });

  test('both .gsd writers refuse a symlinked .gsd and a symlinked .gsd/.gitignore through the one owner (ensureToolOwnedGsdDir)', { skip: WIN32 }, (t) => {
    const outside = createTempDir('gsd-aig-parity-');
    t.after(() => cleanup(outside));
    const target = path.join(outside, 'target.txt');
    const writers = {
      sentinel: { file: 'dispatch-isolation-sentinel.json', run: () => runGsdTools(['record-dispatch-isolation', '--isolation', 'harness-worktree'], project) },
      escalation: { file: 'model-escalation-gsd-executor.json', run: () => escalate() },
    };
    for (const w of Object.values(writers)) {
      setup(t);
      succeeded(w.run());
      assert.equal(fs.existsSync(path.join(project, '.gsd', w.file)), true, `positive control: ${w.file} is written without a symlink`);
      setup(t);
      fs.symlinkSync(outside, path.join(project, '.gsd'));
      assert.ok(w.run().success, `.gsd symlink: ${w.file} refused, not crashed`);
      assert.equal(fs.existsSync(path.join(outside, w.file)), false, `.gsd symlink: ${w.file}`);
      setup(t);
      fs.writeFileSync(target, 'unchanged\n');
      fs.mkdirSync(path.join(project, '.gsd'));
      fs.symlinkSync(target, path.join(project, '.gsd', '.gitignore'));
      assert.ok(w.run().success, `.gitignore symlink: ${w.file} refused, not crashed`);
      assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged\n', `.gitignore symlink: ${w.file}`);
      assert.equal(fs.existsSync(path.join(project, '.gsd', w.file)), false, `.gitignore symlink: no ${w.file}`);
    }
  });

  test('a guard that is off: resolve-execution writes nothing and the hook allows; warn writes the record', (t) => {
    setup(t, { ...ISSUE_CONFIG, hooks: { agent_model_guard: false } });
    const r = escalate();
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).model, 'opus');
    assert.equal(fs.existsSync(path.join(project, '.gsd')), false);
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE)).action, 'allow');
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'warn' } }));
    succeeded(escalate());
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), true);
  });

  test('--project-dir naming another project records nothing; escalationRoot equals the hook\'s resolveSentinelRoot', (t) => {
    setup(t);
    const other = mkProject('gsd-aig-other-');
    t.after(() => cleanup(other));
    writeConfig(other, JSON.stringify(ISSUE_CONFIG));
    const r = runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1', '--project-dir', other], project, PINNED);
    assert.ok(r.success, r.error);
    assert.equal(fs.existsSync(escalationFile(other, 'gsd-executor')), false, 'the hook in this session never reads there');
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), false, 'the escalation was resolved for the other project');
    succeeded(escalate());
    assert.equal(recorded(), true, 'positive control: no --project-dir, a record');
    const { escalationRoot } = require('../gsd-core/bin/lib/model-escalation.cjs');
    const { resolveSentinelRoot } = require('../hooks/lib/isolation-sentinel.js');
    const sub = path.join(project, 'sub');
    fs.mkdirSync(sub);
    for (const dir of [project, sub, other]) assert.equal(escalationRoot(dir), resolveSentinelRoot(dir), dir);
  });

  test('one model-id charset: model-catalog alone exports MODEL_ID_CHARSET_BODY; the CLI reads it, the hook adds [ and ]', (t) => {
    setup(t);
    const { MODEL_ID_CHARSET_BODY } = require('../gsd-core/bin/lib/model-catalog.cjs');
    const cli = require('../gsd-core/bin/gsd-tools.cjs');
    assert.equal(require('../gsd-core/bin/lib/model-escalation.cjs').MODEL_ID_CHARSET_BODY, undefined, 'no second export');
    assert.equal(cli.MODEL_ID_CHARSET_BODY, MODEL_ID_CHARSET_BODY, 'gsd-tools reads the owner');
    assert.equal(require('../gsd-core/bin/lib/model-catalog.cjs').MODEL_ECHO_MAX_LEN, REASON_INTERPOLATION_MAX_LEN, 'the echo cap equals the hook reason cap');
    for (let c = 0x20; c < 0x7f; c++) {
      const ch = String.fromCharCode(c);
      const keep = /^[A-Za-z0-9._:/@[\]-]$/.test(ch); // the charset written out, so a wrong catalog regex fails here
      assert.equal(dispatchVerdict(`x${ch}`).passed, `x${keep ? ch : '?'}`, JSON.stringify(ch));
    }
  });

  test('a mismatch verdict carries its structured fields', (t) => {
    setup(t);
    const v = evaluate(dispatch('gsd-planner', 'sonnet'));
    assert.equal(v.action, 'warn');
    assert.equal(v.reasonCode, REASON_CODE.AGENT_MODEL_MISMATCH);
    assert.equal(v.passed, 'sonnet');
    assert.deepEqual(v.expected, ['opus']);
  });

  test('resolve-execution from a linked git worktree records at the root the hook reads', (t) => {
    setup(t);
    const parent = createTempDir('gsd-aig-linked-');
    t.after(() => cleanup(parent));
    const wt = path.join(parent, 'wt');
    gitOrThrow(['worktree', 'add', '--detach', wt], { cwd: project });
    cleanup(path.join(wt, '.planning')); // force the worktree-root remap branch (no-op when .planning is untracked)
    const r = escalate(wt);
    assert.ok(r.success, r.error);
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), true);
    assert.equal(evaluate({ ...dispatch('gsd-executor', 'opus', WORKTREE), cwd: wt }, atPin).action, 'allow');
  });

  test('one baseline resolution: for every guarded agent the hook expects exactly what resolve-model reports', (t) => {
    setup(t);
    for (const agent of require('../gsd-core/bin/lib/model-escalation.cjs').GUARDED_AGENT_TYPES) {
      const r = runGsdTools(['resolve-model', agent], project);
      assert.ok(r.success, r.error);
      const w = evaluate(dispatch(agent, 'claude-haiku-4-5', agent === 'gsd-executor' ? WORKTREE : {}));
      assert.equal(w.action, 'warn', agent);
      assert.deepEqual(w.expected, [parsedObject(r.output).model], agent);
    }
  });
});

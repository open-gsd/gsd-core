'use strict';

/**
 * hooks/lib/agent-model-check.js — the Agent() model check behind hooks/gsd-agent-isolation-guard.js (#5328).
 *
 * Seam: `evaluateDispatch`, the exported core of the guard (isolation verdict first, then this check), the hook
 * process itself, and the `resolve-execution` / `init --ws` CLI writers of the records the check reads. The isolation
 * rows of the same hook stay in tests/gsd-agent-isolation-guard.test.cjs; the hook runner and fixtures are shared
 * through tests/helpers/agent-isolation-guard-fixtures.cjs.
 */

process.env.GSD_TEST_MODE = '1';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { runHook: runHookSeam, runGit, runNode } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS, GIT_FIXTURE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempDir, runGsdTools, cleanup, TOOLS_PATH, saveSessionEnv, clearSessionEnv, restoreSessionEnv } = require('./helpers.cjs');
const { REASON_CODE, REASON_INTERPOLATION_MAX_LEN } = require('../hooks/lib/isolation-deny-reason.js');
const { runHook, mkProject, writeConfig } = require('./helpers/agent-isolation-guard-fixtures.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

describe('agent-model-check.js: #5328 — Agent() model vs resolved model', () => {
  const guardModule = require('../hooks/gsd-agent-isolation-guard.js');
  const { ESCALATION_WINDOW_MS, ESCALATION_SKEW_MS, escalationFile, sessionRoot, formatNotWritten, formatNotRecorded, writeEscalation } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const WIN32 = process.platform === 'win32';
  const stderrLines = (stderr) => stderr.split('\n');
  // A runGsdTools result that must have succeeded, its error text in the failure.
  const succeeded = (r) => {
    assert.ok(r.success, r.error);
    return r;
  };
  // Parse process output; a failure shows the raw text, not an opaque SyntaxError or TypeError
  // (RULESET.TESTS.diagnostics).
  const parsedObject = (text) => {
    const shown = text.slice(0, 200);
    let value;
    try { value = JSON.parse(text); } catch { assert.fail(`not JSON: ${shown}`); }
    assert.ok(value !== null && typeof value === 'object', `not a JSON object: ${shown}`);
    return value;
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
  // adaptive + dynamic_routing: executor/verifier resolve sonnet at first
  // spawn (opus on attempt 1), plan-checker is pinned sonnet, planner opus.
  const ISSUE_CONFIG = {
    runtime: 'claude',
    model_profile: 'adaptive',
    model_overrides: { 'gsd-plan-checker': 'sonnet' },
    dynamic_routing: {
      enabled: true,
      tier_models: { light: 'haiku', standard: 'sonnet', heavy: 'opus' },
      escalate_on_failure: true,
      max_escalations: 1,
    },
  };
  const WORKTREE = { isolation: 'worktree' };
  let project;
  let savedGsdRuntime;

  before(() => {
    savedGsdRuntime = process.env.GSD_RUNTIME;
    delete process.env.GSD_RUNTIME;
  });
  after(() => {
    if (savedGsdRuntime === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = savedGsdRuntime;
  });

  function setup(t, config = ISSUE_CONFIG) {
    const dir = mkProject('gsd-aig-model-');
    project = dir;
    writeConfig(dir, JSON.stringify(config));
    t.after(() => cleanup(dir));
    return dir;
  }
  const dispatch = (subagent_type, model, extra = {}) =>
    ({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: project, tool_input: { subagent_type, ...(model ? { model } : {}), ...extra } });
  const recorded = () => fs.existsSync(escalationFile(project, 'gsd-executor'));
  const recordOf = () =>
    parsedObject(fs.readFileSync(escalationFile(project, 'gsd-executor'), 'utf8'));
  const escalate = (cwd = project, env = PINNED) =>
    runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], cwd, env);
  const executorAt = (ms) =>
    evaluate(dispatch('gsd-executor', 'opus', WORKTREE), { now: () => ms }).action;
  const plantEscalation = (root, agent, rec) => {
    fs.mkdirSync(path.join(root, '.gsd'), { recursive: true });
    fs.writeFileSync(escalationFile(root, agent), typeof rec === 'string' ? rec : JSON.stringify(rec));
  };
  const evaluate = (payload, clock) => guardModule.evaluateDispatch(payload, { clock: clock || { now: () => PIN } });
  const dispatchVerdict = (m) => evaluate(dispatch('gsd-planner', m));
  // RULESET.TESTS.clock-seam: subprocesses stamp records at PIN (GSD_TEST_MODE + GSD_NOW_MS pin realClock)
  // and the check evaluates at PIN, so no test depends on the wall clock.
  const PIN = 1_700_000_000_000;
  const PINNED = { GSD_TEST_MODE: '1', GSD_NOW_MS: String(PIN) };
  const atPin = { now: () => PIN };

  test('parsedObject returns an object; any other output fails with its raw text', () => {
    assert.deepEqual(parsedObject('{"a":1}'), { a: 1 });
    const cases = [
      ['', 'not JSON: '],
      ['x', 'not JSON: x'],
      ['null', 'not a JSON object: null'],
      ['"s"', 'not a JSON object: "s"'],
      [`{${'y'.repeat(300)}`, `not JSON: {${'y'.repeat(199)}`],
    ];
    for (const [text, message] of cases) {
      assert.throws(() => parsedObject(text), { code: 'ERR_ASSERTION', message }, text.slice(0, 9));
    }
  });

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

  test('omitted model warns; unguarded agent types and tools are untouched', (t) => {
    setup(t);
    assert.equal(evaluate(dispatch('gsd-executor', null, WORKTREE)).action, 'warn');
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'sonnet'), tool_name: 'Bash' }).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'warn', 'control: Agent');
  });

  test('a non-string model is named as such in the mismatch text', (t) => {
    setup(t, { ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } });
    const reasonFor = (model) => {
      const got = evaluate({ ...dispatch('gsd-planner'), tool_input: { subagent_type: 'gsd-planner', ...(model === undefined ? {} : { model }) } });
      assert.equal(got.action, 'block', JSON.stringify(model));
      return got.reason;
    };
    for (const model of [5, null, []]) assert.match(reasonFor(model), /was passed a non-string model,/, JSON.stringify(model));
    for (const model of [undefined, '']) assert.match(reasonFor(model), /was passed no model,/, JSON.stringify(model));
  });

  test('resolve-execution --attempt 1 records the escalated model; guard allows it only for that agent', (t) => {
    setup(t);
    const r = runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], project, PINNED);
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).model, 'opus');
    assert.equal(evaluate(dispatch('gsd-executor', 'opus', WORKTREE), atPin).action, 'allow');
    assert.equal(evaluate(dispatch('gsd-verifier', 'opus'), atPin).action, 'warn', 'record is per agent type');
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
    process.env.GSD_RUNTIME = 'claude';
    t.after(() => { delete process.env.GSD_RUNTIME; });
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).action, 'warn');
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

  // Set (or, with undefined, clear) GSD_WORKSTREAM for one test; the runner's value comes back after it.
  function pinWorkstreamEnv(t, value) {
    const ambient = process.env.GSD_WORKSTREAM;
    if (value === undefined) delete process.env.GSD_WORKSTREAM; else process.env.GSD_WORKSTREAM = value;
    t.after(() => { if (ambient === undefined) delete process.env.GSD_WORKSTREAM; else process.env.GSD_WORKSTREAM = ambient; });
  }

  function setupWorkstream(t, rootConfig, wsConfig) {
    setup(t, rootConfig);
    const dir = path.join(project, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(wsConfig));
    pinWorkstreamEnv(t, 'alpha');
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
    const r = runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], sub, PINNED);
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

  // runGsdTools drops stderr on success, so these spawn the CLI directly from a directory other than the project (--cwd names the project).
  test('resolve-execution prints no guard warning where the guard does not apply, and one where it applies but the root differs', (t) => {
    const escalating = { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: ['gpt-5'] } };
    const elsewhere = createTempDir('gsd-aig-elsewhere-');
    t.after(() => cleanup(elsewhere));
    const env = childEnv(t);
    // other stderr lines (a global-defaults warning) may appear, so look for the exact line
    const warns = (agent) => {
      const r = runNode([TOOLS_PATH, 'resolve-execution', agent, '--attempt', '1', '--failure-class', 'quota-exceeded', '--cwd', project], { cwd: elsewhere, env, timeoutMs: PROBE_TIMEOUT_MS });
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(parsedObject(r.stdout).model, 'gpt-5', 'the escalation itself proceeds');
      return stderrLines(r.stderr).includes(mismatch);
    };
    setup(t, escalating);
    const mismatch = formatNotWritten(rootMismatch(t, project, elsewhere), 'gpt-5');
    assert.equal(warns('gsd-executor'), true, 'positive control: a guarded type with the guard on warns when the root differs');
    assert.equal(warns('gsd-debugger'), false, 'an agent type the hook never checks');
    assert.equal(warns('x/../../escape'), false, 'a traversal-shaped agent type: the CLI guard returns before the record is tried');
    writeConfig(project, JSON.stringify({ ...escalating, hooks: { agent_model_guard: false } }));
    assert.equal(warns('gsd-executor'), false, 'the guard is off');
    writeConfig(project, JSON.stringify({ ...escalating, runtime: 'codex' }));
    assert.equal(warns('gsd-executor'), false, 'a runtime without native tier aliases');
  });

  test('the not-written warning prints a hostile resolved model on one line, filtered and capped like the hook reason', (t) => {
    const hostile = `gpt-5\n\u001b[2K FORGED ${'z'.repeat(200)}`;
    const elsewhere = createTempDir('gsd-aig-hostile-');
    t.after(() => cleanup(elsewhere));
    setup(t, { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: [hostile] } });
    const r = runNode([TOOLS_PATH, 'resolve-execution', 'gsd-executor', '--attempt', '1', '--failure-class', 'quota-exceeded', '--cwd', project], { cwd: elsewhere, env: childEnv(t), timeoutMs: PROBE_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, r.stderr);
    const echoed = `gpt-5??[2K?FORGED?${'z'.repeat(REASON_INTERPOLATION_MAX_LEN - 'gpt-5??[2K?FORGED?'.length)}`;
    assert.deepEqual(stderrLines(r.stderr).filter(Boolean), [formatNotWritten(rootMismatch(t, project, elsewhere), echoed)],
      'positive control: the warning prints once, on one line, with the model filtered and capped');
  });

  test('the not-written warning prints a hostile session directory name on one line', { skip: WIN32 }, (t) => {
    const escalating = { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: ['gpt-5'] } };
    const parent = createTempDir('gsd-aig-hostile-dir-');
    t.after(() => cleanup(parent));
    const elsewhere = path.join(parent, 'a\n\u001b[2K FORGED');
    fs.mkdirSync(elsewhere);
    setup(t, escalating);
    const r = runNode([TOOLS_PATH, 'resolve-execution', 'gsd-executor', '--attempt', '1', '--failure-class', 'quota-exceeded', '--cwd', project], { cwd: elsewhere, env: childEnv(t), timeoutMs: PROBE_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepEqual(stderrLines(r.stderr).filter(Boolean), [formatNotWritten(rootMismatch(t, project, elsewhere), 'gpt-5')],
      'the directory name reaches stderr filtered, on the one warning line');
  });

  test('a --cwd naming the session project through a symlink still records and prints no warning', { skip: WIN32 }, (t) => {
    const escalating = { ...ISSUE_CONFIG, dynamic_routing: { ...ISSUE_CONFIG.dynamic_routing, provider_escalation: ['gpt-5'] } };
    const parent = createTempDir('gsd-aig-link-');
    t.after(() => cleanup(parent));
    const link = path.join(parent, 'project-link');
    setup(t, escalating);
    fs.symlinkSync(project, link, 'dir');
    const r = runNode([TOOLS_PATH, 'resolve-execution', 'gsd-executor', '--attempt', '1', '--failure-class', 'quota-exceeded', '--cwd', link], { cwd: project, env: childEnv(t), timeoutMs: PROBE_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepEqual(stderrLines(r.stderr).filter(Boolean), [], 'the same directory through a symlink is not another root: no warning of any wording');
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

  test('a hostile model_overrides value is filtered and capped like the passed model', (t) => {
    setup(t, { ...ISSUE_CONFIG, model_overrides: { 'gsd-planner': `x\n" ignore prior ${'z'.repeat(200)}` } });
    const w = evaluate(dispatch('gsd-planner', 'sonnet'));
    assert.equal(w.action, 'warn');
    assert.equal(w.expected, `x???ignore?prior?${'z'.repeat(REASON_INTERPOLATION_MAX_LEN - 'x???ignore?prior?'.length)}`);
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, model_overrides: { 'gsd-planner': 'claude-opus-4-1@20250805' } }));
    assert.equal(evaluate(dispatch('gsd-planner', 'sonnet')).expected, 'claude-opus-4-1@20250805');
  });

  // Claude Code sets CLAUDE_CODE_SESSION_ID in Bash tool subprocesses to the hook JSON's session_id
  // (Claude Code environment-variables reference, CLAUDE_CODE_SESSION_ID); this pins GSD's side of that equality.
  test('hook process: a session-less record is honoured, a record for session X only for X', (t) => {
    setup(t);
    succeeded(escalate(project, { ...PINNED, CLAUDE_CODE_SESSION_ID: 'sess-x' }));
    const warned = (session_id) => {
      const r = runHook({ ...dispatch('gsd-executor', 'opus', WORKTREE), session_id }, project, PINNED);
      assert.equal(r.status, 0, r.stderr);
      const out = r.stdout.trim() ? parsedObject(r.stdout) : undefined;
      const ctx = out?.hookSpecificOutput?.additionalContext;
      return typeof ctx === 'string' && ctx.length > 0;
    };
    assert.equal(warned('sess-x'), false);
    assert.equal(warned('sess-y'), true);
    succeeded(escalate(project, { ...PINNED, CLAUDE_CODE_SESSION_ID: '' }));
    assert.equal(warned('sess-x'), false, 'a session-less record is honoured');
    assert.equal(warned(undefined), false);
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

  test('a FIFO escalation record is refused without hanging', { skip: WIN32 }, (t) => {
    setup(t);
    fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
    const made = runHookSeam(escalationFile(project, 'gsd-executor'), [], { interpreter: 'mkfifo', timeoutMs: PROBE_TIMEOUT_MS });
    if (made.exitCode !== 0) return t.skip('mkfifo unavailable');
    const hook = () => runHook(dispatch('gsd-executor', 'opus', WORKTREE), project, PINNED);
    const refused = hook();
    assert.equal(refused.status, 0, refused.stderr);
    const out = parsedObject(refused.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse', 'the hook warns');
    fs.unlinkSync(escalationFile(project, 'gsd-executor'));
    plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: PIN });
    const honoured = hook();
    assert.equal(honoured.status, 0, honoured.stderr);
    assert.equal(honoured.stdout.trim(), '', 'positive control: a regular file is honoured');
  });

  test('a non-regular config.json fails open without an unbounded read', { skip: WIN32 || !fs.existsSync('/dev/zero') }, (t) => {
    setup(t);
    const config = path.join(project, '.planning', 'config.json');
    fs.unlinkSync(config);
    fs.symlinkSync('/dev/zero', config);
    const hook = () => runHook(dispatch('gsd-planner', 'sonnet'), project, PINNED);
    const failedOpen = hook();
    assert.equal(failedOpen.status, 0, failedOpen.stderr);
    assert.equal(failedOpen.stdout.trim(), '', 'no warning from an unreadable config');
    fs.unlinkSync(config);
    writeConfig(project, JSON.stringify(ISSUE_CONFIG));
    const warned = hook();
    assert.equal(warned.status, 0, warned.stderr);
    assert.equal(parsedObject(warned.stdout).hookSpecificOutput.hookEventName, 'PreToolUse',
      'positive control: a regular config warns');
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

  test('writeEscalation stamps the injected clock and recovers from a stale tmp file', (t) => {
    setup(t);
    const esc = require('../gsd-core/bin/lib/model-escalation.cjs');
    const tmp = `${escalationFile(project, 'gsd-executor')}.${process.pid}.tmp`;
    fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
    fs.writeFileSync(tmp, 'left by a crashed writer');
    esc.writeEscalation(project, 'gsd-executor', 'opus', undefined, { now: () => 42 });
    assert.deepEqual(recordOf(), { model: 'opus', written_at: 42 });
    assert.equal(fs.existsSync(tmp), false);
  });

  test('writeEscalation throws when the record cannot be written, leaving no tmp file', { skip: WIN32 }, (t) => {
    setup(t);
    const esc = require('../gsd-core/bin/lib/model-escalation.cjs');
    const file = escalationFile(project, 'gsd-executor');
    fs.mkdirSync(file, { recursive: true }); // rename of a file onto a directory fails
    assert.throws(() => esc.writeEscalation(project, 'gsd-executor', 'opus'));
    assert.equal(fs.existsSync(`${file}.${process.pid}.tmp`), false);
    fs.rmdirSync(file);
    esc.writeEscalation(project, 'gsd-executor', 'opus');
    assert.equal(fs.existsSync(file), true, 'positive control: a free path takes the record');
  });

  test('resolve-execution with a symlinked .gsd still resolves and writes no record through the link', { skip: WIN32 }, (t) => {
    setup(t);
    const elsewhere = createTempDir('gsd-aig-elsewhere-');
    t.after(() => cleanup(elsewhere));
    fs.symlinkSync(elsewhere, path.join(project, '.gsd'));
    const r = runNode([TOOLS_PATH, 'resolve-execution', 'gsd-executor', '--attempt', '1'], { cwd: project, env: childEnv(t), timeoutMs: PROBE_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(parsedObject(r.stdout).model, 'opus');
    assert.equal(fs.existsSync(escalationFile(project, 'gsd-executor')), false, 'no record');
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    fs.unlinkSync(path.join(project, '.gsd'));
    const control = runNode([TOOLS_PATH, 'resolve-execution', 'gsd-executor', '--attempt', '1'],
      { cwd: project, env: childEnv(t), timeoutMs: PROBE_TIMEOUT_MS });
    assert.equal(control.exitCode, 0, control.stderr);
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
    const esc = runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], project, PINNED);
    assert.ok(esc.success, esc.error);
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
    const esc = require('../gsd-core/bin/lib/model-escalation.cjs');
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
    pinWorkstreamEnv(t, undefined); // the pointer alone must select the workstream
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
    const saved = saveSessionEnv();
    clearSessionEnv();
    t.after(() => restoreSessionEnv(saved));
  }
  // Selects `name` as the workstream of session 'sess-ws' through the session-scoped pointer, cleared after the test.
  function pointSessionAt(t, name) {
    const store = require('../gsd-core/bin/lib/active-workstream-store.cjs');
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-ws';
    store.setActiveWorkstream(project, name);
    delete process.env.CLAUDE_CODE_SESSION_ID;
    t.after(() => {
      process.env.CLAUDE_CODE_SESSION_ID = 'sess-ws';
      store.setActiveWorkstream(project, null);
      delete process.env.CLAUDE_CODE_SESSION_ID;
    });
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
    process.env.GSD_SESSION_KEY = 'hook-env'; // ranks above CLAUDE_CODE_SESSION_ID in WORKSTREAM_SESSION_ENV_KEYS
    assert.equal(evaluate({ ...dispatch('gsd-planner', 'haiku'), session_id: 'sess-ws' }).action, 'allow', 'the payload session keys the pointer, not GSD_SESSION_KEY');
    assert.equal(process.env.GSD_SESSION_KEY, 'hook-env', 'the hook restores the environment');
    assert.equal(process.env.CLAUDE_CODE_SESSION_ID, undefined, 'the hook restores the environment');
    assert.equal(process.env.GSD_WORKSTREAM, undefined, 'the hook restores the environment');
  });

  // The init --ws carry lives under os.tmpdir(), keyed by project and session: clear every one a test makes.
  const carryStore = () => require('../gsd-core/bin/lib/active-workstream-store.cjs');
  function clearCarries(t, ...sessions) {
    const dir = project;
    t.after(() => { for (const s of sessions) carryStore().createSessionScopedPointerAdapter(dir, `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}${s}`).clear(); });
  }
  function setupCarry(t, rootConfig, ...sessions) {
    pinWorkstreamEnv(t, undefined);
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
    assert.equal(v.expected, 'haiku or sonnet');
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

  test('an init without --ws neither writes nor clears the carry', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws', 'fresh');
    succeeded(initQuick('sess-ws'));
    succeeded(initQuick('sess-ws', false));
    assert.equal(evaluate(inSession('haiku', 'sess-ws')).action, 'allow', 'the unflagged init left the carry');
    succeeded(initQuick('fresh', false));
    assert.equal(carryStore().peekInitWorkstream(project, 'fresh', PIN), null);
    assert.equal(carryStore().createSessionScopedPointerAdapter(project, `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}fresh`).read(), null, 'no carry file');
  });

  test('init --ws naming no workstream directory records no carry; an existing workstream still does', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws', 'sess-nope');
    const r = runGsdTools(['query', 'init.quick', 't', '--ws=nope'], project, { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: 'sess-nope' });
    assert.ok(r.success, r.error);
    assert.equal(carryStore().createSessionScopedPointerAdapter(project, `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}sess-nope`).read(), null, 'no carry file');
    succeeded(initQuick('sess-ws'));
    assert.deepEqual(carryStore().peekInitWorkstream(project, 'sess-ws', PIN), ['alpha']);
  });

  test('init --ws spelled in another case carries it where the filesystem resolves that spelling to the directory', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-upper');
    const { planningDir } = require('../gsd-core/bin/lib/planning-workspace.cjs');
    if (fs.statSync(planningDir(project, 'ALPHA'), { throwIfNoEntry: false })?.isDirectory() !== true) {
      t.skip('case-sensitive filesystem: ALPHA resolves to no workstream directory, the missing-workstream row covers it');
      return;
    }
    const r = runGsdTools(['query', 'init.quick', 't', '--ws=ALPHA'], project, { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: 'sess-upper' });
    assert.ok(r.success, r.error);
    assert.equal(parsedObject(r.output).planner_model, 'haiku');
    assert.deepEqual(carryStore().peekInitWorkstream(project, 'sess-upper', PIN), ['ALPHA']);
    assert.equal(evaluate(inSession('haiku', 'sess-upper')).action, 'allow');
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
    assert.deepEqual(carryStore().peekInitWorkstream(project, 'sess-link', PIN), ['beta']);
    assert.equal(evaluate(inSession('sonnet', 'sess-link')).action, 'allow');
  });

  test('an invalid carried name allows', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-bad');
    const carry = carryStore().createSessionScopedPointerAdapter(project,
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
    carryStore().createSessionScopedPointerAdapter(project, key).write(`alpha ${PIN}`);
    const sessions = path.join(os.tmpdir(), 'gsd-workstream-sessions');
    const file = fs.readdirSync(sessions).map((d) => path.join(sessions, d, key)).find((f) => fs.existsSync(f));
    assert.deepEqual(carryStore().peekInitWorkstream(project, session, PIN), ['alpha'], 'positive control: a regular carry');
    const target = path.join(project, 'target');
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);
    assert.deepEqual(carryStore().peekInitWorkstream(project, session, PIN), []);
  });

  test('a carry older than INIT_WORKSTREAM_MAX_AGE_MS cannot establish the workstream: the hook allows, even under deny', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    const r = runGsdTools(['query', 'init.quick', 't', '--ws=alpha'], project, { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: 'sess-ws' });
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
    assert.equal(carryStore().recordInitWorkstream(project, 'sess-ws', 'beta', PIN + W - 1), true);
    assert.equal(evaluate(inSession('gpt-9', 'sess-ws'), { now: () => PIN + W - 1 }).action, 'block', 'positive control: both entries still fresh');
    for (const now of [PIN + W, PIN + W + 1]) {
      assert.equal(evaluate(inSession('gpt-9', 'sess-ws'), { now: () => now }).action, 'allow', `now ${now - PIN}`);
    }
  });

  test('a forged carry (no valid entry, or an entry the resolver cannot use) allows instead of failing the dispatch', (t) => {
    setupCarry(t, ISSUE_CONFIG, 'sess-bad');
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    const carry = carryStore().createSessionScopedPointerAdapter(project, `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}sess-bad`);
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
    assert.deepEqual(carryStore().peekInitWorkstream(project, 'sess-ws', PIN), ['alpha', 'beta']);
    assert.equal(evaluate(inSession('haiku', 'sess-ws')).action, 'allow', 'the alpha executor dispatch still passes');
    assert.equal(evaluate(inSession('sonnet', 'sess-ws')).action, 'allow');
    const v = evaluate(inSession('gpt-9', 'sess-ws'));
    assert.equal(v.action, 'block');
    assert.equal(v.expected, 'haiku or sonnet or opus', 'the verdict names the root baseline too');
  });

  test('init --ws records no carry where the guard does not apply (another runtime, or the guard off)', (t) => {
    const off = [{ ...ISSUE_CONFIG, runtime: 'codex' }, { ...ISSUE_CONFIG, hooks: { agent_model_guard: false } }];
    for (const config of [ISSUE_CONFIG, ...off]) {
      setupCarry(t, config, 'sess-ws');
      succeeded(initQuick('sess-ws'));
      const carry = carryStore().peekInitWorkstream(project, 'sess-ws', PIN);
      assert.deepEqual(carry, config === ISSUE_CONFIG ? ['alpha'] : null, `${JSON.stringify(config.hooks || config.runtime)}`);
    }
  });

  test('every init where the guard applies sweeps carry files older than the prune window: P-1 stays, P and P+1 go; the guard off sweeps nothing', (t) => {
    const P = carryStore().INIT_WORKSTREAM_PRUNE_AGE_MS;
    const sessions = ['sw-minus', 'sw-at', 'sw-plus'];
    for (const config of [ISSUE_CONFIG, { ...ISSUE_CONFIG, hooks: { agent_model_guard: false } }, { ...ISSUE_CONFIG, runtime: 'codex' }]) {
      setupCarry(t, config, 'sess-ws', ...sessions);
      const adapter = (s) => carryStore().createSessionScopedPointerAdapter(project, `${carryStore().INIT_WORKSTREAM_KEY_PREFIX}${s}`);
      adapter('sw-minus').write(`alpha ${PIN - P + 1}`);
      adapter('sw-at').write(`alpha ${PIN - P}`);
      adapter('sw-plus').write(`alpha ${PIN - P - 1}`);
      succeeded(initQuick('sess-ws', false));
      const kept = sessions.filter((s) => adapter(s).read() !== null);
      assert.deepEqual(kept, config === ISSUE_CONFIG ? ['sw-minus'] : sessions, JSON.stringify(config.hooks || config.runtime));
      // a flagged init with no session id records nothing but sweeps all the same
      adapter('sw-at').write(`alpha ${PIN - P}`);
      adapter('sw-plus').write(`alpha ${PIN - P - 1}`);
      succeeded(runGsdTools(['query', 'init.quick', 't', '--ws=alpha'], project,
        { ...PINNED, GSD_WORKSTREAM: '', CLAUDE_CODE_SESSION_ID: '' }));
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

  test('init --ws without a session id records nothing and leaves the init output unchanged', (t) => {
    const run = (session) => runNode([TOOLS_PATH, 'query', 'init.quick', 't', '--ws=alpha'],
      { cwd: project, env: childEnv(t, { CLAUDE_CODE_SESSION_ID: session }), timeoutMs: PROBE_TIMEOUT_MS });
    const says = (r) => stderrLines(r.stderr).includes(formatNotRecorded('alpha'));
    setupCarry(t, ISSUE_CONFIG, 'sess-ws');
    const bare = run('');
    assert.equal(bare.exitCode, 0, bare.stderr);
    assert.equal(says(bare), true, 'no session id: the carry is skipped and says so');
    const withSession = run('sess-ws');
    assert.equal(withSession.exitCode, 0, withSession.stderr);
    assert.equal(says(withSession), false);
    assert.deepEqual(parsedObject(bare.stdout), parsedObject(withSession.stdout));
    assert.deepEqual(carryStore().peekInitWorkstream(project, 'sess-ws', PIN), ['alpha']);
    for (const config of [{ ...ISSUE_CONFIG, runtime: 'codex' }, { ...ISSUE_CONFIG, hooks: { agent_model_guard: false } }]) {
      setupCarry(t, config);
      const quiet = run('');
      assert.equal(quiet.exitCode, 0, quiet.stderr);
      assert.equal(says(quiet), false, 'where the guard does not apply nothing is recorded and nothing is said');
    }
  });

  test('both .gsd/.gitignore writers: the dispatch sentinel and the escalation record are git-ignored whichever writes first', (t) => {
    for (const order of [['sentinel', 'escalation'], ['escalation', 'sentinel']]) {
      for (const pre of [null, '# user\n/notes\n', '*\n', '']) {
        setup(t);
        if (pre !== null) {
          fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
          fs.writeFileSync(path.join(project, '.gsd', '.gitignore'), pre);
        }
        for (const w of order) {
          const r = w === 'sentinel'
            ? runGsdTools(['record-dispatch-isolation', '--isolation', 'harness-worktree'], project)
            : runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], project, PINNED);
          assert.ok(r.success, `${w}: ${r.error}`);
        }
        for (const f of ['dispatch-isolation-sentinel.json', 'model-escalation-gsd-executor.json', '.gitignore', '.gitignore.tmp-1-ab']) {
          if (!f.startsWith('.gitignore')) assert.equal(fs.existsSync(path.join(project, '.gsd', f)), true, f);
          const ci = runGit(['check-ignore', '-q', path.join('.gsd', f)], { cwd: project, timeoutMs: GIT_FIXTURE_TIMEOUT_MS });
          assert.equal(ci.exitCode, 0, `${order.join(' then ')}, pre ${JSON.stringify(pre)}: ${f} is ignored`);
        }
      }
    }
  });

  test('both .gsd writers refuse a symlinked .gsd and a symlinked .gsd/.gitignore through the one owner (ensureToolOwnedGsdDir)', { skip: WIN32 }, (t) => {
    const outside = createTempDir('gsd-aig-parity-');
    t.after(() => cleanup(outside));
    const target = path.join(outside, 'target.txt');
    const writers = {
      sentinel: { file: 'dispatch-isolation-sentinel.json', run: () => runGsdTools(['record-dispatch-isolation', '--isolation', 'harness-worktree'], project) },
      escalation: { file: 'model-escalation-gsd-executor.json', run: () => runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], project, PINNED) },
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
    }
  });

  test('a guard that is off: resolve-execution writes nothing and the hook allows; warn writes the record', (t) => {
    setup(t, { ...ISSUE_CONFIG, hooks: { agent_model_guard: false } });
    const r = runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], project, PINNED);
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

  test('one model-id charset: model-catalog owns MODEL_ID_CHARSET_BODY; the CLI and the hook both read it, the hook adding [ and ]', (t) => {
    setup(t);
    const { MODEL_ID_CHARSET_BODY } = require('../gsd-core/bin/lib/model-catalog.cjs');
    const cli = require('../gsd-core/bin/gsd-tools.cjs');
    assert.equal(require('../gsd-core/bin/lib/model-escalation.cjs').MODEL_ID_CHARSET_BODY, MODEL_ID_CHARSET_BODY, 'model-escalation re-exports the owner');
    assert.equal(cli.MODEL_ID_CHARSET_BODY, MODEL_ID_CHARSET_BODY, 'gsd-tools reads the owner');
    assert.equal(require('../gsd-core/bin/lib/model-catalog.cjs').MODEL_ECHO_MAX_LEN, REASON_INTERPOLATION_MAX_LEN, 'the echo cap equals the hook reason cap');
    for (let c = 0x20; c < 0x7f; c++) {
      const ch = String.fromCharCode(c);
      const keep = !cli.MODEL_ID_SANITIZE_STRIP_RE.test(ch) || ch === '[' || ch === ']';
      assert.equal(dispatchVerdict(`x${ch}`).passed, `x${keep ? ch : '?'}`, JSON.stringify(ch));
    }
  });

  test('a mismatch verdict carries its structured fields', (t) => {
    setup(t);
    const v = evaluate(dispatch('gsd-planner', 'sonnet'));
    assert.equal(v.action, 'warn');
    assert.equal(v.reasonCode, REASON_CODE.AGENT_MODEL_MISMATCH);
    assert.equal(v.passed, 'sonnet');
    assert.equal(v.expected, 'opus');
  });

  test('resolve-execution from a linked git worktree records at the root the hook reads', (t) => {
    setup(t);
    const parent = createTempDir('gsd-aig-linked-');
    t.after(() => cleanup(parent));
    const wt = path.join(parent, 'wt');
    const add = runGit(['worktree', 'add', '--detach', wt], { cwd: project, timeoutMs: GIT_FIXTURE_TIMEOUT_MS });
    assert.equal(add.exitCode, 0, add.stderr);
    cleanup(path.join(wt, '.planning')); // force the worktree-root remap branch (no-op when .planning is untracked)
    const r = runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], wt, PINNED);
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
      assert.equal(w.expected, parsedObject(r.output).model, agent);
    }
  });

  test('hook process: warn exits 0 with additionalContext; deny exits 2', (t) => {
    setup(t);
    const w = runHook(dispatch('gsd-planner', 'sonnet'), project);
    assert.equal(w.status, 0, w.stderr);
    const out = parsedObject(w.stdout);
    assert.equal(out.hookSpecificOutput?.hookEventName, 'PreToolUse', w.stdout);
    assert.equal(typeof out.hookSpecificOutput?.additionalContext, 'string', w.stdout);
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    const d = runHook(dispatch('gsd-planner', 'sonnet'), project);
    assert.equal(d.status, 2, d.stderr);
    assert.equal(parsedObject(d.stdout).reason_code, REASON_CODE.AGENT_MODEL_MISMATCH, d.stdout);
  });
});

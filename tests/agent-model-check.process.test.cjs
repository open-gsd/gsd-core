'use strict';

/**
 * Cases of the Agent model check (#5328) that need a real process: the hook's stdin and exit code, a read that a named
 * pipe or a device could block (bounded from outside), and git's own answer on what is ignored. The in-process cases are
 * in tests/agent-model-check.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runHook: runHookSeam, runGit, runNode } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS, GIT_FIXTURE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { runGsdTools, isolateGitConfigEnv, createTempDir, cleanup, saveSessionEnv, restoreSessionEnv, clearSessionEnv } = require('./helpers.cjs');
const { carryDirOf } = require('./helpers/workstream-carry.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { skipUnless, platformSkip } = require('./helpers/bash-probe.cjs');
const { REASON_CODE } = require('../hooks/lib/isolation-deny-reason.js');
const {
  runHook, writeConfig, parsedObject, ISSUE_CONFIG, PIN, PINNED, agentDispatch, modelProject, plantEscalation,
} = require('./helpers/agent-isolation-guard-fixtures.cjs');

describe('agent-model-check.js: #5328 — cases that need a real process', () => {
  const { escalationFile } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const WIN32 = process.platform === 'win32';
  const WORKTREE = { isolation: 'worktree' };
  const succeeded = (r) => assert.ok(r.success, r.error);
  const escalate = (project, env = PINNED) =>
    runGsdTools(['resolve-execution', 'gsd-executor', '--attempt', '1'], project, env);

  // Claude Code sets CLAUDE_CODE_SESSION_ID in Bash tool subprocesses to the hook JSON's session_id
  // (Claude Code environment-variables reference, CLAUDE_CODE_SESSION_ID); this pins GSD's side of that equality.
  test('hook process (stdin session_id): a session-less record is honoured, a record for session X only for X', (t) => {
    const project = modelProject(t);
    succeeded(escalate(project, { ...PINNED, CLAUDE_CODE_SESSION_ID: 'sess-x' }));
    const warned = (session_id) => {
      const r = runHook({ ...agentDispatch(project, 'gsd-executor', 'opus', WORKTREE), session_id }, project, PINNED);
      assert.equal(r.status, 0, r.stderr);
      const out = r.stdout.trim() ? parsedObject(r.stdout) : undefined;
      const ctx = out?.hookSpecificOutput?.additionalContext;
      return typeof ctx === 'string' && ctx.length > 0;
    };
    assert.equal(warned('sess-x'), false);
    assert.equal(warned('sess-y'), true);
    succeeded(escalate(project, { ...PINNED, CLAUDE_CODE_SESSION_ID: '' }));
    assert.equal(warned('sess-y'), false, 'a session-less record is honoured');
    assert.equal(warned(undefined), false);
  });

  test('a FIFO escalation record is refused without hanging (hook child process bounds the named-pipe read)', { skip: WIN32 || skipUnless('mkfifo') }, (t) => {
    const project = modelProject(t);
    fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
    const made = runHookSeam(escalationFile(project, 'gsd-executor'), [], { interpreter: 'mkfifo', timeoutMs: PROBE_TIMEOUT_MS });
    assert.equal(made.exitCode, 0, made.stderr);
    const hook = () => runHook(agentDispatch(project, 'gsd-executor', 'opus', WORKTREE), project, PINNED);
    const refused = hook();
    assert.equal(refused.status, 0, refused.stderr);
    const out = parsedObject(refused.stdout);
    assert.equal(out.hookSpecificOutput?.hookEventName, 'PreToolUse', `the hook warns: ${refused.stdout}`);
    fs.unlinkSync(escalationFile(project, 'gsd-executor'));
    plantEscalation(project, 'gsd-executor', { model: 'opus', written_at: PIN });
    const honoured = hook();
    assert.equal(honoured.status, 0, honoured.stderr);
    assert.equal(honoured.stdout.trim(), '', 'positive control: a regular file is honoured');
  });

  test('a FIFO named like an init --ws carry never blocks a read or a record (child processes bound the named-pipe read)', { skip: WIN32 || skipUnless('mkfifo') }, (t) => {
    const { INIT_WORKSTREAM_KEY_PREFIX: PREFIX } = require('../gsd-core/bin/lib/active-workstream-store.cjs');
    const saved = saveSessionEnv();
    clearSessionEnv();
    t.after(() => restoreSessionEnv(saved));
    const base = createTempDir('gsd-carry-fifo-');
    const session = path.basename(base);
    const dir = carryDirOf(t, base, session, PIN);
    t.after(() => cleanup(base));
    const fifoSession = `${session}-fifo`;
    const fifo = path.join(dir, `${PREFIX}${fifoSession}`);
    const made = runHookSeam(fifo, [], { interpreter: 'mkfifo', timeoutMs: PROBE_TIMEOUT_MS });
    assert.equal(made.exitCode, 0, made.stderr);
    t.after(() => cleanup(fifo));
    const lib = path.resolve(__dirname, '../gsd-core/bin/lib/active-workstream-store.cjs');
    const run = (code) => runNode(['-e', code, lib, base, fifoSession, session], { env: isolatedEnv({ home: base }), timeoutMs: PROBE_TIMEOUT_MS });
    const peeked = run('const s = require(process.argv[1]); const ctx = require(process.argv[1].replace("active-workstream-store", "project-context")).resolveProjectContext(process.argv[2], { explicit: process.argv[2] }); console.log(JSON.stringify(s.peekInitWorkstream(ctx, process.argv[3], 0)));');
    assert.equal(peeked.timedOut, false, 'peek returned instead of blocking');
    assert.equal(peeked.exitCode, 0, peeked.stderr);
    assert.equal(peeked.stdout.trim(), '[]', 'a FIFO reads as lapsed');
    const recorded = run('const s = require(process.argv[1]); const ctx = require(process.argv[1].replace("active-workstream-store", "project-context")).resolveProjectContext(process.argv[2], { explicit: process.argv[2] }); console.log(String(s.recordInitWorkstream(ctx, process.argv[4], "beta", Date.now())));');
    assert.equal(recorded.timedOut, false, 'record returned instead of blocking');
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    assert.equal(recorded.stdout.trim(), 'true');
    assert.equal(fs.existsSync(fifo), false, 'the sweep removes the FIFO');
  });

  test('a non-regular config.json fails open without an unbounded read (hook child process bounds the device read)', { skip: WIN32 || (!fs.existsSync('/dev/zero') && platformSkip('no /dev/zero')) }, (t) => {
    const project = modelProject(t);
    const config = path.join(project, '.planning', 'config.json');
    fs.unlinkSync(config);
    fs.symlinkSync('/dev/zero', config);
    const hook = () => runHook(agentDispatch(project, 'gsd-planner', 'sonnet'), project, PINNED);
    const failedOpen = hook();
    assert.equal(failedOpen.status, 0, failedOpen.stderr);
    assert.equal(failedOpen.stdout.trim(), '', 'no warning from an unreadable config');
    fs.unlinkSync(config);
    writeConfig(project, JSON.stringify(ISSUE_CONFIG));
    const warned = hook();
    assert.equal(warned.status, 0, warned.stderr);
    assert.equal(parsedObject(warned.stdout).hookSpecificOutput?.hookEventName, 'PreToolUse',
      `positive control: a regular config warns: ${warned.stdout}`);
  });

  test('both .gsd/.gitignore writers: git ignores the dispatch sentinel and the escalation record whichever writes first', (t) => {
    t.after(isolateGitConfigEnv());
    for (const order of [['sentinel', 'escalation'], ['escalation', 'sentinel']]) {
      for (const pre of [null, '# user\n/notes\n', '*\n', '']) {
        const project = modelProject(t);
        if (pre !== null) {
          fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
          fs.writeFileSync(path.join(project, '.gsd', '.gitignore'), pre);
        }
        for (const w of order) {
          const r = w === 'sentinel'
            ? runGsdTools(['record-dispatch-isolation', '--isolation', 'harness-worktree'], project)
            : escalate(project);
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

  test('hook process exit codes: warn exits 0 with additionalContext; deny exits 2', (t) => {
    const project = modelProject(t);
    const w = runHook(agentDispatch(project, 'gsd-planner', 'sonnet'), project);
    assert.equal(w.status, 0, w.stderr);
    const out = parsedObject(w.stdout);
    assert.equal(out.hookSpecificOutput?.hookEventName, 'PreToolUse', w.stdout);
    const told = out.hookSpecificOutput?.additionalContext;
    assert.equal(typeof told, 'string', w.stdout);
    // The model-visible text names what was passed, what GSD resolved and the way to escalate on purpose.
    for (const part of ['model="sonnet"', 'model="opus"', 'resolve-execution gsd-planner --attempt N']) assert.ok(told.includes(part), `${part} in: ${told}`);
    writeConfig(project, JSON.stringify({ ...ISSUE_CONFIG, hooks: { agent_model_guard: 'deny' } }));
    const d = runHook(agentDispatch(project, 'gsd-planner', 'sonnet'), project);
    assert.equal(d.status, 2, d.stderr);
    const denied = parsedObject(d.stdout);
    assert.equal(denied.reason_code, REASON_CODE.AGENT_MODEL_MISMATCH, d.stdout);
    for (const part of ['model="sonnet"', 'model="opus"']) assert.ok(String(denied.reason).includes(part), `${part} in the deny reason: ${d.stdout}`);
  });
});

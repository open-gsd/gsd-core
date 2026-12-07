const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cleanup, createTempDir, toPosixPath } = require('./helpers.cjs');
const { setEnvForTest } = require('./helpers/isolated-env.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { makeFakeClock } = require('./helpers/clock.cjs');

const planningWorkspaceDirect = require('../gsd-core/bin/lib/planning-workspace.cjs');
const { resolveCommitDocsTiers, loadConfig } = require('../gsd-core/bin/lib/config-loader.cjs');

const {
  createPlanningWorkspace,
  createMemoryPointerAdapter,
  planningDir,
  planningPaths,
  withPlanningLock,
  getActiveWorkstream,
  setActiveWorkstream,
} = planningWorkspaceDirect;

describe('planning-workspace: planningDir/planningPaths parity', () => {
  const cwd = '/fake/repo';
  let savedProject;
  let savedWorkstream;

  beforeEach(() => {
    savedProject = process.env.GSD_PROJECT;
    savedWorkstream = process.env.GSD_WORKSTREAM;
    delete process.env.GSD_PROJECT;
    delete process.env.GSD_WORKSTREAM;
  });

  afterEach(() => {
    if (savedProject !== undefined) process.env.GSD_PROJECT = savedProject;
    else delete process.env.GSD_PROJECT;
    if (savedWorkstream !== undefined) process.env.GSD_WORKSTREAM = savedWorkstream;
    else delete process.env.GSD_WORKSTREAM;
  });

  test('matches expected path resolution', () => {
    assert.strictEqual(planningDir(stubProjectContext(cwd), null, null), path.join(cwd, '.planning'));
    assert.strictEqual(planningDir(stubProjectContext(cwd), 'feature-x', null), path.join(cwd, '.planning', 'workstreams', 'feature-x'));
    assert.strictEqual(planningDir(stubProjectContext(cwd), 'feature-x', 'my-app'), path.join(cwd, '.planning', 'my-app', 'workstreams', 'feature-x'));

    const paths = planningPaths(stubProjectContext(cwd), 'feature-x');
    assert.strictEqual(paths.planning, path.join(cwd, '.planning', 'workstreams', 'feature-x'));
    assert.strictEqual(paths.state, path.join(cwd, '.planning', 'workstreams', 'feature-x', 'STATE.md'));
    assert.strictEqual(paths.config, path.join(cwd, '.planning', 'workstreams', 'feature-x', 'config.json'));
  });

  test('rejects traversal and path separators', () => {
    assert.throws(() => planningDir(stubProjectContext(cwd), null, '../../etc'), /invalid path characters/);
    assert.throws(() => planningDir(stubProjectContext(cwd), 'foo/bar', null), /invalid path characters/);
    assert.throws(() => planningDir(stubProjectContext(cwd), 'foo\\bar', null), /invalid path characters/);
  });

  test('normalizes whitespace-only and padded environment scope names (#4462)', () => {
    for (const whitespace of ['  ', '\t', '\n', ' \t\n ']) {
      process.env.GSD_WORKSTREAM = whitespace;
      process.env.GSD_PROJECT = whitespace;
      assert.strictEqual(planningDir(stubProjectContext(cwd)), path.join(cwd, '.planning'));
    }

    process.env.GSD_WORKSTREAM = '  feature-x  ';
    process.env.GSD_PROJECT = '  my-app  ';
    assert.strictEqual(
      planningDir(stubProjectContext(cwd)),
      path.join(cwd, '.planning', 'my-app', 'workstreams', 'feature-x'),
    );
  });

  test('normalizes explicit project and workstream arguments before routing (#4462)', () => {
    assert.strictEqual(planningDir(stubProjectContext(cwd), '\t', '\n'), path.join(cwd, '.planning'));
    assert.strictEqual(
      planningDir(stubProjectContext(cwd), '  feature-x  ', '  my-app  '),
      path.join(cwd, '.planning', 'my-app', 'workstreams', 'feature-x'),
    );
  });

  test('normalizes arbitrary whitespace-padded environment workstream names idempotently (#4462)', () => {
    const whitespace = fc.array(fc.constantFrom(' ', '\t', '\n', '\r'), { maxLength: 8 })
      .map((chars) => chars.join(''));
    const segment = fc.array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789_-'), {
      minLength: 1,
      maxLength: 24,
    }).map((chars) => chars.join(''));

    fc.assert(fc.property(whitespace, segment, whitespace, (leading, name, trailing) => {
      process.env.GSD_WORKSTREAM = `${leading}${name}${trailing}`;
      assert.strictEqual(
        planningDir(stubProjectContext(cwd)),
        path.join(cwd, '.planning', 'workstreams', name),
        'the environment value must resolve exactly as its trimmed form',
      );
    }));

    fc.assert(fc.property(whitespace, (value) => {
      process.env.GSD_WORKSTREAM = value;
      assert.strictEqual(
        planningDir(stubProjectContext(cwd)),
        path.join(cwd, '.planning'),
        'an all-whitespace environment value must be indistinguishable from unset',
      );
    }));
  });
});

describe('planning-workspace: session adapter precedence', () => {
  let savedSession;

  beforeEach(() => {
    savedSession = process.env.GSD_SESSION_KEY;
  });

  afterEach(() => {
    if (savedSession !== undefined) process.env.GSD_SESSION_KEY = savedSession;
    else delete process.env.GSD_SESSION_KEY;
  });

  test('uses session adapter over shared adapter when session key exists', () => {
    process.env.GSD_SESSION_KEY = 'session-123';

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-planning-precedence-'));
    try {
      fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'session-ws'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'shared-ws'), { recursive: true });

      const session = createMemoryPointerAdapter('session-ws');
      const shared = createMemoryPointerAdapter('shared-ws');
      const workspace = createPlanningWorkspace(stubProjectContext(tmpDir), {
        activeWorkstreamAdapters: { session, shared },
      });

      assert.strictEqual(workspace.activeWorkstream.get(), 'session-ws');
    } finally {
      cleanup(tmpDir);
    }
  });
});

describe('planning-workspace: self-heal behavior', () => {
  test('clears invalid pointer names and returns null', () => {
    const adapter = createMemoryPointerAdapter('bad/name');
    const workspace = createPlanningWorkspace(stubProjectContext('/fake/repo'), {
      activeWorkstreamAdapter: adapter,
    });

    assert.strictEqual(workspace.activeWorkstream.get(), null);
    assert.strictEqual(adapter.read(), null);
  });

  test('clears stale pointers when workstream directory is gone', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-planning-workspace-'));
    try {
      fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams'), { recursive: true });
      const adapter = createMemoryPointerAdapter('ghost');
      const workspace = createPlanningWorkspace(stubProjectContext(tmpDir), {
        activeWorkstreamAdapter: adapter,
      });

      assert.strictEqual(workspace.activeWorkstream.get(), null);
      assert.strictEqual(adapter.read(), null);
    } finally {
      cleanup(tmpDir);
    }
  });
});

describe('planning-workspace: lock seam', () => {
  test('exports withPlanningLock and acquires/release lock', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-planning-lock-'));
    try {
      const result = withPlanningLock(stubProjectContext(tmpDir), () => 'ok');
      assert.strictEqual(result, 'ok');
      assert.ok(!fs.existsSync(path.join(tmpDir, '.planning', '.lock')));
    } finally {
      cleanup(tmpDir);
    }
  });

  test('does not retry errors thrown by locked work', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-planning-lock-work-error-'));
    let attempts = 0;
    try {
      assert.throws(() => {
        withPlanningLock(stubProjectContext(tmpDir), () => {
          attempts += 1;
          const err = new Error('write failed inside critical section');
          err.code = 'EIO';
          throw err;
        });
      }, /write failed inside critical section/);
      assert.strictEqual(attempts, 1);
      assert.ok(!fs.existsSync(path.join(tmpDir, '.planning', '.lock')));
    } finally {
      cleanup(tmpDir);
    }
  });
});

describe('planning-workspace direct: functions expose matching behavior', () => {
  let savedSession;

  beforeEach(() => {
    savedSession = process.env.GSD_SESSION_KEY;
    delete process.env.GSD_SESSION_KEY;
  });

  afterEach(() => {
    if (savedSession !== undefined) process.env.GSD_SESSION_KEY = savedSession;
    else delete process.env.GSD_SESSION_KEY;
  });

  test('planning-workspace functions work consistently', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-core-compat-'));
    try {
      fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'alpha'), { recursive: true });

      planningWorkspaceDirect.setActiveWorkstream(stubProjectContext(tmpDir), 'alpha');
      assert.strictEqual(planningWorkspaceDirect.getActiveWorkstream(stubProjectContext(tmpDir)), 'alpha');
      assert.strictEqual(getActiveWorkstream(stubProjectContext(tmpDir)), 'alpha');

      assert.strictEqual(
        planningWorkspaceDirect.planningDir(stubProjectContext(tmpDir), 'feature-x', 'my-project'),
        planningDir(stubProjectContext(tmpDir), 'feature-x', 'my-project')
      );
      assert.deepStrictEqual(
        planningWorkspaceDirect.planningPaths(stubProjectContext(tmpDir), 'feature-x'),
        planningPaths(stubProjectContext(tmpDir), 'feature-x')
      );

      setActiveWorkstream(stubProjectContext(tmpDir), null);
      assert.strictEqual(planningWorkspaceDirect.getActiveWorkstream(stubProjectContext(tmpDir)), null);
    } finally {
      cleanup(tmpDir);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// withPlanningLock PID-liveness staleness + EEXIST safety (audit M1 + M2)
//
// M1: the prior timeout fallback unconditionally unlinked WHATEVER lock existed —
//     even a fresh, live holder's — then re-acquired. A legitimate op taking
//     longer than lockTimeout (10 000 ms) got its lock force-stolen. The fix gates
//     stealing on a real liveness signal (injected via _setLockProbes): a dead
//     holder is stolen promptly inside the polite loop; a LIVE holder is waited on
//     and, on genuine timeout, the waiter throws a clear timeout error rather than
//     corrupting the live holder's critical section.
//
// M2: the timeout-fallback re-acquire (acquireLock with { flag: 'wx' }) sat OUTSIDE
//     any try/catch — if another process re-created the lock between the unlink and
//     the wx write, a raw EEXIST escaped the helper and crashed the command. The
//     fix removes the unconditional force-steal so no raw EEXIST can escape.
// ─────────────────────────────────────────────────────────────────────────────

describe('withPlanningLock PID-liveness staleness + EEXIST safety (audit M1+M2)', () => {
  let tmpDir;
  let lockPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-liveness-planning-'));
    fs.mkdirSync(path.join(tmpDir, '.planning'), { recursive: true });
    lockPath = path.join(tmpDir, '.planning', '.lock');
  });

  afterEach(() => {
    planningWorkspaceDirect._resetLockProbes();
    if (typeof planningWorkspaceDirect._resetPlanningLockTestHooks === 'function') {
      planningWorkspaceDirect._resetPlanningLockTestHooks();
    }
    try { fs.unlinkSync(lockPath); } catch { /* ok */ }
    cleanup(tmpDir);
  });

  test('a dead holder recreated by a racer mid-steal is NOT double-stolen (identity re-confirm — PR #1532)', () => {
    const deadPid = 4040;
    const livePid = 5050;
    // Decision-time holder: a DEAD pid → eligible for steal inside the polite loop.
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: deadPid,
      cwd: tmpDir,
      acquired: new Date().toISOString(),
    }));

    planningWorkspaceDirect._setLockProbes({ isPidAlive: (pid) => pid === livePid });

    // Inject a concurrent waiter that, in the gap between our steal-DECISION and our
    // steal, already stole + recreated a FRESH lock owned by a LIVE pid. A correct
    // (identity-re-confirming) acquirer must notice the instance changed and must NOT
    // delete the racer's live replacement.
    let injected = false;
    planningWorkspaceDirect._setPlanningLockTestHooks({
      beforeSteal: () => {
        if (injected) return;
        injected = true;
        try { fs.unlinkSync(lockPath); } catch { /* ok */ }
        fs.writeFileSync(lockPath, JSON.stringify({
          pid: livePid,
          cwd: tmpDir,
          acquired: new Date().toISOString(),
        }));
      },
    });

    let ranCriticalSection = false;
    const clock = makeFakeClock(0);
    // The racer's replacement is held by a LIVE pid → the acquirer must wait on it and
    // budget out, NOT delete it and run the critical section (which a double-steal does).
    assert.throws(
      () => withPlanningLock(stubProjectContext(tmpDir), () => { ranCriticalSection = true; return 'x'; }, clock),
      (err) => err && err.lockTimeout === true,
      'acquirer must not double-steal the racer\'s live replacement — it must wait + time out'
    );
    assert.strictEqual(ranCriticalSection, false, 'critical section must NOT run — the live replacement was not stolen');
    assert.ok(fs.existsSync(lockPath), 'the racer\'s live replacement lock must survive');
    const body = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    assert.strictEqual(body.pid, livePid, 'the racer\'s freshly-recreated live lock body must be intact (never deleted by a stale-decision unlink)');
  });

  test('exports _setLockProbes / _resetLockProbes seams', () => {
    assert.ok(typeof planningWorkspaceDirect._setLockProbes === 'function', '_setLockProbes seam must be exported');
    assert.ok(typeof planningWorkspaceDirect._resetLockProbes === 'function', '_resetLockProbes seam must be exported');
  });

  test('live holder held past lockTimeout is NOT force-stolen — waiter throws a clear timeout error', () => {
    const livePid = 5151;
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: livePid,
      cwd: tmpDir,
      acquired: new Date().toISOString(),
    }));

    // Holder pid reads as ALIVE → must never be force-stolen.
    planningWorkspaceDirect._setLockProbes({ isPidAlive: (pid) => pid === livePid });

    let ranCriticalSection = false;
    // Fake clock whose sleep advances past lockTimeout (10 000 ms) so the polite
    // loop budgets out; the live holder must survive and the waiter must throw.
    const clock = makeFakeClock(0);
    assert.throws(
      () => withPlanningLock(stubProjectContext(tmpDir), () => { ranCriticalSection = true; return 'stolen'; }, clock),
      /lock/i,
      'a live holder must never be force-stolen on timeout — the waiter must throw a clear timeout error'
    );

    assert.strictEqual(ranCriticalSection, false, 'critical section must NOT run against a live holder (no force-steal)');
    assert.ok(fs.existsSync(lockPath), 'live holder lock must still exist (not unlinked)');
    const body = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    assert.strictEqual(body.pid, livePid, 'live holder lock body must be unchanged');
  });

  test('dead holder is stolen promptly inside the polite loop (no full timeout wait)', () => {
    const deadPid = 888;
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: deadPid,
      cwd: tmpDir,
      acquired: new Date().toISOString(),
    }));

    // Holder pid reads as DEAD → eligible for prompt steal inside the loop.
    planningWorkspaceDirect._setLockProbes({ isPidAlive: () => false });

    const clock = makeFakeClock(0);
    const result = withPlanningLock(stubProjectContext(tmpDir), () => 'acquired', clock);
    assert.strictEqual(result, 'acquired', 'dead holder lock must be stolen and the critical section must run');
    assert.ok(!fs.existsSync(lockPath), 'lock must be released after the critical section completes');
  });

  test('M2: no raw EEXIST escapes the helper on the timeout path against a live holder', () => {
    const livePid = 6262;
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: livePid,
      cwd: tmpDir,
      acquired: new Date().toISOString(),
    }));

    planningWorkspaceDirect._setLockProbes({ isPidAlive: (pid) => pid === livePid });

    const clock = makeFakeClock(0);
    let caught;
    try {
      withPlanningLock(stubProjectContext(tmpDir), () => 'x', clock);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'helper must surface a failure rather than silently force-stealing a live lock');
    assert.notStrictEqual(caught.code, 'EEXIST', 'a raw EEXIST must never escape the lock helper (M2)');
  });

  test('R4-FIX: false-alive pid-reuse holder aged past the deadman ceiling IS stolen (self-heal)', () => {
    const reusedPid = 7373;
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: reusedPid,
      cwd: tmpDir,
      acquired: new Date().toISOString(),
    }));

    // Probe says the recorded pid is ALIVE — simulating pid-reuse: the original holder
    // crashed but its pid was recycled by an unrelated live process. The .lock body has
    // no startTime, so liveness alone cannot distinguish this from a genuine live holder.
    planningWorkspaceDirect._setLockProbes({ isPidAlive: (pid) => pid === reusedPid });

    // Lock mtime ≈ now (real); seed the fake clock ABOVE the 60 000 ms deadman ceiling so
    // age = clock.now() - mtimeMs ≫ ceiling → the lock must be recovered despite "alive".
    // Without the ceiling, withPlanningLock would throw on every call with no self-heal.
    const clock = makeFakeClock(Date.now() + 120000);
    const result = withPlanningLock(stubProjectContext(tmpDir), () => 'self-healed', clock);
    assert.strictEqual(result, 'self-healed', 'a false-alive lock past the deadman ceiling must be stolen (no infinite block)');
    assert.ok(!fs.existsSync(lockPath), 'lock must be released after the critical section completes');
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3739-gap-checker-padded-prefix-context.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3739-gap-checker-padded-prefix-context (consolidation epic #1969 B3 #1972)", () => {
/**
 * Bug #3739: gap-analysis silently skips CONTEXT.md decisions when the file
 * uses the padded-prefix convention (e.g. 01-CONTEXT.md, 01.1-CONTEXT.md).
 *
 * Verifies:
 *   1. Padded-prefix CONTEXT.md (NN-CONTEXT.md) decisions ARE included in the
 *      gap report — was silently skipped before the fix.
 *   2. Decisions from padded-prefix CONTEXT.md ARE checked for coverage.
 *   3. Bare CONTEXT.md still works — no regression on the existing path.
 *   4. A padded-prefix decision that is NOT covered in the plan is surfaced
 *      as "Not covered" (not silently dropped from the report).
 *   5. planning-workspace.cjs findContextMdIn() helper returns the right
 *      filename for both bare and padded forms (unit test for the extractor).
 */

'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, homeSandboxEnv, seedConfigSection, createTempDir, createTempProject, cleanup, withIsolatedProcessState } = require('./helpers.cjs');

test('#5039: planning-workspace config seed ignores conflicting ambient defaults', (t) => {
  const ambientHome = createTempDir('gsd-5039-planning-ambient-');
  const controlDir = createTempProject('gsd-5039-planning-control-');
  const seededDir = createTempProject('gsd-5039-planning-seeded-');
  t.after(() => { cleanup(ambientHome); cleanup(controlDir); cleanup(seededDir); });
  fs.mkdirSync(path.join(ambientHome, '.gsd'));
  fs.writeFileSync(path.join(ambientHome, '.gsd', 'defaults.json'),
    JSON.stringify({ workflow: { post_planning_gaps: false } }));

  const [control, seeded] = withIsolatedProcessState(() => {
    Object.assign(process.env, homeSandboxEnv(ambientHome));
    return [runGsdTools('config-ensure-section', controlDir), seedConfigSection(seededDir)];
  });

  assert.ok(control.success, `Control seed failed: ${control.error}`);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(controlDir, '.planning', 'config.json'), 'utf-8'))
    .workflow.post_planning_gaps, false, 'the unsandboxed control must read the ambient default');
  assert.ok(seeded.success, `Sandboxed seed failed: ${seeded.error}`);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(seededDir, '.planning', 'config.json'), 'utf-8'))
    .workflow.post_planning_gaps, true, 'the sandboxed seed must retain the built-in default');
});

describe('bug #3739 — gap-analysis padded-prefix CONTEXT.md', () => {
  let tmpDir;
  let phaseDir;

  function writeContextAs(filename, decisions) {
    const dLines = decisions.map(d => `- **${d.id}:** ${d.text}`).join('\n');
    fs.writeFileSync(
      path.join(phaseDir, filename),
      `# Phase Context\n\n<decisions>\n## Implementation Decisions\n\n${dLines}\n</decisions>\n`
    );
  }

  function writePlan(name, body) {
    fs.writeFileSync(path.join(phaseDir, `${name}-PLAN.md`), body);
  }

  function ensureConfig() {
    const r = seedConfigSection(tmpDir);
    assert.ok(r.success, `config-ensure-section failed: ${r.error}`);
  }

  beforeEach(() => {
    tmpDir = createTempProject();
    phaseDir = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(phaseDir, { recursive: true });
    ensureConfig();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // ── Test 1: padded-prefix decisions appear in the gap report ─────────────

  test('decisions from padded-prefix CONTEXT.md (01-CONTEXT.md) appear in gap report', () => {
    writeContextAs('01-CONTEXT.md', [
      { id: 'D-01', text: 'Use library X' },
      { id: 'D-02', text: 'Fail loud on unknown input' },
    ]);
    writePlan('01', '# Plan\n\nImplements D-01 and D-02.\n');

    const r = runGsdTools(['gap-analysis', '--phase-dir', phaseDir], tmpDir);
    assert.ok(r.success, `gap-analysis failed: ${r.error}`);
    const out = JSON.parse(r.output);

    const d01 = out.rows.find(x => x.item === 'D-01');
    const d02 = out.rows.find(x => x.item === 'D-02');

    assert.ok(d01, 'D-01 row must appear in gap report when CONTEXT.md uses padded-prefix 01-CONTEXT.md');
    assert.ok(d02, 'D-02 row must appear in gap report when CONTEXT.md uses padded-prefix 01-CONTEXT.md');
    assert.strictEqual(d01.source, 'CONTEXT.md', 'source label must be CONTEXT.md');
    assert.strictEqual(d01.status, 'Covered', 'D-01 is mentioned in plan — must be Covered');
    assert.strictEqual(d02.status, 'Covered', 'D-02 is mentioned in plan — must be Covered');
  });

  // ── Test 2: uncovered padded-prefix decision surfaces as Not covered ──────

  test('uncovered decision from padded-prefix CONTEXT.md surfaces as Not covered', () => {
    writeContextAs('01-CONTEXT.md', [
      { id: 'D-01', text: 'Use library X' },
    ]);
    writePlan('01', '# Plan\n\nUnrelated work, no mention of any D-NN.\n');

    const r = runGsdTools(['gap-analysis', '--phase-dir', phaseDir], tmpDir);
    assert.ok(r.success, `gap-analysis failed: ${r.error}`);
    const out = JSON.parse(r.output);

    const d01 = out.rows.find(x => x.item === 'D-01');
    assert.ok(d01, 'D-01 row must appear even when not covered');
    assert.strictEqual(d01.status, 'Not covered',
      'D-01 must be Not covered (not silently absent) when plan omits it');
  });

  // ── Test 3 (counter-test): bare CONTEXT.md still works — no regression ───

  test('bare CONTEXT.md still works (regression guard)', () => {
    writeContextAs('CONTEXT.md', [
      { id: 'D-05', text: 'Bare form decision' },
    ]);
    writePlan('01', '# Plan\n\nImplements D-05.\n');

    const r = runGsdTools(['gap-analysis', '--phase-dir', phaseDir], tmpDir);
    assert.ok(r.success, `gap-analysis failed: ${r.error}`);
    const out = JSON.parse(r.output);

    const d05 = out.rows.find(x => x.item === 'D-05');
    assert.ok(d05, 'D-05 must appear when CONTEXT.md uses bare filename');
    assert.strictEqual(d05.status, 'Covered', 'D-05 must be Covered');
  });

  // ── Test 4: deeper padded prefix (01.1-CONTEXT.md) ───────────────────────

  test('multi-segment padded prefix (01.1-CONTEXT.md) decisions appear in gap report', () => {
    writeContextAs('01.1-CONTEXT.md', [
      { id: 'D-03', text: 'Use postgres' },
    ]);
    writePlan('01', '# Plan\n\nImplements D-03.\n');

    const r = runGsdTools(['gap-analysis', '--phase-dir', phaseDir], tmpDir);
    assert.ok(r.success, `gap-analysis failed: ${r.error}`);
    const out = JSON.parse(r.output);

    const d03 = out.rows.find(x => x.item === 'D-03');
    assert.ok(d03, 'D-03 must appear from 01.1-CONTEXT.md');
    assert.strictEqual(d03.status, 'Covered');
  });

  // ── Test 5: findContextMdIn helper unit test ─────────────────────────────
  //
  // #4014 (epic #3473 B4-unreadable) matrix rows 1-3: the directory-string
  // form now returns `{ file, files, scope }` instead of a bare string/null
  // — `.file` carries what these tests used to assert directly on the
  // return value.

  test('findContextMdIn helper returns padded filename when present (matrix row 2)', () => {
    const { findContextMdIn } = require('../gsd-core/bin/lib/planning-workspace.cjs');
    // Write 01-CONTEXT.md into the phase dir (already created in beforeEach)
    fs.writeFileSync(path.join(phaseDir, '01-CONTEXT.md'), '# context\n');

    const result = findContextMdIn(phaseDir);
    assert.strictEqual(result.file, '01-CONTEXT.md',
      'findContextMdIn must return the padded-prefix filename');
    assert.ok(result.files.includes('01-CONTEXT.md'), 'files must include the raw listing');
    assert.strictEqual(result.scope, 'complete');
  });

  test('findContextMdIn helper returns bare filename when only bare form exists (matrix row 1)', () => {
    const { findContextMdIn } = require('../gsd-core/bin/lib/planning-workspace.cjs');
    fs.writeFileSync(path.join(phaseDir, 'CONTEXT.md'), '# context\n');

    const result = findContextMdIn(phaseDir);
    assert.strictEqual(result.file, 'CONTEXT.md',
      'findContextMdIn must return CONTEXT.md for bare form');
    assert.strictEqual(result.scope, 'complete');
  });

  test('findContextMdIn helper returns null file when no CONTEXT.md exists (matrix row 3)', () => {
    const { findContextMdIn } = require('../gsd-core/bin/lib/planning-workspace.cjs');
    // phaseDir exists but is empty (no CONTEXT.md)
    const result = findContextMdIn(phaseDir);
    assert.strictEqual(result.file, null,
      'findContextMdIn must return a null file when no CONTEXT.md exists');
    assert.strictEqual(result.scope, 'complete',
      'a successfully-read, genuinely context-less directory is scope complete, not unreadable');
  });

  // ── Test 5b: findContextMdIn accepts pre-read files array (avoids double readdirSync) ──

  test('findContextMdIn accepts an already-read files array (avoids double readdirSync)', () => {
    const { findContextMdIn } = require('../gsd-core/bin/lib/planning-workspace.cjs');
    // Passing an array directly should behave identically to passing a directory path.
    assert.strictEqual(findContextMdIn(['CONTEXT.md', 'other.md']), 'CONTEXT.md',
      'bare form found in array');
    assert.strictEqual(findContextMdIn(['01-CONTEXT.md', 'other.md']), '01-CONTEXT.md',
      'padded form found in array');
    assert.strictEqual(findContextMdIn(['unrelated.md']), null,
      'returns null when no CONTEXT.md in array');
    // Bare wins over padded when both are present
    assert.strictEqual(findContextMdIn(['01-CONTEXT.md', 'CONTEXT.md']), 'CONTEXT.md',
      'bare form preferred over padded form when both in array');
  });

  // ── Test 6: dual-file precedence — bare CONTEXT.md wins over padded form ──

  test('findContextMdIn prefers bare CONTEXT.md over padded form (helper level)', () => {
    const { findContextMdIn } = require('../gsd-core/bin/lib/planning-workspace.cjs');
    // Write BOTH forms into the phase directory
    fs.writeFileSync(path.join(phaseDir, 'CONTEXT.md'), '# bare context\n');
    fs.writeFileSync(path.join(phaseDir, '01-CONTEXT.md'), '# padded context\n');

    const result = findContextMdIn(phaseDir);
    assert.strictEqual(result.file, 'CONTEXT.md',
      'findContextMdIn must return bare CONTEXT.md when both forms exist — matches pre-refactor gap-checker behavior');
  });

  test('gap-analysis uses bare CONTEXT.md decisions when both forms exist (integration level)', () => {
    // Bare form has D-BARE; padded form has D-PADDED.
    // If the integration path resolves bare correctly, only D-BARE appears in the report.
    const bareContent =
      '# Phase Context\n\n<decisions>\n## Implementation Decisions\n\n- **D-BARE:** From bare form\n</decisions>\n';
    const paddedContent =
      '# Phase Context\n\n<decisions>\n## Implementation Decisions\n\n- **D-PADDED:** From padded form\n</decisions>\n';
    fs.writeFileSync(path.join(phaseDir, 'CONTEXT.md'), bareContent);
    fs.writeFileSync(path.join(phaseDir, '01-CONTEXT.md'), paddedContent);

    writePlan('01', '# Plan\n\nImplements D-BARE.\n');

    const r = runGsdTools(['gap-analysis', '--phase-dir', phaseDir], tmpDir);
    assert.ok(r.success, `gap-analysis failed: ${r.error}`);
    const out = JSON.parse(r.output);

    const dBare = out.rows.find(x => x.item === 'D-BARE');
    const dPadded = out.rows.find(x => x.item === 'D-PADDED');

    assert.ok(dBare, 'D-BARE (from bare CONTEXT.md) must appear in gap report');
    assert.ok(!dPadded, 'D-PADDED (from 01-CONTEXT.md) must NOT appear — bare form takes precedence');
    assert.strictEqual(dBare.status, 'Covered', 'D-BARE must be Covered');
  });
});
  });
}

// ─── bug #1883 / #4014: findContextMdIn distinguishes unreadable from absent ──
// A catch-all `catch { return null }` originally conflated a genuine ENOENT
// ("nothing there") with an EACCES/EIO failure ("can't read this"), so an
// unreadable phase dir was silently reported as "no CONTEXT.md" — discuss/
// plan gates then wrongly believed context had never been gathered. #1883's
// fix re-threw every non-ENOENT error to surface the distinction to a caller
// via try/catch.
//
// #4014 (epic #3473 B4-unreadable) changes the SHAPE of that fix: throwing
// pushed every one of findContextMdIn's callers into hand-rolling their own
// try/catch (five call sites, independently — the exact duplication this
// epic's B4 item closes). The directory-string form now never throws —
// ENOENT and a successful read both resolve to `scope: SCOPE.COMPLETE`
// (ENOENT is a genuine "nothing there yet" answer, not a failure — ADR-3180's
// existing COMPLETE-with-zero-items contract), and every other read error
// resolves to `scope: SCOPE.UNREADABLE` instead of propagating an exception.
// Matrix rows 4 and 5 below are the identity pair this item exists to keep
// distinguishable: both share `file: null`, but only row 5's `scope` differs.
describe('bug #1883 / #4014 — findContextMdIn distinguishes unreadable from absent', () => {
  const { findContextMdIn } = require('../gsd-core/bin/lib/planning-workspace.cjs');

  // Helper: build a Node-style error with a `code`, matching what fs.readdirSync throws.
  function fsError(code) {
    const err = new Error(`${code}: operation failed, scandir '/denied'`);
    err.code = code;
    err.syscall = 'scandir';
    err.path = '/denied';
    return err;
  }

  // Matrix row 5 — negative, the defect this issue fixes: a directory that
  // exists but cannot be read must be reported as scope 'unreadable', not
  // silently collapsed to the same shape row 4 (genuine absence) produces.
  test('findContextMdIn reports scope unreadable on a permission (EACCES) error instead of throwing (matrix row 5)', (t) => {
    // No chmod 0o000 — root bypasses mode bits (silent zero coverage in root CI).
    // t.mock auto-restores after the test.
    t.mock.method(fs, 'readdirSync', () => { throw fsError('EACCES'); });
    const result = findContextMdIn('/denied/phase-dir');
    assert.deepStrictEqual(result, { file: null, files: [], scope: 'unreadable' },
      'an unreadable dir must report scope unreadable, not throw and not look like an absent dir');
  });

  test('findContextMdIn reports scope unreadable on any non-ENOENT error (EIO)', (t) => {
    t.mock.method(fs, 'readdirSync', () => { throw fsError('EIO'); });
    const result = findContextMdIn('/io-failure/phase-dir');
    assert.deepStrictEqual(result, { file: null, files: [], scope: 'unreadable' },
      'every non-ENOENT error must resolve to scope unreadable — the narrowed catch only keeps ENOENT as scope complete');
  });

  // Matrix row 4 — boundary, the "real empty" case: a directory that
  // genuinely does not exist must NOT become unreadable.
  test('findContextMdIn reports scope complete with a null file for an absent dir (ENOENT) (matrix row 4)', () => {
    // A path that genuinely does not exist yields ENOENT from the real OS call.
    const absent = path.join(os.tmpdir(), 'gsd-1883-does-not-exist-' + process.pid);
    assert.deepStrictEqual(findContextMdIn(absent), { file: null, files: [], scope: 'complete' },
      'an absent dir (ENOENT) must report scope complete with a null file — Hyrum: the pre-#4014 null-on-ENOENT contract is unchanged in substance, just re-shaped');
  });

  test('findContextMdIn finds bare CONTEXT.md (matrix row 1)', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-1883-bare-'));
    t.after(() => { cleanup(tmp); });
    fs.writeFileSync(path.join(tmp, 'CONTEXT.md'), '# bare\n');
    const result = findContextMdIn(tmp);
    assert.strictEqual(result.file, 'CONTEXT.md');
    assert.strictEqual(result.scope, 'complete');
  });

  test('findContextMdIn finds padded NN-CONTEXT.md (matrix row 2)', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-1883-padded-'));
    t.after(() => { cleanup(tmp); });
    fs.writeFileSync(path.join(tmp, '01-CONTEXT.md'), '# padded\n');
    const result = findContextMdIn(tmp);
    assert.strictEqual(result.file, '01-CONTEXT.md');
    assert.strictEqual(result.scope, 'complete');
  });

  // Matrix row 6 — the array-input form must not regress: unchanged
  // string|null return, no object wrapping, and it must never touch fs (the
  // whole point of accepting a pre-read listing).
  test('findContextMdIn matches against a pre-read files array without touching fs (matrix row 6)', (t) => {
    // The array path never calls readdirSync — exercised by getPhaseFileStats,
    // countPhasePlansAndSummaries, runGapAnalysis. Must keep working untouched.
    t.mock.method(fs, 'readdirSync', () => { throw new Error('array path must not call fs'); });
    assert.strictEqual(findContextMdIn(['CONTEXT.md', 'PLAN.md']), 'CONTEXT.md',
      'array path matches bare form');
    assert.strictEqual(findContextMdIn(['02-CONTEXT.md']), '02-CONTEXT.md',
      'array path matches padded form');
    assert.strictEqual(findContextMdIn(['PLAN.md']), null,
      'array path returns null when no match — no object wrapping for the array form');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #2142: quick task workspace path (planningPaths().quick)
// ─────────────────────────────────────────────────────────────────────────────

describe('#2142: quick task workspace path (planningPaths().quick)', () => {
  const cwd = '/fake/repo';
  let savedProject;
  let savedWorkstream;

  beforeEach(() => {
    savedProject = process.env.GSD_PROJECT;
    savedWorkstream = process.env.GSD_WORKSTREAM;
    delete process.env.GSD_PROJECT;
    delete process.env.GSD_WORKSTREAM;
  });

  afterEach(() => {
    if (savedProject !== undefined) process.env.GSD_PROJECT = savedProject;
    else delete process.env.GSD_PROJECT;
    if (savedWorkstream !== undefined) process.env.GSD_WORKSTREAM = savedWorkstream;
    else delete process.env.GSD_WORKSTREAM;
  });

  test('exposesQuickDirectoryPath: planningPaths(cwd).quick ends with .planning/quick', () => {
    const paths = planningPaths(stubProjectContext(cwd), null);
    assert.strictEqual(toPosixPath(paths.quick), toPosixPath(path.join(cwd, '.planning', 'quick')));
    assert.ok(toPosixPath(paths.quick).endsWith('.planning/quick'));
  });

  test('resolvesQuickPathUnderWorkstream: quick resolves under the workstream base like phases', () => {
    const paths = planningPaths(stubProjectContext(cwd), 'feature-x');
    assert.strictEqual(
      toPosixPath(paths.quick),
      toPosixPath(path.join(cwd, '.planning', 'workstreams', 'feature-x', 'quick')),
    );
    // Same parent directory as `phases` — quick is workstream-aware exactly like phases.
    assert.strictEqual(path.dirname(paths.quick), path.dirname(paths.phases));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #4975 review: readScopedConfigValue is the ONE scope-aware ladder that
// worktreesOptedOut (#3972) and the audit gate (resolveDispatchLogger) read.
// Both promise "the value config-get reports", so every ladder shape below is
// resolved twice — in-process through the shared reader, and through the real
// `config-get` CLI — and the two answers must agree, for both keys it serves.
// The one documented exception, a scoped config.json that does not parse, is
// pinned separately: config-get fails there, the reader moves down the ladder.
// ─────────────────────────────────────────────────────────────────────────────

describe('#4975: readScopedConfigValue agrees with config-get on every ladder shape', () => {
  const { readScopedConfigValue } = planningWorkspaceDirect;
  const { runGsdTools } = require('./helpers.cjs');
  const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');

  const KEY_PATHS = [['audit', 'enabled'], ['workflow', 'use_worktrees']];
  const SCOPE_ENV_KEYS = ['GSD_PROJECT', 'GSD_WORKSTREAM'];
  const WORKSTREAM = ['workstreams', 'alpha'];
  const PROJECT = ['second-product'];

  /** `{ a: { b: value } }` for keyPath `['a', 'b']`. */
  function nest(keyPath, value) {
    return keyPath.reduceRight((inner, key) => ({ [key]: inner }), value);
  }

  // `root` / `scoped` are config bodies built from the key path (or `undefined`
  // for no file); `scopedDir` is where the scoped config lives under .planning/.
  const CASES = [
    { name: 'root only: boolean true', root: (k) => nest(k, true) },
    { name: 'root only: string "true" is reported as the string', root: (k) => nest(k, 'true') },
    { name: 'root only: key absent', root: () => ({ model_profile: 'balanced' }) },
    { name: 'root only: section is a scalar', root: (k) => ({ [k[0]]: false }) },
    {
      name: 'workstream: own key wins over the root',
      env: { GSD_WORKSTREAM: 'alpha' },
      scopedDir: WORKSTREAM,
      root: (k) => nest(k, true),
      scoped: (k) => nest(k, false),
    },
    {
      name: 'workstream: key absent in the workstream config inherits the root',
      env: { GSD_WORKSTREAM: 'alpha' },
      scopedDir: WORKSTREAM,
      root: (k) => nest(k, true),
      scoped: () => ({ model_profile: 'balanced' }),
    },
    {
      name: 'workstream: own key with no root config',
      env: { GSD_WORKSTREAM: 'alpha' },
      scopedDir: WORKSTREAM,
      scoped: (k) => nest(k, 0),
    },
    {
      name: 'project without workstream: the root is NOT inherited (#3963)',
      env: { GSD_PROJECT: 'second-product' },
      scopedDir: PROJECT,
      root: (k) => nest(k, true),
      scoped: () => ({ model_profile: 'balanced' }),
    },
    {
      name: 'project without workstream: own key',
      env: { GSD_PROJECT: 'second-product' },
      scopedDir: PROJECT,
      root: (k) => nest(k, false),
      scoped: (k) => nest(k, null),
    },
  ];

  let tmpDir;
  let savedEnv;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-4975-ladder-'));
    savedEnv = Object.fromEntries(SCOPE_ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of SCOPE_ENV_KEYS) delete process.env[k];
  });

  afterEach(() => {
    for (const k of SCOPE_ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
    cleanup(tmpDir);
  });

  function writeConfig(segments, body) {
    if (body === undefined) return;
    const dir = path.join(tmpDir, '.planning', ...segments);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(body));
  }

  function writeUnparseableConfig(segments) {
    const dir = path.join(tmpDir, '.planning', ...segments);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), '{"audit":');
  }

  function assertConfigGetParseFailure(keyPath, env) {
    const r = runGsdTools(['config-get', keyPath.join('.')], tmpDir, { ...env, GSD_JSON_ERRORS: '1' });
    assert.equal(r.success, false, `config-get ${keyPath.join('.')} must fail on an unparseable scoped config`);
    assert.equal(JSON.parse(r.error).reason, ERROR_REASON.CONFIG_PARSE_FAILED);
  }

  /** What `config-get` reports for keyPath, in the reader's `{ present, value }` shape. */
  function configGet(keyPath, env) {
    const r = runGsdTools(['config-get', keyPath.join('.')], tmpDir, { ...env, GSD_JSON_ERRORS: '1' });
    if (r.success) return { present: true, value: JSON.parse(r.output) };
    assert.equal(JSON.parse(r.error).reason, ERROR_REASON.CONFIG_KEY_NOT_FOUND,
      `config-get ${keyPath.join('.')} failed for a reason other than an absent key: ${r.error}`);
    return { present: false, value: undefined };
  }

  for (const c of CASES) {
    for (const keyPath of KEY_PATHS) {
      test(`${c.name} (${keyPath.join('.')})`, () => {
        writeConfig([], c.root?.(keyPath));
        if (c.scopedDir) writeConfig(c.scopedDir, c.scoped?.(keyPath));
        const env = c.env ?? {};

        const expected = configGet(keyPath, env);
        Object.assign(process.env, env);
        assert.deepStrictEqual(readScopedConfigValue(stubProjectContext(tmpDir), keyPath), expected);
      });
    }
  }

  for (const keyPath of KEY_PATHS) {
    test(`unparseable root config, no workstream: config-get fails, the reader reports not present (${keyPath.join('.')})`, () => {
      writeUnparseableConfig([]);
      assertConfigGetParseFailure(keyPath, {});
      assert.deepStrictEqual(readScopedConfigValue(stubProjectContext(tmpDir), keyPath), { present: false, value: undefined });
    });

    test(`unparseable workstream config: config-get fails, the reader inherits the root value (${keyPath.join('.')})`, () => {
      writeConfig([], nest(keyPath, true));
      writeUnparseableConfig(WORKSTREAM);
      const env = { GSD_WORKSTREAM: 'alpha' };
      assertConfigGetParseFailure(keyPath, env);
      Object.assign(process.env, env);
      assert.deepStrictEqual(readScopedConfigValue(stubProjectContext(tmpDir), keyPath), { present: true, value: true });
    });
  }

  test('never throws: a traversal-shaped GSD_WORKSTREAM resolves to not present', () => {
    writeConfig([], nest(['audit', 'enabled'], true));
    process.env.GSD_WORKSTREAM = '../escape';
    assert.deepStrictEqual(readScopedConfigValue(stubProjectContext(tmpDir), ['audit', 'enabled']), { present: false, value: undefined });
  });

  test('worktreesOptedOut and the audit gate read through it: an inherited root value reaches both', (t) => {
    const { worktreesOptedOut } = planningWorkspaceDirect;
    const { resolveDispatchLogger } = require('../gsd-core/bin/lib/observability/logger.cjs');
    const savedAudit = process.env.GSD_AUDIT;
    t.after(() => {
      if (savedAudit === undefined) delete process.env.GSD_AUDIT; else process.env.GSD_AUDIT = savedAudit;
    });
    delete process.env.GSD_AUDIT;

    writeConfig([], { audit: { enabled: true }, workflow: { use_worktrees: false } });
    writeConfig(WORKSTREAM, { model_profile: 'balanced' });
    process.env.GSD_WORKSTREAM = 'alpha';
    assert.equal(worktreesOptedOut(stubProjectContext(tmpDir)), true, 'the workstream inherits the root opt-out');
    assert.notEqual(resolveDispatchLogger(tmpDir), undefined, 'the workstream inherits the root audit opt-in');
  });
});

// #5629: "the phase SPEC" is one predicate (a plain `NN-SPEC.md`), shared by the init payloads, the discuss and
// plan-phase workflows (through those payloads) and the context-drift gate.
describe('planning-workspace: the phase SPEC predicate (#5629)', () => {
  const { isPhaseSpecFile, findPhaseSpecIn } = planningWorkspaceDirect;

  test('isPhaseSpecFile accepts only a plain phase SPEC (#5629)', () => {
    assert.equal(isPhaseSpecFile('03-SPEC.md'), true);
    assert.equal(isPhaseSpecFile('03-1-SPEC.md'), true);
    for (const name of ['03-AI-SPEC.md', '03-UI-SPEC.md', '03-SPEC.md.bak', '03-SPEC.txt', 'SPEC.md', '03-CONTEXT.md', '']) {
      assert.equal(isPhaseSpecFile(name), false, name || '(empty)');
    }
  });

  test('findPhaseSpecIn is order-independent and null without a plain SPEC (#5629)', () => {
    const files = ['03-UI-SPEC.md', '03-CONTEXT.md', '03-b-SPEC.md', '03-AI-SPEC.md', '03-a-SPEC.md'];
    assert.equal(findPhaseSpecIn(files), '03-a-SPEC.md');
    assert.equal(findPhaseSpecIn(files.slice().reverse()), '03-a-SPEC.md');
    assert.deepEqual(files, ['03-UI-SPEC.md', '03-CONTEXT.md', '03-b-SPEC.md', '03-AI-SPEC.md', '03-a-SPEC.md'], 'the input is not reordered');
    assert.equal(findPhaseSpecIn(['03-UI-SPEC.md', '03-AI-SPEC.md']), null);
    assert.equal(findPhaseSpecIn([]), null);
  });
});

// #5505: commitDocsOptedOut is the ONE flat-then-nested `commit_docs` lookup for a named scope. It must read a value
// as off exactly when the commit policy's own resolver (resolveCommitDocsTiers) does, for every value shape and scope.
describe('#5505: commitDocsOptedOut agrees with the commit policy resolver', () => {
  const { commitDocsOptedOut } = planningWorkspaceDirect;
  const VALUES = [false, 0, null, '', true, 1, 'no', 'false'];
  const SCOPES = [
    { ws: null, project: null, dir: [] },
    { ws: 'alpha', project: null, dir: ['workstreams', 'alpha'] },
    { ws: null, project: 'second-product', dir: ['second-product'] },
    { ws: 'alpha', project: 'second-product', dir: ['second-product', 'workstreams', 'alpha'] },
  ];
  for (const scope of SCOPES) {
    for (const nested of [false, true]) {
      test(`${nested ? 'planning.commit_docs' : 'commit_docs'} in ${scope.dir.join('/') || 'the root'}`, (t) => {
        const tmp = createTempDir('gsd-5505-optout-');
        t.after(() => cleanup(tmp));
        const dir = path.join(tmp, '.planning', ...scope.dir);
        fs.mkdirSync(dir, { recursive: true });
        for (const value of VALUES) {
          fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(nested ? { planning: { commit_docs: value } } : { commit_docs: value }));
          assert.equal(
            commitDocsOptedOut(stubProjectContext(tmp), scope.ws, scope.project),
            !resolveCommitDocsTiers(undefined, value, () => false).resolved,
            `commit_docs ${JSON.stringify(value)}`,
          );
        }
        fs.writeFileSync(path.join(dir, 'config.json'), '{}');
        assert.equal(commitDocsOptedOut(stubProjectContext(tmp), scope.ws, scope.project), false, 'an absent key never opts out');
      });
    }
  }

  // Hostile and layered shapes (CONTRIBUTING.md:830): the answer must equal `!loadConfig(...).commit_docs` for the
  // same scope, whatever the files hold. Each file is a raw string so an unparseable body is a fixture too.
  const OFF = '{"commit_docs":false}';
  const ON = '{"commit_docs":true}';
  const LAYERS = {
    'scoped planning null': { root: ON, scoped: '{"planning":null}' },
    'scoped planning string': { root: '{"planning":{"commit_docs":false}}', scoped: '{"planning":"x"}' },
    'scoped planning array': { root: '{"planning":{"commit_docs":false}}', scoped: '{"planning":[]}' },
    'scoped planning null over root flat off': { root: OFF, scoped: '{"planning":null}' },
    'unparseable scoped file': { root: OFF, scoped: '{not json' },
    'unparseable root file': { root: '{not json', scoped: OFF },
    'nested scoped over flat root': { root: ON, scoped: '{"planning":{"commit_docs":false}}' },
    'flat scoped over nested root': { root: '{"planning":{"commit_docs":false}}', scoped: ON },
    'scoped empty falls to the root value': { root: OFF, scoped: '{}' },
    'scoped file absent': { root: OFF, scoped: null },
    'both absent': { root: null, scoped: null },
    'scoped file absent, project config off over root on': { root: ON, scoped: null, project: OFF },
    'scoped file absent, project config on over root off': { root: OFF, scoped: null, project: ON },
  };
  for (const [name, layer] of Object.entries(LAYERS)) {
    for (const scope of SCOPES) {
      test(`${name} in ${scope.dir.join('/') || 'the root'} agrees with loadConfig`, (t) => {
        const tmp = createTempDir('gsd-5505-ladder-');
        t.after(() => cleanup(tmp));
        const put = (dir, body) => {
          if (body === null) return;
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'config.json'), body);
        };
        put(path.join(tmp, '.planning'), layer.root);
        if (scope.project) put(path.join(tmp, '.planning', scope.project), layer.project ?? null);
        put(path.join(tmp, '.planning', ...scope.dir), layer.scoped);
        fs.mkdirSync(path.join(tmp, '.planning', ...scope.dir), { recursive: true });
        setEnvForTest(t, { GSD_WORKSTREAM: scope.ws ?? undefined, GSD_PROJECT: scope.project ?? undefined });
        assert.equal(
          commitDocsOptedOut(stubProjectContext(tmp), scope.ws, scope.project),
          !loadConfig(stubProjectContext(tmp), { persist: false, quiet: true }).commit_docs,
        );
      });
    }
  }

  test('a traversal-shaped workstream name opts out of nothing', (t) => {
    const tmp = createTempDir('gsd-5505-traversal-');
    t.after(() => cleanup(tmp));
    fs.mkdirSync(path.join(tmp, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), OFF);
    assert.equal(commitDocsOptedOut(stubProjectContext(tmp), '../x', null), false);
  });
});

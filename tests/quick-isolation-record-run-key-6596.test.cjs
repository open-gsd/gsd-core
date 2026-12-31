'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

/**
 * #6596: /gsd:quick recorded its final isolation decision into the unkeyed slot (phase null) and
 * dispatched its executor with no `[gsd:dispatch ...]` marker, so once an executor outlived the
 * 10-minute trust window the next flag-less executor of the same run was denied. quick.md now keys
 * the record and the prompt marker on one run key, `quick-<quick_id>`; the existing aged-degrade
 * predicate (#5479) then keeps a recorded `none` governing that run only.
 * The record is written through the real gsd-tools writer with the argv of quick.md's own force
 * call, and the prompt marker is lifted from quick.md's executor template. Both guards are
 * evaluated at injected clock ages; nothing sleeps.
 */

process.env.GSD_TEST_MODE = '1';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const { runGsdTools, homeSandboxEnv, cleanup, readFileNormalized } = require('./helpers.cjs');
const { markdownCommands } = require('./helpers/gsd-run-calls.cjs');
const { createFixture } = require('./fixtures/index.cjs');
const { runGit } = require('./helpers/process-seam.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const {
  SENTINEL_STALE_MS, AGED_NONE_MAX_MS, SENTINEL_RELATIVE_PATH, KEYED_SENTINEL_DIR, isSafeSentinelKey,
} = require('../hooks/lib/isolation-sentinel.js');
const { parseDispatchIdentity, renderDispatchIdentityMarker } = require('../hooks/lib/dispatch-identity.js');
const guard = require('../hooks/gsd-agent-isolation-guard.js');
const cursor = require('../hooks/gsd-cursor-subagent-start.js');

const REPO = path.join(__dirname, '..');
const QUICK_MD = 'gsd-core/workflows/quick.md';
const WRITTEN_AT = 1_000_000;
const MIN = 60 * 1000;
const QUICK_ID = '260101-ab1';
const OTHER_ID = '260101-zz9';
const keyFor = (id) => `quick-${id}`;
const clockAt = (ageMs) => ({ now: () => WRITTEN_AT + ageMs });

const quickLines = splitLines(readFileNormalized(path.join(REPO, QUICK_MD)));

// #7888: the `gsd_run check dispatch-gate` call writes the record, so its argv is the one lifted. The `--host-only`
// call of Step 2 writes none.
const gateCalls = markdownCommands(quickLines.join('\n'))
  .filter(({ words }) => words[1] === 'check' && words[2] === 'dispatch-gate' && !words.includes('--host-only'));

// The executor prompt template: `prompt="` opens it, and `Execute quick task {quick_id}.` is its
// header line; whatever sits between them is the dispatch marker the guards read.
const QUICK_ID_SLOT = /\$?\{quick_id\}/g;
const headerIdx = quickLines.findIndex((l) => /^Execute quick task \$?\{quick_id\}\.$/.test(l.trim()));

/** The argv quick.md's gate call passes to `gsd_run`, for the given quick id. */
function liftForceArgv(quickId) {
  assert.equal(gateCalls.length, 1, 'quick.md carries exactly one dispatch-gate call');
  return gateCalls[0].words.slice(1).map((word) => word.replace(QUICK_ID_SLOT, quickId));
}

/** The marker line quick.md puts at the top of the executor prompt, for the given quick id. */
function liftMarker(quickId) {
  assert.notEqual(headerIdx, -1, 'quick.md carries the executor prompt header line');
  return quickLines[headerIdx - 1].replace(QUICK_ID_SLOT, quickId);
}

const executorPrompt = (marker) => `${marker ? `${marker}\n` : ''}Execute quick task ${QUICK_ID}.\n`;

/** Drop a `--flag value` pair from an argv. */
function withoutFlag(argv, flag) {
  const i = argv.indexOf(flag);
  assert.notEqual(i, -1, `argv carries ${flag}`);
  return [...argv.slice(0, i), ...argv.slice(i + 2)];
}

/** Put HEAD one commit ahead of `origin/HEAD`, so a worktree would fork off another commit. */
function divergeFromForkBase(project) {
  for (const args of [
    ['update-ref', 'refs/remotes/origin/main', 'HEAD'],
    ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'],
    ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false',
      'commit', '-q', '--allow-empty', '-m', 'ahead of the fork base'],
  ]) {
    const result = runGit(args, { cwd: project });
    assert.equal(result.exitCode, 0, result.stderr);
  }
}

/**
 * A claude-runtime project that uses worktrees, with HEAD ahead of the fork base: the gate records `none` at
 * WRITTEN_AT. The config still resolves `harness-worktree`, so a dispatch that the record does not govern is
 * refused. With `workflow.use_worktrees: false` the hooks allow every dispatch from the config alone.
 */
function withRecord({ args }, fn) {
  const project = createFixture({ prefix: 'gsd-6596-', planning: true, git: true, projectDoc: false });
  try {
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ runtime: 'claude' }));
    // quick.md stops without a ROADMAP.md, so init.quick then stores no task folder for the run.
    fs.writeFileSync(path.join(project, '.planning', 'ROADMAP.md'), '# Roadmap\n');
    divergeFromForkBase(project);
    const env = { ...homeSandboxEnv(project), GSD_TEST_MODE: '1', GSD_NOW_MS: String(WRITTEN_AT) };
    // #7888: the gate call names the run of the command and files of its task folder, so the run is
    // started and its task made as quick.md does before the gate (`run start`, then `init.quick`).
    const started = runGsdTools(['run', 'start', 'quick', '--', 'Fix it'], project, env);
    assert.ok(started.success, started.error);
    const { run } = JSON.parse(started.output);
    const init = runGsdTools(['query', 'init.quick', '--run', run], project, env);
    assert.ok(init.success, init.error);
    const r = runGsdTools(args.map((word) => (word === '{run}' ? run : word)), project, env);
    assert.ok(r.success, r.error);
    const verdict = JSON.parse(r.output);
    assert.deepEqual([verdict.isolation, verdict.reason], ['none', 'head-diverged-from-fork'], r.output);
    return fn(project);
  } finally {
    cleanup(project);
  }
}

/** The verdicts of the PreToolUse guard and the Cursor hook for one executor dispatch at one record age. */
function verdicts(project, prompt, ageMs) {
  const clock = clockAt(ageMs);
  const payload = { tool_name: 'Agent', cwd: project, tool_input: { subagent_type: 'gsd-executor', prompt } };
  const decision = guard.evaluateDispatch(payload, { clock });
  const root = cursor.evaluateRootIsolation(project, 'gsd-executor', { clock, dispatchIds: parseDispatchIdentity(prompt) });
  return { guard: decision.action, cursor: root.action, reasonCode: decision.reasonCode };
}

const ALLOW = { guard: 'allow', cursor: 'allow' };
const BLOCK = { guard: 'block', cursor: 'deny' };
const verdictOf = (v) => ({ guard: v.guard, cursor: v.cursor });

describe('quick run key: the record and the executor marker carry one key (#6596 rows 1-4)', () => {
  const keyedArgs = liftForceArgv(QUICK_ID);
  const prompt = executorPrompt(liftMarker(QUICK_ID));

  test('the keyed record governs the same run inside the trust window (1 and 9 minutes)', () => {
    withRecord({ args: keyedArgs }, (project) => {
      assert.deepEqual(verdictOf(verdicts(project, prompt, 1 * MIN)), ALLOW);
      assert.deepEqual(verdictOf(verdicts(project, prompt, 9 * MIN)), ALLOW);
    });
  });

  test('it keeps governing at limit-1, limit and limit+1 of the trust window, and at 11 and 30 minutes', () => {
    withRecord({ args: keyedArgs }, (project) => {
      for (const age of [SENTINEL_STALE_MS - 1, SENTINEL_STALE_MS, SENTINEL_STALE_MS + 1, 11 * MIN, 30 * MIN]) {
        assert.deepEqual(verdictOf(verdicts(project, prompt, age)), ALLOW, `age ${age}`);
      }
    });
  });

  test('the same run without the key is refused once the window passes (the #6596 defect)', () => {
    withRecord({ args: withoutFlag(keyedArgs, '--phase') }, (project) => {
      assert.deepEqual(verdictOf(verdicts(project, executorPrompt(null), 9 * MIN)), ALLOW, 'inside the window an unkeyed record still applies');
      assert.deepEqual(verdictOf(verdicts(project, executorPrompt(null), 11 * MIN)), BLOCK);
    });
  });
});

describe('quick run key: nothing else is let through (#6596 rows 5-9)', () => {
  const keyedArgs = liftForceArgv(QUICK_ID);

  test('a dispatch carrying another quick id\'s key is refused', () => {
    withRecord({ args: keyedArgs }, (project) => {
      const other = executorPrompt(liftMarker(OTHER_ID));
      assert.deepEqual(verdictOf(verdicts(project, other, 11 * MIN)), BLOCK);
      assert.deepEqual(verdictOf(verdicts(project, other, 30 * MIN)), BLOCK);
    });
  });

  test('a keyed record with no marker on the prompt is refused after the window', () => {
    withRecord({ args: keyedArgs }, (project) => {
      assert.deepEqual(verdictOf(verdicts(project, executorPrompt(null), 11 * MIN)), BLOCK);
    });
  });

  test('a keyed prompt against an unkeyed (legacy) record is refused after the window', () => {
    withRecord({ args: withoutFlag(keyedArgs, '--phase') }, (project) => {
      assert.deepEqual(verdictOf(verdicts(project, executorPrompt(liftMarker(QUICK_ID)), 11 * MIN)), BLOCK);
    });
  });

  test('the record stops governing past the upper bound: allowed at limit, refused at limit+1', () => {
    withRecord({ args: keyedArgs }, (project) => {
      const prompt = executorPrompt(liftMarker(QUICK_ID));
      assert.deepEqual(verdictOf(verdicts(project, prompt, AGED_NONE_MAX_MS - 1)), ALLOW);
      assert.deepEqual(verdictOf(verdicts(project, prompt, AGED_NONE_MAX_MS)), ALLOW);
      assert.deepEqual(verdictOf(verdicts(project, prompt, AGED_NONE_MAX_MS + 1)), BLOCK);
    });
  });

  test('the key does not keep an aged harness-worktree record: keyed and unkeyed answer alike', () => {
    // The writer degrades a forced harness-worktree to none on a project that declares no harness flag, so
    // the record is placed by hand, the way tests/isolation-aged-none-sentinel.test.cjs does. With worktrees
    // turned off, the config allows the dispatch and the record refuses it, so the answer shows which decided.
    const record = (phase) => JSON.stringify({
      isolation: 'harness-worktree', harness_flag: 'isolation="worktree"', phase, plan: null, written_at: WRITTEN_AT,
    });
    const answers = (phase, prompt) => {
      const project = createFixture({ prefix: 'gsd-6596-', planning: true, git: true, projectDoc: false });
      try {
        fs.writeFileSync(path.join(project, '.planning', 'config.json'),
          JSON.stringify({ runtime: 'claude', workflow: { use_worktrees: false } }));
        fs.mkdirSync(path.join(project, KEYED_SENTINEL_DIR), { recursive: true });
        fs.writeFileSync(path.join(project, SENTINEL_RELATIVE_PATH), record(phase));
        if (phase) fs.writeFileSync(path.join(project, KEYED_SENTINEL_DIR, `${phase}.json`), record(phase));
        return [1, 11].map((minutes) => verdictOf(verdicts(project, prompt, minutes * MIN)));
      } finally {
        cleanup(project);
      }
    };
    const keyed = answers(keyFor(QUICK_ID), executorPrompt(liftMarker(QUICK_ID)));
    const unkeyed = answers(null, executorPrompt(null));
    assert.deepEqual(keyed, [BLOCK, ALLOW], 'the record decides inside the window, the config after it');
    assert.deepEqual(keyed, unkeyed);
  });
});

describe('quick.md contract: force call and prompt marker use one valid key (#6596 row 11)', () => {
  test('the Step 6 dispatch-gate call passes --phase with the run key', () => {
    const argv = liftForceArgv(QUICK_ID);
    const i = argv.indexOf('--phase');
    assert.notEqual(i, -1, 'the gate call is keyed');
    assert.equal(argv[i + 1], keyFor(QUICK_ID));
  });

  test('the executor prompt opens with the matching canonical marker', () => {
    assert.notEqual(headerIdx, -1, 'quick.md carries the executor prompt header line');
    assert.equal(quickLines[headerIdx - 2].trim(), 'prompt="', 'the marker is the first line of the prompt');
    const marker = liftMarker(QUICK_ID);
    assert.equal(marker, renderDispatchIdentityMarker({ phase: keyFor(QUICK_ID) }), 'canonical rendering');
    assert.deepEqual(parseDispatchIdentity(marker), { phase: keyFor(QUICK_ID), plan: null, source: 'marker' });
  });

  test('the key is valid as a sentinel key and as a marker value for every quick id shape', () => {
    const idShapes = ['001', '260101-ab1', '20260101-1', '260101-001-xyz'];
    for (const id of idShapes) {
      assert.ok(isSafeSentinelKey(keyFor(id)), `sentinel key for ${id}`);
      assert.equal(parseDispatchIdentity(liftMarker(id)).phase, keyFor(id), `marker for ${id}`);
      const forceArgv = liftForceArgv(id);
      assert.equal(forceArgv[forceArgv.indexOf('--phase') + 1], keyFor(id), `force call for ${id}`);
    }
    const idArb = fc.stringMatching(/^[0-9a-z]{1,12}(-[0-9a-z]{1,12}){0,3}$/);
    fc.assert(fc.property(idArb, (id) => {
      const marker = liftMarker(id);
      return isSafeSentinelKey(keyFor(id))
        && marker === renderDispatchIdentityMarker({ phase: keyFor(id) })
        && parseDispatchIdentity(marker).phase === keyFor(id);
    }));
  });
});

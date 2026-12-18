'use strict';

/**
 * Regression coverage for #6049: the wave-guard's base-check degrade (step 0.5)
 * must behave, and be described, as a run-scoped degrade.
 *
 * Behaviour: once the guard sets USE_WORKTREES=false and ISOLATION=none, its own
 * guard condition is false, so every later wave skips the base check and stays
 * sequential. The guard used to describe that as "this wave only" with later waves
 * possibly re-enabling worktree isolation, which contradicted both the shell and
 * step 7c ("remaining waves").
 *
 * These tests extract the real fenced bash blocks from the two references, run them
 * with bash against a stub `gsd_run`, and assert on the variables and the messages
 * the shells actually print. No source text is searched for substrings.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const REFERENCES_DIR = path.join(__dirname, '..', 'gsd-core', 'references');
const WAVE_GUARD_PATH = path.join(REFERENCES_DIR, 'execute-phase-wave-guard.md');
const BETWEEN_WAVE_PATH = path.join(REFERENCES_DIR, 'execute-phase-between-wave-reset.md');

// The scope both degrade descriptions must name. It is compared against the text the
// executed shells print (never against the markdown source), so a wording change in
// either block that diverges from the other fails the parity test. It is a shared
// constant by design: the contract under test is "both messages state this scope".
const REMAINING_WAVES_SCOPE = 'remaining waves';
const SCOPE_RE = /sequential mode for ([a-z ]+?)(?::| to )/;

/**
 * Return the lines of the first ```bash fence that follows the first line starting
 * with `afterLinePrefix` (or the first fence in the file when it is empty).
 */
function extractBashFence(filePath, afterLinePrefix) {
  const lines = splitLines(fs.readFileSync(filePath, 'utf8'));
  let i = 0;
  if (afterLinePrefix) {
    i = lines.findIndex((l) => l.trimStart().startsWith(afterLinePrefix));
    assert.notEqual(i, -1, `${path.basename(filePath)} has a line starting ${afterLinePrefix}`);
  }
  const buffer = [];
  let inFence = false;
  for (; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (!inFence && trimmed.startsWith('```bash')) {
      inFence = true;
      continue;
    }
    if (inFence && trimmed.startsWith('```')) break;
    if (inFence) buffer.push(lines[i]);
  }
  assert.ok(buffer.length > 0, `${path.basename(filePath)} has a bash fence`);
  return buffer.join('\n');
}

let tmpDir;
let waveGuardFence;
let betweenWaveFence;

before(() => {
  tmpDir = createTempDir('gsd-6049-');
  waveGuardFence = extractBashFence(WAVE_GUARD_PATH, '0.5.');
  betweenWaveFence = extractBashFence(BETWEEN_WAVE_PATH, '7c.');
});

after(() => {
  cleanup(tmpDir);
});

/**
 * Run `fence` once per wave in ONE bash session. The stub gsd_run logs every call to a
 * file and answers `--pick shouldDegrade` with `shouldDegrade` and `--pick message` with
 * a fixed string. After each wave the shell prints a STATE line.
 */
function runWaves({ fence, shouldDegrade, waves, name }) {
  const logPath = path.join(tmpDir, `${name}.log`);
  const scriptPath = path.join(tmpDir, `${name}.sh`);
  fs.writeFileSync(logPath, '');
  const script = [
    'gsd_run() {',
    '  printf "%s\\n" "$*" >> "$STUB_LOG"',
    '  case "$*" in',
    '    *"--pick shouldDegrade"*) printf "%s\\n" "$STUB_DEGRADE" ;;',
    '    *"--pick message"*) printf "%s\\n" "stub-base-check-message" ;;',
    '  esac',
    '}',
    'ISOLATION=harness-worktree',
    'USE_WORKTREES=true',
    ...Array.from({ length: waves }, (_, w) => [
      `N=${w + 1}`,
      fence,
      `printf 'STATE wave=${w + 1} USE_WORKTREES=%s ISOLATION=%s checks=%s\\n' "$USE_WORKTREES" "$ISOLATION" "$(grep -c -e '--pick shouldDegrade' "$STUB_LOG")"`,
    ].join('\n')),
  ].join('\n');
  fs.writeFileSync(scriptPath, script);
  const res = runHook(scriptPath, [], {
    interpreter: 'bash',
    cwd: tmpDir,
    env: { ...process.env, STUB_LOG: logPath, STUB_DEGRADE: String(shouldDegrade) },
  });
  assert.equal(res.exitCode, 0, `bash exited 0 (stderr: ${res.stderr})`);
  const states = splitLines(res.stdout)
    .filter((l) => l.startsWith('STATE '))
    .map((l) => Object.fromEntries(l.slice(6).split(' ').map((kv) => kv.split('='))));
  return { states, stderr: res.stderr };
}

describe('#6049: wave-guard degrade is scoped to the remaining waves', () => {
  test('after a degrade in wave 1, wave 2 skips the base check and stays sequential', () => {
    const { states, stderr } = runWaves({ fence: waveGuardFence, shouldDegrade: true, waves: 2, name: 'degrade' });
    assert.equal(states.length, 2);
    assert.deepEqual(states[0], { wave: '1', USE_WORKTREES: 'false', ISOLATION: 'none', checks: '1' });
    // Wave 2: the stub was NOT asked again, and the override still holds.
    assert.deepEqual(states[1], { wave: '2', USE_WORKTREES: 'false', ISOLATION: 'none', checks: '1' });
    // allow-test-rule: source-text-is-the-product (#6049)
    assert.equal(stderr.split('stub-base-check-message').length - 1, 1, 'the degrade message prints once, in wave 1');
  });

  test('control: with no degrade, worktrees stay on and wave 2 re-checks', () => {
    const { states, stderr } = runWaves({ fence: waveGuardFence, shouldDegrade: false, waves: 2, name: 'control' });
    assert.deepEqual(states[0], { wave: '1', USE_WORKTREES: 'true', ISOLATION: 'harness-worktree', checks: '1' });
    assert.deepEqual(states[1], { wave: '2', USE_WORKTREES: 'true', ISOLATION: 'harness-worktree', checks: '2' });
    assert.equal(stderr, '');
  });

  test('the printed degrade message names the remaining waves, not this wave only', () => {
    const { stderr } = runWaves({ fence: waveGuardFence, shouldDegrade: true, waves: 1, name: 'scope' });
    // allow-test-rule: source-text-is-the-product (#6049)
    const scope = SCOPE_RE.exec(stderr);
    assert.ok(scope, `degrade message states a scope (stderr: ${stderr})`);
    assert.equal(scope[1], REMAINING_WAVES_SCOPE);
    // allow-test-rule: source-text-is-the-product (#6049)
    assert.ok(!/this wave/i.test(stderr), 'degrade message does not scope itself to this wave');
  });
});

describe('#6049: wave-guard and step 7c degrade messages agree on scope', () => {
  test('both executed shells print the same scope', () => {
    const guard = runWaves({ fence: waveGuardFence, shouldDegrade: true, waves: 1, name: 'parity-guard' });
    const between = runWaves({ fence: betweenWaveFence, shouldDegrade: true, waves: 1, name: 'parity-7c' });
    // allow-test-rule: source-text-is-the-product (#6049)
    const guardScope = SCOPE_RE.exec(guard.stderr);
    // allow-test-rule: source-text-is-the-product (#6049)
    const betweenScope = SCOPE_RE.exec(between.stderr);
    assert.ok(guardScope, `wave-guard prints a scope (stderr: ${guard.stderr})`);
    assert.ok(betweenScope, `step 7c prints a scope (stderr: ${between.stderr})`);
    assert.equal(guardScope[1], betweenScope[1]);
    assert.equal(betweenScope[1], REMAINING_WAVES_SCOPE);
    // Both blocks move the two variables together (#2652).
    assert.equal(guard.states[0].USE_WORKTREES, between.states[0].USE_WORKTREES);
    assert.equal(guard.states[0].ISOLATION, between.states[0].ISOLATION);
  });
});

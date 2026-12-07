'use strict';

/**
 * git-fixture.test.cjs
 *
 * Behavioral tests for tests/helpers/git-fixture.cjs: `gitOrThrow`, driving
 * the real seam against real `git` in a temp fixture repo, then every other
 * export the #5505 state-contract tests use. Covers matrix
 * section E of .gsd/phase/chore-3143-no-unbounded-spawn-guard/50-test-matrix.md.
 *
 * E10 observes the exact `timeoutMs` that `gitOrThrow` forwards to the seam
 * with no wall-clock measurement: a normal git command succeeds under both
 * the documented default and the seam's bare default, so timing cannot tell
 * them apart. This file installs a pass-through spy on `process-seam.cjs`'s
 * `runGit` *before* `helpers/git-fixture.cjs` is first required, so
 * `gitOrThrow` destructures the spy; it calls through to the real `runGit`.
 */

const { describe, test, mock, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const processSeam = require('./helpers/process-seam.cjs');
const { OUTCOME } = processSeam;

const runGitSpy = mock.method(processSeam, 'runGit');
after(() => mock.restoreAll());

const {
  gitOrThrow, throwIfFailed, toLegacyResult, DEFAULT_GIT_TIMEOUT_MS,
  fakeGit, failedGit, interceptGit, isFsLegalName, excludeFile, excludeSize, isIgnored, readExclude, writeInfoAttributes, commitJsonFiles, canSymlink,
} = require('./helpers/git-fixture.cjs');
const childProcess = require('node:child_process');

/**
 * Deliberately NOT DEFAULT_GIT_TIMEOUT_MS or any real class norm — chosen
 * specifically to differ from it, to prove gitOrThrow's timeoutMs override
 * plumbing actually threads a caller-supplied value through rather than
 * silently keeping the default. See the E11 test's own
 * assert.notEqual(..., DEFAULT_GIT_TIMEOUT_MS) a few lines below.
 */
const ARBITRARY_OVERRIDE_TIMEOUT_MS = 12345;
const { createTempDir, createTempGitProject, cleanup, isolateGitConfigEnv } = require('./helpers.cjs');

/**
 * Runs `fn`, returning the error it throws. Fails the calling test with a
 * clear assertion if `fn` does not throw. A standalone helper (not inline
 * in a test body) is the CONTRIBUTING.md-compliant place for a try/catch of
 * this shape — "try/finally is only permitted inside standalone utility or
 * helper functions".
 */
function captureThrown(fn) {
  let caught;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, 'expected fn to throw');
  return caught;
}

/** Initialize a fresh repo with a known branch name and one commit. */
function initRepo(prefix = 'git-fixture-test-') {
  const dir = createTempDir(prefix);
  gitOrThrow(['init', '--quiet', '-b', 'mainline'], { cwd: dir });
  gitOrThrow(['config', 'user.email', 'git-fixture-test@example.com'], { cwd: dir });
  gitOrThrow(['config', 'user.name', 'git-fixture-test'], { cwd: dir });
  gitOrThrow(['commit', '--allow-empty', '-m', 'initial commit'], { cwd: dir });
  return dir;
}

describe('git-fixture: E — gitOrThrow', () => {
  let dir;

  beforeEach(() => {
    dir = initRepo();
  });

  afterEach(() => {
    cleanup(dir);
  });

  test('E1: returns stdout as a string on success', () => {
    const r = gitOrThrow(['--version'], { cwd: dir });
    assert.equal(typeof r, 'string');
  });

  test('E2: returns real command output', () => {
    const r = gitOrThrow(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
    assert.equal(r.trim(), 'mainline');
  });

  test('E3: throws on non-zero exit', () => {
    assert.throws(() => gitOrThrow(['rev-parse', '--verify', 'refs/heads/does-not-exist'], { cwd: dir }));
  });

  test('E4: thrown error exposes .status (legacy execSync idiom)', () => {
    const raw = processSeam.runGit(['rev-parse', '--verify', 'refs/heads/does-not-exist'], { cwd: dir });
    assert.notEqual(raw.exitCode, 0);
    const caught = captureThrown(() =>
      gitOrThrow(['rev-parse', '--verify', 'refs/heads/does-not-exist'], { cwd: dir })
    );
    assert.equal(caught.status, raw.exitCode);
  });

  test('E5: thrown error exposes .exitCode (seam idiom), aliasing .status', () => {
    const caught = captureThrown(() =>
      gitOrThrow(['rev-parse', '--verify', 'refs/heads/does-not-exist'], { cwd: dir })
    );
    assert.equal(caught.exitCode, caught.status);
  });

  test('E6: thrown error carries both streams as strings', () => {
    const caught = captureThrown(() =>
      gitOrThrow(['rev-parse', '--verify', 'refs/heads/does-not-exist'], { cwd: dir })
    );
    assert.equal(typeof caught.stdout, 'string');
    assert.equal(typeof caught.stderr, 'string');
    assert.ok(caught.stderr.length > 0, 'expected git to write a fatal message to stderr');
  });

  test('E7: non-zero exit is EXITED, not a failure outcome', () => {
    const caught = captureThrown(() =>
      gitOrThrow(['rev-parse', '--verify', 'refs/heads/does-not-exist'], { cwd: dir })
    );
    assert.equal(caught.outcome, OUTCOME.EXITED);
    assert.equal(caught.timedOut, false);
  });

  test('E8: spawn failure throws with SPAWN_FAILED', () => {
    const caught = captureThrown(() =>
      gitOrThrow(['--version'], { cwd: path.join(dir, 'no-such-subdirectory') })
    );
    assert.equal(caught.outcome, OUTCOME.SPAWN_FAILED);
  });

  test('E9: gitOrThrow propagates a TIMED_OUT seam result as a throw', () => {
    // Not an integration timeout test: a real `git rev-parse HEAD` racing a
    // 1ms bound is a real-race test (on a warm/unloaded container the
    // command can finish first, spawnSync then reports a clean EXITED with
    // no error, and gitOrThrow correctly does not throw — see #3148). This
    // drives `gitOrThrow` with a synthetic TIMED_OUT result from the
    // `runGit` spy installed at module scope (line 30), so it exercises the
    // exact propagation behavior with zero timing dependence. Deterministic
    // coverage of `throwIfFailed`'s TIMED_OUT branch itself already lives in
    // the `throwIfFailed` describe block below (the `for (const outcome of
    // [OUTCOME.TIMED_OUT, ...])` case).
    runGitSpy.mock.mockImplementationOnce(() => ({
      outcome: OUTCOME.TIMED_OUT,
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: true,
      signal: 'SIGTERM',
      code: 'ETIMEDOUT',
    }));
    const caught = captureThrown(() => gitOrThrow(['rev-parse', 'HEAD'], { cwd: dir }));
    assert.equal(caught.timedOut, true);
    assert.equal(caught.outcome, OUTCOME.TIMED_OUT);
  });

  test('E10: omitted timeout uses the documented default, not silence', () => {
    runGitSpy.mock.resetCalls();
    gitOrThrow(['--version'], { cwd: dir });
    assert.equal(runGitSpy.mock.calls.length, 1);
    assert.equal(runGitSpy.mock.calls[0].arguments[1].timeoutMs, DEFAULT_GIT_TIMEOUT_MS);
    assert.equal(DEFAULT_GIT_TIMEOUT_MS, 15000);
  });

  test('E11: explicit timeoutMs overrides the default', () => {
    runGitSpy.mock.resetCalls();
    gitOrThrow(['--version'], { cwd: dir, timeoutMs: ARBITRARY_OVERRIDE_TIMEOUT_MS });
    assert.equal(runGitSpy.mock.calls.length, 1);
    assert.equal(runGitSpy.mock.calls[0].arguments[1].timeoutMs, ARBITRARY_OVERRIDE_TIMEOUT_MS);
    assert.notEqual(ARBITRARY_OVERRIDE_TIMEOUT_MS, DEFAULT_GIT_TIMEOUT_MS);
  });

  test('E12: shell-string args are rejected', () => {
    assert.throws(() => gitOrThrow('status', { cwd: dir }), TypeError);
  });

  test('E13: argv is never shell-interpreted', () => {
    const marker = path.join(dir, 'PWNED_MARKER');
    // A ref name containing shell metacharacters. spawnSync never invokes a
    // shell, so this whole string reaches git as ONE literal argv element
    // (the candidate ref name) — never tokenized or command-substituted.
    const hostileRef = ';touch ' + marker + ';`id`;$(id)';

    let threw = false;
    try {
      gitOrThrow(['rev-parse', '--verify', hostileRef], { cwd: dir });
    } catch (_e) {
      threw = true;
    }
    assert.ok(threw, 'expected the hostile string to fail resolution as a literal (bad) ref');
    assert.equal(fs.existsSync(marker), false, 'a shell-interpreted argv would have created this file');
  });

  test('E14: string return is toString-compatible', () => {
    const r = gitOrThrow(['--version'], { cwd: dir });
    assert.equal(r.toString(), r);
  });

  test('E15: string return is trim-compatible', () => {
    const r = gitOrThrow(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
    assert.equal(typeof r.trim(), 'string');
    assert.equal(r.trim(), 'mainline');
  });

  test('E16: cwd is forwarded to the seam', () => {
    const otherDir = initRepo('git-fixture-test-other-');
    gitOrThrow(['checkout', '-b', 'other-branch'], { cwd: otherDir });

    const branchInDir = gitOrThrow(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).trim();
    const branchInOtherDir = gitOrThrow(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: otherDir }).trim();

    assert.equal(branchInDir, 'mainline');
    assert.equal(branchInOtherDir, 'other-branch');

    cleanup(otherDir);
  });

  test('E17: env is forwarded to the seam', () => {
    gitOrThrow(
      ['commit', '--allow-empty', '-m', 'env-authored commit'],
      {
        cwd: dir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Env Author',
          GIT_AUTHOR_EMAIL: 'env-author@example.com',
          GIT_COMMITTER_NAME: 'Env Author',
          GIT_COMMITTER_EMAIL: 'env-author@example.com',
        },
      }
    );
    const author = gitOrThrow(['log', '-1', '--format=%an'], { cwd: dir }).trim();
    assert.equal(author, 'Env Author');
  });
});

/**
 * `throwIfFailed` is exercised only indirectly above (via `gitOrThrow`) and by
 * six other per-suite wrappers elsewhere in the tree. It takes a plain
 * process-seam result object, so it is tested directly here with literal
 * result objects — no subprocess needed.
 */
describe('throwIfFailed', () => {
  /** A minimal clean-exit result, spread over in each test below. */
  const BASE = { stdout: '', stderr: '', signal: null, timedOut: false };

  test('does not throw for outcome=EXITED, exitCode=0', () => {
    assert.doesNotThrow(() => throwIfFailed({ ...BASE, outcome: OUTCOME.EXITED, exitCode: 0 }, 'ok'));
  });

  test('throws when outcome=EXITED but exitCode=1', () => {
    assert.throws(() => throwIfFailed({ ...BASE, outcome: OUTCOME.EXITED, exitCode: 1 }, 'bad'));
  });

  test('throws when outcome=EXITED but exitCode=128', () => {
    assert.throws(() => throwIfFailed({ ...BASE, outcome: OUTCOME.EXITED, exitCode: 128 }, 'bad'));
  });

  for (const outcome of [OUTCOME.TIMED_OUT, OUTCOME.KILLED, OUTCOME.BUFFER_OVERFLOW, OUTCOME.SPAWN_FAILED]) {
    test(`throws for non-EXITED outcome: ${outcome}`, () => {
      assert.throws(() => throwIfFailed({ ...BASE, outcome, exitCode: null }, 'bad'));
    });
  }

  test('boundary: exitCode=0 with a non-EXITED outcome still throws (0 alone is not success)', () => {
    assert.throws(() => throwIfFailed({ ...BASE, outcome: OUTCOME.KILLED, exitCode: 0 }, 'bad'));
  });

  test('thrown error carries .status and .exitCode as equal aliases of the same value', () => {
    const caught = captureThrown(() => throwIfFailed({ ...BASE, outcome: OUTCOME.EXITED, exitCode: 42 }, 'bad'));
    assert.equal(caught.status, 42);
    assert.equal(caught.exitCode, 42);
    assert.equal(caught.status, caught.exitCode);
  });

  test('thrown error carries stdout, stderr, signal, timedOut, outcome from the input result', () => {
    const input = {
      outcome: OUTCOME.KILLED,
      exitCode: null,
      stdout: 'input stdout',
      stderr: 'input stderr',
      signal: 'SIGTERM',
      timedOut: false,
    };
    const caught = captureThrown(() => throwIfFailed(input, 'bad'));
    assert.equal(caught.stdout, input.stdout);
    assert.equal(caught.stderr, input.stderr);
    assert.equal(caught.signal, input.signal);
    assert.equal(caught.timedOut, input.timedOut);
    assert.equal(caught.outcome, input.outcome);
  });

  test('exitCode: null propagates to .status as null, not coerced', () => {
    const caught = captureThrown(() =>
      throwIfFailed({ ...BASE, outcome: OUTCOME.TIMED_OUT, exitCode: null, timedOut: true }, 'bad')
    );
    assert.equal(caught.status, null);
    assert.notEqual(caught.status, undefined);
  });

  test('displayName appears in the thrown error message', () => {
    const caught = captureThrown(() =>
      throwIfFailed({ ...BASE, outcome: OUTCOME.EXITED, exitCode: 1 }, 'my distinctive display name')
    );
    assert.ok(caught.message.includes('my distinctive display name'));
  });
});

/**
 * `toLegacyResult` is the non-throwing sibling of `throwIfFailed` (#3147):
 * a bare mapping onto `{ status, stdout, stderr }`, never throwing. Tested
 * directly with literal result objects — no subprocess needed.
 */
describe('toLegacyResult', () => {
  test('never throws, unlike throwIfFailed, for a non-zero exit', () => {
    assert.doesNotThrow(() =>
      toLegacyResult({ outcome: OUTCOME.EXITED, exitCode: 1, stdout: '', stderr: 'boom' })
    );
  });

  test('maps exitCode to .status (the legacy field name)', () => {
    const r = toLegacyResult({ outcome: OUTCOME.EXITED, exitCode: 1, stdout: 'out', stderr: 'err' });
    assert.equal(r.status, 1);
  });

  test('exitCode: 0 maps to .status: 0, not falsy-coerced', () => {
    const r = toLegacyResult({ outcome: OUTCOME.EXITED, exitCode: 0, stdout: '', stderr: '' });
    assert.equal(r.status, 0);
    assert.notEqual(r.status, undefined);
  });

  test('exitCode: null (non-EXITED outcome) propagates to .status as null, not coerced', () => {
    const r = toLegacyResult({ outcome: OUTCOME.TIMED_OUT, exitCode: null, stdout: '', stderr: '' });
    assert.equal(r.status, null);
    assert.notEqual(r.status, undefined);
  });

  test('stdout and stderr pass through unchanged', () => {
    const r = toLegacyResult({ outcome: OUTCOME.EXITED, exitCode: 0, stdout: 'the stdout', stderr: 'the stderr' });
    assert.equal(r.stdout, 'the stdout');
    assert.equal(r.stderr, 'the stderr');
  });

  test('returns exactly the three legacy fields, nothing extra from the seam result', () => {
    const r = toLegacyResult({
      outcome: OUTCOME.EXITED,
      exitCode: 0,
      stdout: '',
      stderr: '',
      signal: null,
      timedOut: false,
      killed: false,
      code: null,
    });
    assert.deepEqual(Object.keys(r).sort(), ['status', 'stderr', 'stdout']);
  });
});

describe('fakeGit and failedGit', () => {
  test('fakeGit builds the spawnSync result shape, defaulting to an empty success', () => {
    assert.deepEqual(fakeGit(), { status: 0, stdout: '', stderr: '', signal: null, pid: 0, output: [null, '', ''] });
    assert.deepEqual(fakeGit('out', 2, 'err'), { status: 2, stdout: 'out', stderr: 'err', signal: null, pid: 0, output: [null, 'out', 'err'] });
  });

  test('failedGit is an exit 1 with the message on stderr and no stdout', () => {
    assert.deepEqual(failedGit('fatal: nope'), { status: 1, stdout: '', stderr: 'fatal: nope', signal: null, pid: 0, output: [null, '', 'fatal: nope'] });
  });
});

describe('isFsLegalName', () => {
  const asPlatform = (platform, fn) => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: platform });
    try { return fn(); } finally { Object.defineProperty(process, 'platform', real); }
  };
  const NAMES = [['plain', 'abc', true], ['a colon', 'a:b', false], ['a backslash', 'a\\b', false], ['a trailing dot', 'a.', false],
    ['a trailing space', 'a ', false], ['a control character', 'a\u0001b', false], ['a newline', 'a\nb', false], ['a dot inside', 'a.b', true],
    ['a less-than sign', 'a<b', false], ['a greater-than sign', 'a>b', false], ['a double quote', 'a"b', false], ['a pipe', 'a|b', false],
    ['a question mark', 'a?b', false], ['an asterisk', 'a*b', false], ['the last control character (0x1f)', 'a\u001fb', false], ['a space inside (0x20)', 'a b', true]];
  for (const [label, name, legalOnWindows] of NAMES) {
    test(`${label}: ${legalOnWindows ? 'legal' : 'illegal'} on win32, legal on linux`, () => {
      assert.equal(asPlatform('win32', () => isFsLegalName(name)), legalOnWindows);
      assert.equal(asPlatform('linux', () => isFsLegalName(name)), true);
    });
  }
});

const SPAWN_OPTS = { timeout: DEFAULT_GIT_TIMEOUT_MS };

describe('interceptGit', () => {
  test('fakes a git spawn, passes any other command through, and is restored when the test ends', async (t) => {
    await t.test('inside', (inner) => {
      const seen = [];
      interceptGit(inner, (args) => { seen.push(args); return fakeGit('faked'); });
      assert.equal(childProcess.spawnSync('git', ['--version'], SPAWN_OPTS).stdout, 'faked');
      assert.equal(childProcess.execFileSync('git', ['--version'], SPAWN_OPTS), 'faked', 'execFileSync returns the stdout string');
      assert.deepEqual(seen, [['--version'], ['--version']]);
      assert.equal(String(childProcess.spawnSync(process.execPath, ['-e', 'process.stdout.write("real")'], SPAWN_OPTS).stdout), 'real');
      assert.equal(seen.length, 2, 'a command other than git never reaches the callback');
    });
    const real = childProcess.spawnSync('git', ['--version'], SPAWN_OPTS);
    assert.equal(real.status, 0);
    assert.notEqual(String(real.stdout), 'faked');
  });

  test('an execFileSync caller gets a throw carrying the fake status and stderr for a failed fake', (t) => {
    interceptGit(t, () => failedGit('fatal: nope'));
    assert.throws(() => childProcess.execFileSync('git', ['status'], SPAWN_OPTS), (err) => err.status === 1 && err.stderr === 'fatal: nope' && err.stdout === '');
  });

  test('matches git by its basename, with or without .exe, and tells the callback which function ran', (t) => {
    const seen = [];
    interceptGit(t, (args, opts, fn) => { seen.push([opts, fn]); return fakeGit('faked'); });
    assert.equal(childProcess.spawnSync('/usr/bin/git', ['--version'], SPAWN_OPTS).stdout, 'faked');
    assert.equal(childProcess.spawnSync('git.exe', ['--version'], SPAWN_OPTS).stdout, 'faked');
    assert.equal(childProcess.execFileSync('git.exe', ['--version'], SPAWN_OPTS), 'faked');
    assert.deepEqual(seen, [[SPAWN_OPTS, 'spawnSync'], [SPAWN_OPTS, 'spawnSync'], [SPAWN_OPTS, 'execFileSync']]);
  });

  test('wraps the module it is given, not only the real child_process', (t) => {
    const calls = [];
    const mod = { spawnSync: (...call) => { calls.push(call); return 'real-spawn'; }, execFileSync: (...call) => { calls.push(call); return 'real-exec'; } };
    interceptGit(t, () => fakeGit('faked'), mod);
    assert.equal(mod.spawnSync('git', [], SPAWN_OPTS).stdout, 'faked');
    assert.equal(mod.execFileSync('git', [], SPAWN_OPTS), 'faked');
    assert.equal(mod.spawnSync('node', ['-v'], SPAWN_OPTS), 'real-spawn');
    assert.equal(mod.execFileSync('node', ['-p'], SPAWN_OPTS), 'real-exec');
    assert.equal(mod.spawnSync('notgit', [], SPAWN_OPTS), 'real-spawn', 'a name that only ends in git is not git');
    assert.deepEqual(calls, [['node', ['-v'], SPAWN_OPTS], ['node', ['-p'], SPAWN_OPTS], ['notgit', [], SPAWN_OPTS]]);
  });

  test('an undefined answer runs the real command', (t) => {
    const expected = childProcess.spawnSync('git', ['--version'], SPAWN_OPTS);
    interceptGit(t, () => undefined);
    const real = childProcess.spawnSync('git', ['--version'], SPAWN_OPTS);
    assert.equal(real.status, 0);
    assert.equal(String(real.stdout), String(expected.stdout), "git's own answer, not a fake");
  });
});

describe('canSymlink', () => {
  test('returns false on EPERM and throws any other error', (t) => {
    let code = 'EPERM';
    t.mock.method(fs, 'symlinkSync', () => { throw Object.assign(new Error(code), { code }); });
    assert.equal(canSymlink('target', 'link'), false);
    code = 'EEXIST';
    assert.throws(() => canSymlink('target', 'link'), { code: 'EEXIST' });
  });
});

describe('commitJsonFiles', () => {
  test('writes each path, nested ones included, and git tracks it', (t) => {
    const dir = createTempGitProject();
    t.after(() => cleanup(dir));
    commitJsonFiles(dir, ['a/b/state.json', 'state.json']);
    assert.equal(gitOrThrow(['ls-files', '--', 'a', 'state.json'], { cwd: dir }), 'a/b/state.json\nstate.json\n');
    assert.equal(gitOrThrow(['status', '--porcelain'], { cwd: dir }), '');
  });
});

describe('excludeFile, readExclude and writeInfoAttributes', () => {
  test('resolve info/ as git does and create its directory', (t) => {
    const dir = createTempGitProject();
    t.after(() => cleanup(dir));
    const info = path.join(dir, '.git', 'info');
    cleanup(info);
    assert.equal(excludeFile(dir), path.join(info, 'exclude'));
    assert.ok(fs.existsSync(info), 'the directory is created');
    assert.equal(readExclude(dir), '', 'a missing file reads as empty');
    fs.writeFileSync(excludeFile(dir), 'x\n');
    assert.equal(readExclude(dir), 'x\n');
    writeInfoAttributes(dir, 'a.txt -diff\n');
    assert.strictEqual(gitOrThrow(['check-attr', 'diff', '--', 'a.txt'], { cwd: dir }), 'a.txt: diff: unset\n');
  });

  test('isIgnored answers as git does and excludeSize tracks the file', (t) => {
    t.after(isolateGitConfigEnv());
    const dir = createTempGitProject();
    t.after(() => cleanup(dir));
    const before = excludeSize(dir);
    assert.equal(isIgnored(dir, 'a.txt'), false);
    fs.appendFileSync(excludeFile(dir), '/a.txt\n');
    assert.equal(isIgnored(dir, 'a.txt'), true);
    assert.equal(excludeSize(dir), before + '/a.txt\n'.length);
    cleanup(excludeFile(dir));
    assert.equal(excludeSize(dir), 0, 'a missing file has size 0');
    assert.throws(() => isIgnored(path.join(dir, 'missing'), 'a.txt'), (err) => err.outcome === OUTCOME.SPAWN_FAILED);
    const notRepo = createTempDir('gsd-not-repo-');
    t.after(() => cleanup(notRepo));
    assert.throws(() => isIgnored(notRepo, 'a.txt'), (err) => err.status === 128, 'git exit 128 is no answer');
  });

  test('isIgnored answers for a tracked path too (--no-index)', (t) => {
    t.after(isolateGitConfigEnv());
    const dir = createTempGitProject();
    t.after(() => cleanup(dir));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
    gitOrThrow(['add', '-f', 'a.txt'], { cwd: dir });
    fs.appendFileSync(excludeFile(dir), '/a.txt\n');
    assert.equal(isIgnored(dir, 'a.txt'), true);
  });

  test('a linked worktree resolves to the shared info/exclude', (t) => {
    const dir = createTempGitProject();
    const linked = `${dir}-linked`;
    t.after(() => { cleanup(linked); cleanup(dir); });
    gitOrThrow(['worktree', 'add', '-q', '-b', 'linked', linked], { cwd: dir });
    const real = (file) => path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
    assert.equal(real(excludeFile(linked)), real(excludeFile(dir)));
  });
});

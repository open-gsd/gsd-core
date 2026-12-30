'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

/**
 * #5822: `workflow.post_merge_gate` (`always` | `on_merge`, default `always`).
 *
 * The gate rows extract Step A and Step B from the shipped
 * `execute-phase/steps/post-merge-gate.md` verbatim (never reimplemented) and
 * run each against a real git fixture with this checkout's CLI. The configured
 * build and test commands touch marker files, so a row sees whether the gate
 * really ran them. The config rows drive `config-get` / `config-set`.
 */

process.env.GSD_TEST_MODE = '1';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempGitProject, cleanup, runGsdTools, homeSandboxEnv } = require('./helpers.cjs');
const conversion = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
const { runHook, runGit, requireExited } = require('./helpers/process-seam.cjs');
const { withLaunchers } = require('./helpers/launcher-path.cjs');

const ROOT = path.join(__dirname, '..');
const POST_MERGE_GATE = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'post-merge-gate.md');
const EXECUTE_PHASE = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase.md');

const STEP_A = '**Step A — Build gate:**';
const STEP_B = '**Step B — Test gate:**';
const SKIP_REASON = '(workflow.post_merge_gate=on_merge): workflow.use_worktrees=false (serial mode) and HEAD^2 does not resolve';
const BUILD_SKIP = `○ Post-merge build gate skipped ${SKIP_REASON}\n`;
const TEST_SKIP = `○ Post-merge test gate skipped ${SKIP_REASON}\n`;

function bashFenceAfter(content, startAnchor, stopAnchor) {
  const start = content.indexOf(startAnchor);
  assert.ok(start !== -1, `post-merge-gate.md must contain "${startAnchor}"`);
  const stop = stopAnchor ? content.indexOf(stopAnchor, start + startAnchor.length) : content.length;
  assert.ok(stop !== -1, `post-merge-gate.md must contain "${stopAnchor}" after "${startAnchor}"`);
  const region = content.slice(start, stop);
  const open = region.indexOf('```bash');
  assert.ok(open !== -1, `no bash fence after "${startAnchor}"`);
  const close = region.indexOf('```', open + '```bash'.length);
  assert.ok(close !== -1, `unterminated bash fence after "${startAnchor}"`);
  return region.slice(open + '```bash'.length, close);
}

function configPath(dir) {
  return path.join(dir, '.planning', 'config.json');
}

// Runs one fixture git command through the seam with its default bound and returns its stdout.
function git(dir, args) {
  const r = requireExited(runGit(args, { cwd: dir }), `git ${args[0]}`);
  assert.equal(r.exitCode, 0, `git ${args.join(' ')} exited ${r.exitCode}\n${r.stderr}`);
  return r.stdout;
}

// Writes and commits the config, so HEAD is an ordinary one-parent commit (the fixture's first commit is a root).
function writeWorkflowConfig(dir, workflow) {
  const config = { workflow: { build_command: 'touch build.ran', test_command: 'touch test.ran', ...workflow } };
  fs.writeFileSync(configPath(dir), JSON.stringify(config, null, 2));
  git(dir, ['add', '-f', '.planning/config.json']);
  git(dir, ['commit', '-q', '-m', 'config']);
}

// Leaves HEAD at a two-parent merge, the shape step 5.5's `--no-ff` merge of a worktree branch produces.
function mergeABranch(dir) {
  const base = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  git(dir, ['checkout', '-q', '-b', 'executor-branch']);
  fs.writeFileSync(path.join(dir, 'executor-work.txt'), 'work\n');
  git(dir, ['add', 'executor-work.txt']);
  git(dir, ['commit', '-q', '-m', 'executor work']);
  git(dir, ['checkout', '-q', base]);
  git(dir, ['merge', '-q', '--no-ff', '-m', 'merge executor-branch', 'executor-branch']);
}

// Commits a lockfile change after recording the pre-merge HEAD where #6511's dependency install reads it. Step 5.5
// writes that record on its worktree merge path, which a serial run does not take, so the rows write it themselves.
function changeLockfileAcrossWave(dir) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager: 'npm@10.0.0' }));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  git(dir, ['add', 'package.json', 'package-lock.json']);
  git(dir, ['commit', '-q', '-m', 'manifest']);
  const handoff = path.join(git(dir, ['rev-parse', '--absolute-git-dir']).trim(), 'gsd-handoff');
  fs.mkdirSync(handoff, { recursive: true });
  fs.writeFileSync(path.join(handoff, 'pre-merge-head'), git(dir, ['rev-parse', 'HEAD']));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"wave":1}\n');
  git(dir, ['add', 'package-lock.json']);
  git(dir, ['commit', '-q', '-m', 'lockfile']);
}

// An `npm` shell function that appends one line of its arguments to GSD_TEST_NPM_LOG, so a row sees whether the gate
// ran the install (`npm ci`). The install runs as `bash -c "$INSTALL_CMD"`, and a non-interactive bash sources
// BASH_ENV first, so the function wins.
function stubNpm(dir) {
  const file = path.join(dir, '.npm-stub.sh');
  fs.writeFileSync(file, 'npm() { printf \'%s\\n\' "$*" >> "$GSD_TEST_NPM_LOG"; }\n');
  return { BASH_ENV: file, GSD_TEST_NPM_LOG: path.join(dir, 'install.ran') };
}

function gateEnv(dir, extraEnv) {
  const env = { ...process.env, ...homeSandboxEnv(dir), RUNTIME_DIR: ROOT };
  delete env.CLAUDE_ENV_FILE;
  delete env.BASH_ENV; // a host's own BASH_ENV would run in every block; only stubNpm's may
  return withLaunchers({ ...env, ...extraEnv });
}

// Runs one fenced block in its own bash process, as the orchestrator does, and reports its exit variable.
function runBlock(dir, name, body, exitVar, extraEnv) {
  const scriptPath = path.join(dir, `.${name}.sh`);
  fs.writeFileSync(scriptPath, `${body}\nprintf '\\nGATE-RESULT ${exitVar}=%s\\n' "$${exitVar}"\n`);
  const r = requireExited(runHook(scriptPath, [], { interpreter: 'bash', cwd: dir, env: gateEnv(dir, extraEnv) }), name);
  assert.equal(r.exitCode, 0, `${name} exited ${r.exitCode}\n${r.summary}`);
  return r.stdout;
}

function runGate(dir, extraEnv) {
  const content = fs.readFileSync(POST_MERGE_GATE, 'utf-8');
  const stepA = bashFenceAfter(content, STEP_A, STEP_B);
  const stepB = bashFenceAfter(content, STEP_B, null);
  const build = runBlock(dir, 'step-a', stepA, 'BUILD_EXIT', extraEnv);
  const testOut = runBlock(dir, 'step-b', stepB, 'TEST_EXIT', extraEnv);
  const installLog = path.join(dir, 'install.ran');
  return {
    build,
    test: testOut,
    built: fs.existsSync(path.join(dir, 'build.ran')),
    tested: fs.existsSync(path.join(dir, 'test.ran')),
    installs: fs.existsSync(installLog) ? fs.readFileSync(installLog, 'utf-8') : '',
  };
}

describe('#5822: post-merge gate cadence, run from the shipped step file', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempGitProject('gsd-pmg-'); });
  afterEach(() => { cleanup(tmpDir); });

  test('on_merge with use_worktrees false skips both gates and names the reason', () => {
    writeWorkflowConfig(tmpDir, { post_merge_gate: 'on_merge', use_worktrees: false });
    const r = runGate(tmpDir);
    assert.equal(r.built, false, 'the build command must not run');
    assert.equal(r.tested, false, 'the test command must not run');
    assert.ok(r.build.includes(BUILD_SKIP), `Step A must print its skip line:\n${r.build}`);
    assert.ok(r.test.includes(TEST_SKIP), `Step B must print its skip line:\n${r.test}`);
    assert.ok(r.build.includes('GATE-RESULT BUILD_EXIT=0'), r.build);
    assert.ok(r.test.includes('GATE-RESULT TEST_EXIT=0'), r.test);
    assert.equal(fs.existsSync(path.join(tmpDir, '.git', 'gsd-handoff', 'wave-failures')), false, 'a skip records no wave failure');
  });

  test('a shell without the launchers stops each step and prints no gate line', (t) => {
    if (process.platform === 'win32') return t.skip('the row narrows PATH to the POSIX system folders');
    writeWorkflowConfig(tmpDir, {});
    const content = fs.readFileSync(POST_MERGE_GATE, 'utf-8');
    for (const [step, body] of [['build', bashFenceAfter(content, STEP_A, STEP_B)], ['test', bashFenceAfter(content, STEP_B, null)]]) {
      const run = (name, stubs) => {
        const scriptPath = path.join(tmpDir, `.${name}-${step}.sh`);
        fs.writeFileSync(scriptPath, `PATH=/usr/bin:/bin\n${stubs}\n${body}`);
        const env = gateEnv(tmpDir, { GSD_WS: '' });
        return requireExited(runHook(scriptPath, [], { interpreter: 'bash', cwd: tmpDir, env }), step);
      };
      const bare = run('bare', '');
      assert.equal(bare.exitCode, 1, bare.summary);
      assert.doesNotMatch(bare.stdout, /Post-merge/);
      // With the two names defined the same block ends with 0, so the 1 above is the missing launcher.
      const control = run('stubbed', 'gsd_run() { :; }; gsd_exec() { :; }');
      assert.equal(control.exitCode, 0, control.summary);
    }
    assert.equal(fs.existsSync(path.join(tmpDir, 'build.ran')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'test.ran')), false);
  });

  test('on_merge with use_worktrees false runs both gates when HEAD^2 resolves (control)', () => {
    writeWorkflowConfig(tmpDir, { post_merge_gate: 'on_merge', use_worktrees: false });
    mergeABranch(tmpDir);
    const r = runGate(tmpDir);
    assert.equal(r.built, true, `the build command must run:\n${r.build}`);
    assert.equal(r.tested, true, `the test command must run:\n${r.test}`);
    assert.ok(!r.build.includes('gate skipped'), r.build);
    assert.ok(!r.test.includes('gate skipped'), r.test);
  });

  for (const [label, workflow] of [
    ['the key unset (default always) with use_worktrees false', { use_worktrees: false }],
    ['always with use_worktrees false', { post_merge_gate: 'always', use_worktrees: false }],
    ['on_merge with use_worktrees true', { post_merge_gate: 'on_merge', use_worktrees: true }],
    ['on_merge with use_worktrees unset', { post_merge_gate: 'on_merge' }],
    ['a hand-edited value other than on_merge with use_worktrees false', { post_merge_gate: 'ON_MERGE', use_worktrees: false }],
    ['a hand-edited array holding on_merge with use_worktrees false', { post_merge_gate: ['on_merge'], use_worktrees: false }],
    ['a hand-edited on_merge with a trailing newline with use_worktrees false', { post_merge_gate: 'on_merge\n', use_worktrees: false }],
  ]) {
    test(`${label} runs both gates (control)`, () => {
      writeWorkflowConfig(tmpDir, workflow);
      const r = runGate(tmpDir);
      assert.equal(r.built, true, `the build command must run:\n${r.build}`);
      assert.equal(r.tested, true, `the test command must run:\n${r.test}`);
      assert.ok(!r.build.includes('gate skipped'), r.build);
      assert.ok(!r.test.includes('gate skipped'), r.test);
      assert.ok(r.build.includes('GATE-RESULT BUILD_EXIT=0'), r.build);
      assert.ok(r.test.includes('GATE-RESULT TEST_EXIT=0'), r.test);
    });
  }
});

describe('#5822: the gate-off path skips #6511\'s dependency install', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempGitProject('gsd-pmg-dep-'); });
  afterEach(() => { cleanup(tmpDir); });

  test('on_merge with use_worktrees false and a lockfile changed across the wave skips the install', () => {
    writeWorkflowConfig(tmpDir, { post_merge_gate: 'on_merge', use_worktrees: false });
    changeLockfileAcrossWave(tmpDir);
    const r = runGate(tmpDir, stubNpm(tmpDir));
    assert.equal(r.installs, '', `the dependency install must not run:\n${r.build}`);
    assert.ok(r.build.includes(BUILD_SKIP), `Step A must print its skip line:\n${r.build}`);
    assert.equal(r.built, false, 'the build command must not run');
  });

  for (const [label, workflow, merge] of [
    ['always with use_worktrees false', { post_merge_gate: 'always', use_worktrees: false }, false],
    ['on_merge with use_worktrees false when HEAD^2 resolves', { post_merge_gate: 'on_merge', use_worktrees: false }, true],
  ]) {
    test(`${label} and a lockfile changed across the wave runs the install (control)`, () => {
      writeWorkflowConfig(tmpDir, workflow);
      changeLockfileAcrossWave(tmpDir);
      if (merge) mergeABranch(tmpDir);
      const r = runGate(tmpDir, stubNpm(tmpDir));
      assert.equal(r.installs, 'ci\n', `the dependency install must run once, as npm ci:\n${r.build}`);
      assert.equal(r.built, true, `the build command must run:\n${r.build}`);
      assert.equal(r.tested, true, `the test command must run:\n${r.test}`);
    });
  }
});

describe('#7190: a skipped test gate is reported as skipped, never as passed', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempGitProject('gsd-pmg-skip-'); });
  afterEach(() => { cleanup(tmpDir); });

  const PASS = '✓ Post-merge test gate passed';
  // The lines Step B printed, without the exit-variable probe runBlock appends.
  const lines = (out) => out.split(/\r?\n/).filter((l) => l && !l.startsWith('GATE-RESULT'));
  const tallied = () => fs.existsSync(path.join(tmpDir, '.git', 'gsd-handoff', 'wave-failures'));

  // Shell functions replacing the Xcode tools, loaded through BASH_ENV as stubNpm's is.
  function stubNoSimulator(dir) {
    const file = path.join(dir, '.xcode-stub.sh');
    fs.writeFileSync(file, 'xcrun() { :; }\nxcodebuild() { :; }\n');
    return { BASH_ENV: file };
  }

  for (const [label, prepare, reason] of [
    ['no recognised runner', () => ({}), 'no test runner detected'],
    ['an Xcode project with no available simulator', () => {
      fs.mkdirSync(path.join(tmpDir, 'App.xcodeproj'));
      return stubNoSimulator(tmpDir);
    }, 'no available iOS Simulator'],
  ]) {
    test(`${label} ends on a skip line naming the reason and prints no pass line`, () => {
      writeWorkflowConfig(tmpDir, { test_command: undefined });
      const r = runGate(tmpDir, prepare());
      assert.equal(lines(r.test).at(-1), `○ Post-merge test gate skipped (${reason})`, r.test);
      assert.ok(!r.test.includes(PASS), r.test);
      assert.ok(r.test.includes('GATE-RESULT TEST_EXIT=0'), r.test);
      assert.equal(tallied(), false, 'a skip records no wave failure');
    });
  }

  for (const [exit, verdict, failure] of [
    [0, PASS, false],
    [1, '✗ Post-merge test gate failed (exit code 1)', true],
    [124, '⚠ POST-MERGE TEST GATE TIMED OUT', false],
  ]) {
    test(`a configured command exiting ${exit} keeps its verdict (control)`, () => {
      writeWorkflowConfig(tmpDir, { test_command: `exit ${exit}` });
      const r = runGate(tmpDir);
      assert.ok(r.test.includes(verdict), r.test);
      assert.ok(!r.test.includes('gate skipped'), r.test);
      assert.equal(tallied(), failure);
    });
  }

  test('a detected runner exiting 0 prints the pass line (control)', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ packageManager: 'npm@10.0.0' }));
    writeWorkflowConfig(tmpDir, { test_command: undefined });
    const r = runGate(tmpDir, stubNpm(tmpDir));
    assert.equal(r.installs, 'test\n', r.test);
    assert.ok(r.test.includes(PASS), r.test);
  });

  test('a configured command that is literally `true` ran, so it passes (control)', () => {
    writeWorkflowConfig(tmpDir, { test_command: 'true' });
    const r = runGate(tmpDir);
    assert.ok(r.test.includes(PASS), r.test);
  });

  test('a stale TEST_SKIP_REASON in the environment does not skip a configured command (control)', () => {
    writeWorkflowConfig(tmpDir, { test_command: 'exit 0' });
    const r = runGate(tmpDir, { TEST_SKIP_REASON: 'stale' });
    assert.ok(r.test.includes(PASS), r.test);
    assert.ok(!r.test.includes('gate skipped'), r.test);
  });

  test('a failed dependency install keeps its own skip line (control)', () => {
    writeWorkflowConfig(tmpDir, {});
    changeLockfileAcrossWave(tmpDir);
    const file = path.join(tmpDir, '.npm-fail.sh');
    fs.writeFileSync(file, 'npm() { return 3; }\n');
    const r = runGate(tmpDir, { BASH_ENV: file });
    assert.equal(lines(r.test).at(-1), '⚠ Post-merge test gate skipped — the dependency install failed (see above)', r.test);
    assert.equal(r.tested, false, 'the test command must not run');
  });
});

describe('#5822: workflow.post_merge_gate config key', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempGitProject('gsd-pmg-cfg-'); });
  afterEach(() => { cleanup(tmpDir); });

  const run = (args) => runGsdTools(args, tmpDir, homeSandboxEnv(tmpDir));

  test('an absent key reads as always', () => {
    fs.writeFileSync(configPath(tmpDir), '{}');
    const got = run(['config-get', 'workflow.post_merge_gate']);
    assert.ok(got.success, got.error);
    assert.equal(JSON.parse(got.output), 'always');
  });

  test('config-set accepts on_merge and always', () => {
    fs.writeFileSync(configPath(tmpDir), '{}');
    for (const value of ['on_merge', 'always']) {
      const set = run(['config-set', 'workflow.post_merge_gate', value]);
      assert.ok(set.success, set.error);
      assert.equal(JSON.parse(fs.readFileSync(configPath(tmpDir), 'utf8')).workflow.post_merge_gate, value);
    }
  });

  test('config-set rejects other values and leaves the file untouched', () => {
    fs.writeFileSync(configPath(tmpDir), JSON.stringify({ workflow: { post_merge_gate: 'always' } }));
    const before = fs.readFileSync(configPath(tmpDir), 'utf8');
    for (const bad of ['on-merge', 'ON_MERGE', 'never', '', 'true']) {
      const result = run(['config-set', 'workflow.post_merge_gate', bad]);
      assert.equal(result.success, false, `'${bad}' must be rejected`);
      assert.match(result.error, /always/, `'${bad}' error names the allowed values`);
      assert.match(result.error, /on_merge/, `'${bad}' error names the allowed values`);
      assert.equal(fs.readFileSync(configPath(tmpDir), 'utf8'), before, `'${bad}' must not be written`);
    }
  });
});

describe('#5822: the gate reads workflow.use_worktrees the way execute-phase does on every runtime', () => {
  // The installer rewrites execute-phase's use_worktrees read per runtime; the gate must take the same rewrite,
  // or the two would disagree about serial mode on an installed copy.
  test('each runtime stamps both gate reads exactly when it stamps the execute-phase read', () => {
    const stamped = (text) => (text.match(/config-get workflow\.use_worktrees --default false --raw/g) || []).length;
    const gate = fs.readFileSync(POST_MERGE_GATE, 'utf-8');
    const executePhase = fs.readFileSync(EXECUTE_PHASE, 'utf-8');
    let stampedRuntimes = 0;
    for (const runtime of ['claude', ...conversion.NON_CLAUDE_RUNTIMES]) {
      const inExecutePhase = stamped(conversion._stampNonClaudeRuntimeDefaults(executePhase, runtime));
      const inGate = stamped(conversion._stampNonClaudeRuntimeDefaults(gate, runtime));
      assert.equal(inGate, 2 * inExecutePhase, `${runtime}: gate ${inGate}, execute-phase ${inExecutePhase}`);
      if (inExecutePhase > 0) stampedRuntimes += 1;
    }
    assert.ok(stampedRuntimes > 0, 'at least one runtime must stamp the read, or this row checks nothing');
  });

  test('#6053: the stamped reads keep the forwarded workstream', () => {
    for (const forward of ['', ' ${GSD_WS:+--ws=${GSD_WS##* }}', ' ${GSD_WS:+--ws=${GSD_WS##*[[:space:]]}}']) {
      const read = (key, fallback) => `X=$(gsd_run query config-get ${key} --raw${forward} 2>/dev/null || echo "${fallback}")`;
      assert.equal(conversion._stampNonClaudeRuntimeDefaults(read('workflow.use_worktrees', 'true'), 'windsurf'),
        read('workflow.use_worktrees --default false', 'false'));
      assert.equal(conversion._stampNonClaudeRuntimeDefaults(read('runtime --default claude', 'claude'), 'windsurf'),
        read('runtime --default windsurf', 'windsurf'));
    }
  });
});

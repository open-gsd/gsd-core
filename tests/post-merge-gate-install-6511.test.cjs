// allow-test-rule: source-text-is-the-product #6511
// The post-merge gate's workflow .md is the deployed contract the orchestrator runs; the test lifts the gate's two bash
// blocks and executes each as it ships.

'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

/**
 * #6511: the post-merge build/test gate ran against the main checkout's pre-merge `node_modules`. After a wave
 * merged a plan that changed the lockfile, the build and tests failed on missing modules that describe the
 * environment, not the merge. The gate now reconciles dependencies first: when a lockfile changed between the
 * recorded pre-merge HEAD and HEAD it runs the resolved manager's frozen install, and an install failure is its own
 * failure that skips the build and test gates.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runGit, runHook } = require('./helpers/process-seam.cjs');
const fc = require('fast-check');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { waveRun, record } = require('./helpers/execute-run.cjs');

const ROOT = path.join(__dirname, '..');
const GATE = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'post-merge-gate.md');
const GSD_TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const GSD_RUN = `gsd_run() { node ${JSON.stringify(GSD_TOOLS)} "$@"; }`;
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

const FROZEN = {
  npm: 'npm ci',
  pnpm: 'pnpm install --frozen-lockfile',
  yarn: 'yarn install --immutable',
  bun: 'bun install --frozen-lockfile',
};

const STEP_A = '**Step A — Build gate:**';
const STEP_B = '**Step B — Test gate:**';

/** The whole bash block that follows a step heading of the gate. */
function gateBlock(heading) {
  const text = fs.readFileSync(GATE, 'utf-8');
  const at = text.indexOf(heading);
  const open = text.indexOf('```bash', at);
  const close = text.indexOf('\n```', open + '```bash'.length);
  assert.ok(at !== -1 && open > at && close > open, `no bash block after ${heading}`);
  return text.slice(open + '```bash'.length, close);
}

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull };
const git = (cwd, ...args) => {
  const r = runGit(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV });
  assert.equal(r.exitCode, 0, r.stderr);
  return r.stdout.trim();
};

describe('#6511 resolve-package-manager install', () => {
  let dir;
  beforeEach(() => { dir = createTempProject('gsd-6511-cli-'); });
  afterEach(() => cleanup(dir));
  const resolve = (script) => {
    const r = runGsdTools(['query', 'resolve-package-manager', script], dir);
    assert.ok(r.success, r.error);
    return r.output;
  };

  test('[happy] npm is the default and each other manager prints its own frozen-lockfile install', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    assert.equal(resolve('install'), FROZEN.npm);
    for (const [manager, command] of Object.entries(FROZEN)) {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager: `${manager}@1.0.0` }));
      assert.equal(resolve('install'), command, manager);
    }
  });

  test('[happy] a lockfile selects the manager when packageManager is absent', () => {
    for (const [lockfile, manager] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun']]) {
      const sub = fs.mkdtempSync(path.join(dir, 'lk-'));
      fs.mkdirSync(path.join(sub, '.planning'));
      fs.writeFileSync(path.join(sub, 'package.json'), '{}');
      fs.writeFileSync(path.join(sub, lockfile), '');
      const r = runGsdTools(['query', 'resolve-package-manager', 'install', '--cwd', sub], dir);
      assert.ok(r.success, r.error);
      assert.equal(r.output, FROZEN[manager], lockfile);
    }
  });

  test('[independence] the build and test forms are unchanged', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager: 'pnpm@9.0.0' }));
    assert.equal(resolve('build'), 'pnpm run build');
    assert.equal(resolve('test'), 'pnpm test');
  });
});

describe('#6511 the gate reconciles dependencies with the merged lockfile', { skip: process.platform === 'win32' ? 'runs the gate\'s bash block' : false }, () => {
  let dir;
  let calls;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6511-'));
    calls = path.join(dir, '.calls');
    git(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager: 'npm@10.0.0' }));
    fs.writeFileSync(path.join(dir, '.gitignore'), '.calls\n.planning/\n');
    for (const lockfile of LOCKFILES) fs.writeFileSync(path.join(dir, lockfile), 'v1');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'base');
  });
  afterEach(() => cleanup(dir));

  // #7879: what the handoff files held is in the record of the run.
  const recordPreMergeHead = () => waveRun(dir).wave('--mark-merge');
  const commitChange = (file) => {
    fs.writeFileSync(path.join(dir, file), `changed ${Math.random()}`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', `change ${file}`);
  };
  const run = (env = {}) => {
    const script = [
      GSD_RUN,
      `gsd_exec() { case "$1" in run-with-timeout) shift 3; printf '%s\\n' "$3" >> ${JSON.stringify(calls)}; return "\${FAKE_PM_EXIT:-0}";; esac; }`,
      waveRun(dir).fill(gateBlock(STEP_A)),
      'echo "reconcile-done"',
    ].join('\n');
    const result = runHook('-c', [script], { interpreter: 'bash', cwd: dir, env: { ...GIT_ENV, ...env } });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const installs = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf-8').split(/\r?\n/).filter(Boolean) : []);
  const stored = () => record(path.join(dir, '.planning'), waveRun(dir).run).state?.waves?.['1'] ?? {};
  const wasFlagged = () => Boolean(stored().install_failed);
  const tally = () => waveRun(dir).wave().failure_count;

  test('[happy] a lockfile changed across the merge runs the frozen install and says so', () => {
    recordPreMergeHead();
    commitChange('package-lock.json');
    const out = run();
    assert.deepEqual(installs(), ['npm ci']);
    assert.match(out, /package-lock\.json/);
    assert.match(out, /npm ci/);
    assert.equal(wasFlagged(), false);
    assert.equal(tally(), 0);
  });

  test('[negative] no lockfile change installs nothing', () => {
    recordPreMergeHead();
    commitChange('src.txt');
    const out = run();
    assert.deepEqual(installs(), []);
    assert.doesNotMatch(out, /npm ci/);
  });

  // The head is written by `run wave --mark-merge` only, so it is HEAD or absent.
  test('[negative] an absent pre-merge head installs nothing', () => {
    commitChange('package-lock.json');
    run();
    assert.deepEqual(installs(), [], 'no recorded head');
  });

  test('[negative] a project without package.json behaves as before', () => {
    recordPreMergeHead();
    commitChange('package-lock.json');
    git(dir, 'rm', '-q', 'package.json');
    git(dir, 'commit', '-q', '-m', 'drop manifest');
    run();
    assert.deepEqual(installs(), []);
  });

  test('[negative] a failed install is its own failure: flagged, tallied once, and says the gates are skipped', () => {
    recordPreMergeHead();
    commitChange('package-lock.json');
    const out = run({ FAKE_PM_EXIT: '3' });
    assert.match(out, /dependency install failed \(exit code 3\)/);
    assert.match(out, /skipped/);
    assert.equal(wasFlagged(), true);
    assert.equal(tally(), 1);
  });

  test('[independence] a later successful run clears the flag a failed one left', () => {
    recordPreMergeHead();
    commitChange('package-lock.json');
    run({ FAKE_PM_EXIT: '3' });
    assert.equal(wasFlagged(), true);
    run();
    assert.equal(wasFlagged(), false);
    assert.equal(tally(), 1, 'the earlier failure stays counted');
    assert.match(runTestGate(0), /test gate passed/);
  });

  test('[independence] the pre-merge head is consumed: a second gate run installs nothing', () => {
    recordPreMergeHead();
    commitChange('package-lock.json');
    run();
    assert.deepEqual(installs(), ['npm ci']);
    run();
    assert.deepEqual(installs(), ['npm ci']);
  });

  test('[independence] the declared manager decides the install command', () => {
    for (const manager of ['pnpm', 'yarn', 'bun']) {
      fs.writeFileSync(calls, '');
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager: `${manager}@1.0.0` }));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', `manager ${manager}`);
      recordPreMergeHead();
      commitChange('package-lock.json');
      run();
      assert.deepEqual(installs(), [FROZEN[manager]], manager);
    }
  });

  // The test gate, with the runner's exit code configured: a failed install skips the run without borrowing an exit
  // code, so a runner that exits 125 is still reported as the failure it is.
  const runTestGate = (runnerExit) => {
    const { fill } = waveRun(dir);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow: { test_command: `exit ${runnerExit}` } }));
    const script = [
      GSD_RUN,
      'gsd_exec() { case "$1" in run-with-timeout) shift 3; "$@";; esac; }',
      fill(gateBlock(STEP_B)),
    ].join('\n');
    const result = runHook('-c', [script], { interpreter: 'bash', cwd: dir, env: GIT_ENV });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  test('[happy] a failed install skips the test run and adds nothing to the tally', () => {
    waveRun(dir).wave('--failure', 'install');
    const out = runTestGate(1);
    assert.match(out, /test gate skipped/);
    assert.doesNotMatch(out, /test gate failed/);
    assert.equal(tally(), 1, 'only the install failure of the reconcile block');
  });

  // At ecded80a68 the handoff file got one line here: the install gate wrote it, and both later gates were skipped.
  test('[boundary] an install failure followed by the test gate counts once', () => {
    recordPreMergeHead();
    commitChange('package-lock.json');
    run({ FAKE_PM_EXIT: '3' });
    assert.match(runTestGate(1), /test gate skipped/);
    assert.equal(tally(), 1);
  });

  test('[boundary] a runner exiting 125 is a test failure, tallied once, not a skip', () => {
    const out = runTestGate(125);
    assert.match(out, /test gate failed \(exit code 125\)/);
    assert.equal(tally(), 1);
  });

  test('[independence] a passing runner passes and a failing one is tallied', () => {
    assert.match(runTestGate(0), /test gate passed/);
    assert.equal(tally(), 0);
    runTestGate(2);
    assert.equal(tally(), 1);
  });

  test('[property] the install runs exactly when one of the six lockfiles changed', () => {
    fc.assert(fc.property(
      fc.subarray([...LOCKFILES, 'README.md', 'notes.txt'], { minLength: 1 }),
      (changed) => {
        fs.writeFileSync(calls, '');
        recordPreMergeHead();
        for (const file of changed) fs.writeFileSync(path.join(dir, file), `changed ${Math.random()}`);
        git(dir, 'add', '-A');
        git(dir, 'commit', '-q', '-m', 'change');
        run();
        const expected = changed.some((file) => LOCKFILES.includes(file));
        assert.deepEqual(installs(), expected ? ['npm ci'] : [], JSON.stringify(changed));
      },
    ), { numRuns: 8 });
  });
});

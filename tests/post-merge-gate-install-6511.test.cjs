// allow-test-rule: source-text-is-the-product #6511
// The post-merge gate's workflow .md is the deployed contract the orchestrator runs; the test extracts the gate's own
// dependency-reconcile block and executes it.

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

const ROOT = path.join(__dirname, '..');
const GATE = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'post-merge-gate.md');
const GSD_TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

const FROZEN = {
  npm: 'npm ci',
  pnpm: 'pnpm install --frozen-lockfile',
  yarn: 'yarn install --immutable',
  bun: 'bun install --frozen-lockfile',
};

const EXECUTE_PHASE = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase.md');

function extractBlock(name = 'dependency-reconcile', file = GATE) {
  const text = fs.readFileSync(file, 'utf-8');
  const begin = text.indexOf(`# gsd-handoff:begin ${name}`);
  const endMarker = `# gsd-handoff:end ${name}`;
  const end = text.indexOf(endMarker);
  assert.ok(begin !== -1 && end > begin, `the workflow must carry a ${name} block`);
  return text.slice(begin, end + endMarker.length);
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
    fs.writeFileSync(path.join(dir, '.gitignore'), '.calls\n');
    for (const lockfile of LOCKFILES) fs.writeFileSync(path.join(dir, lockfile), 'v1');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'base');
  });
  afterEach(() => cleanup(dir));

  const handoff = () => path.join(git(dir, 'rev-parse', '--absolute-git-dir'), 'gsd-handoff');
  const recordPreMergeHead = (value) => {
    fs.mkdirSync(handoff(), { recursive: true });
    fs.writeFileSync(path.join(handoff(), 'pre-merge-head'), `${value}\n`);
  };
  const commitChange = (file) => {
    fs.writeFileSync(path.join(dir, file), `changed ${Math.random()}`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', `change ${file}`);
  };
  const run = (env = {}) => {
    const script = [
      `gsd_run() { case "$1" in query) shift; node ${JSON.stringify(GSD_TOOLS)} query "$@";; esac; }`,
      `gsd_exec() { case "$1" in run-with-timeout) shift 3; printf '%s\\n' "$3" >> ${JSON.stringify(calls)}; return "\${FAKE_PM_EXIT:-0}";; esac; }`,
      extractBlock(),
      'echo "reconcile-done"',
    ].join('\n');
    const result = runHook('-c', [script], { interpreter: 'bash', cwd: dir, env: { ...GIT_ENV, ...env } });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const installs = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf-8').split(/\r?\n/).filter(Boolean) : []);
  const wasFlagged = () => fs.existsSync(path.join(handoff(), 'install-failed'));
  const tally = () => {
    const file = path.join(handoff(), 'wave-failures');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').split(/\r?\n/).filter(Boolean).length : 0;
  };

  test('[happy] a lockfile changed across the merge runs the frozen install and says so', () => {
    recordPreMergeHead(git(dir, 'rev-parse', 'HEAD'));
    commitChange('package-lock.json');
    const out = run();
    assert.deepEqual(installs(), ['npm ci']);
    assert.match(out, /package-lock\.json/);
    assert.match(out, /npm ci/);
    assert.equal(wasFlagged(), false);
    assert.equal(tally(), 0);
  });

  test('[negative] no lockfile change installs nothing', () => {
    recordPreMergeHead(git(dir, 'rev-parse', 'HEAD'));
    commitChange('src.txt');
    const out = run();
    assert.deepEqual(installs(), []);
    assert.doesNotMatch(out, /npm ci/);
  });

  test('[negative] an absent or unknown pre-merge head installs nothing', () => {
    commitChange('package-lock.json');
    run();
    assert.deepEqual(installs(), [], 'no recorded head');
    recordPreMergeHead('0000000000000000000000000000000000000000');
    run();
    assert.deepEqual(installs(), [], 'a head that is not a commit');
    recordPreMergeHead('');
    run();
    assert.deepEqual(installs(), [], 'an empty record');
  });

  test('[negative] a project without package.json behaves as before', () => {
    recordPreMergeHead(git(dir, 'rev-parse', 'HEAD'));
    commitChange('package-lock.json');
    git(dir, 'rm', '-q', 'package.json');
    git(dir, 'commit', '-q', '-m', 'drop manifest');
    run();
    assert.deepEqual(installs(), []);
  });

  test('[negative] a failed install is its own failure: flagged, tallied once, and says the gates are skipped', () => {
    recordPreMergeHead(git(dir, 'rev-parse', 'HEAD'));
    commitChange('package-lock.json');
    const out = run({ FAKE_PM_EXIT: '3' });
    assert.match(out, /dependency install failed \(exit code 3\)/);
    assert.match(out, /skipped/);
    assert.equal(wasFlagged(), true);
    assert.equal(tally(), 1);
  });

  test('[independence] a later successful run clears the flag a failed one left', () => {
    recordPreMergeHead(git(dir, 'rev-parse', 'HEAD'));
    commitChange('package-lock.json');
    run({ FAKE_PM_EXIT: '3' });
    assert.equal(wasFlagged(), true);
    run();
    assert.equal(wasFlagged(), false);
  });

  test('[independence] the declared manager decides the install command', () => {
    for (const manager of ['pnpm', 'yarn', 'bun']) {
      fs.writeFileSync(calls, '');
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager: `${manager}@1.0.0` }));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', `manager ${manager}`);
      recordPreMergeHead(git(dir, 'rev-parse', 'HEAD'));
      commitChange('package-lock.json');
      run();
      assert.deepEqual(installs(), [FROZEN[manager]], manager);
    }
  });

  test('[independence] the pre-merge head is consumed: a second gate run installs nothing', () => {
    recordPreMergeHead(git(dir, 'rev-parse', 'HEAD'));
    commitChange('package-lock.json');
    run();
    assert.deepEqual(installs(), ['npm ci']);
    run();
    assert.deepEqual(installs(), ['npm ci'], 'the second run found no recorded head');
  });

  // The two places that record the commit a wave started from: the delegation rule and step 5.5.
  const recordCommand = {
    delegation: () => {
      const rule = fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'ready-wave-gate.md'), 'utf-8');
      const command = /wave's first attempt, also run\s{1,8}`([^`]{1,200})`/.exec(rule);
      assert.ok(command, 'the delegation rule must carry the command');
      return command[1];
    },
    step55: () => {
      const line = fs.readFileSync(EXECUTE_PHASE, 'utf-8').split(/\r?\n/).find((l) => l.includes('/gsd-handoff/pre-merge-head"') && l.includes('git rev-parse HEAD'));
      assert.ok(line, 'step 5.5 must record the pre-merge HEAD');
      return line.trim();
    },
  };
  const record = (place) => {
    fs.mkdirSync(handoff(), { recursive: true });
    const result = runHook('-c', [recordCommand[place]()], { interpreter: 'bash', cwd: dir, env: GIT_ENV });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  const recorded = () => fs.readFileSync(path.join(handoff(), 'pre-merge-head'), 'utf-8').trim();

  test('[happy] a delegated wave records the commit it started from, in the place the gate reads it (#5966)', () => {
    recordPreMergeHead('');
    fs.writeFileSync(path.join(handoff(), 'pre-merge-head'), '');
    record('delegation');
    commitChange('package-lock.json');
    run();
    assert.deepEqual(installs(), ['npm ci'], 'step 5.5 does not run for such a wave, so without the record nothing is installed');
  });

  test('[happy] step 5.5 records HEAD before the merge, in the place the gate reads it', () => {
    record('step55');
    assert.equal(recorded(), git(dir, 'rev-parse', 'HEAD'));
  });

  test('[happy] a wave with a delegated plan and worktree executors installs from the lockfile the delegation changed (#5966)', () => {
    const start = git(dir, 'rev-parse', 'HEAD');
    record('delegation');
    commitChange('package-lock.json');
    record('step55');
    assert.equal(recorded(), start, 'step 5.5 keeps the commit from before the delegated plan');
    commitChange('executor.txt');
    run();
    assert.deepEqual(installs(), ['npm ci']);
    record('step55');
    assert.equal(recorded(), git(dir, 'rev-parse', 'HEAD'), 'the gate emptied the record, so the next wave starts its own');
  });

  test('[happy] a later wave delegated before the first wave\'s gate keeps the first wave\'s record (#5966)', () => {
    const start = git(dir, 'rev-parse', 'HEAD');
    record('delegation');
    commitChange('package-lock.json');
    record('delegation');
    assert.equal(recorded(), start);
  });

  test('[happy] a lockfile change that came with a rewritten commit is installed from (#5966)', () => {
    const lock = path.join(dir, 'package-lock.json');
    commitChange('package-lock.json');
    const parent = fs.readFileSync(lock, 'utf-8');
    commitChange('package-lock.json');
    record('delegation');
    fs.writeFileSync(lock, parent);
    fs.writeFileSync(path.join(dir, 'added.js'), '1');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '--amend', '--no-edit');
    run();
    assert.deepEqual(installs(), ['npm ci']);
  });

  test('[happy] a lockfile that changed and changed back since the record is installed from (#5966)', () => {
    commitChange('package-lock.json');
    const lock = fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf-8');
    record('delegation');
    commitChange('package-lock.json');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), lock);
    git(dir, 'commit', '-q', '-am', 'back');
    run();
    assert.deepEqual(installs(), ['npm ci'], 'the first change can have been installed when its own gate was skipped');
  });

  // The test gate's run-and-report region, with the runner's exit code supplied: a failed install skips the run
  // without borrowing an exit code, so a runner that exits 125 is still reported as the failure it is.
  const runTestGate = (runnerExit) => {
    const script = [
      'gsd_exec() { case "$1" in run-with-timeout) shift 3; "$@";; esac; }',
      'TEST_GATE_TIMEOUT=600',
      `TEST_CMD='exit ${runnerExit}'`,
      extractBlock('test-gate-run'),
    ].join('\n');
    const result = runHook('-c', [script], { interpreter: 'bash', cwd: dir, env: GIT_ENV });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const markInstallFailed = () => {
    fs.mkdirSync(handoff(), { recursive: true });
    fs.writeFileSync(path.join(handoff(), 'install-failed'), '');
  };

  test('[happy] a failed install skips the test run and adds nothing to the tally', () => {
    markInstallFailed();
    const out = runTestGate(1);
    assert.match(out, /test gate skipped/);
    assert.doesNotMatch(out, /test gate failed/);
    assert.equal(tally(), 0, 'the install failure was tallied by the reconcile block');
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
        recordPreMergeHead(git(dir, 'rev-parse', 'HEAD'));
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

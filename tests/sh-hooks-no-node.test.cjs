/**
 * #6810: the community `.sh` hooks (gsd-phase-boundary.sh, gsd-session-state.sh)
 * exited 127 on every call when `node` was not on the hook shell PATH (`set -e`).
 * Both hooks now resolve node through the candidate list gsd-node-runner.sh owns
 * (`--resolve-only`): with no runtime resolvable they exit 0 with no stdout, and a
 * `node` that dies after the opt-in check never fails the host call.
 *
 * Node-less rows use a PATH of symlinked shell utilities plus
 * GSD_NODE_RUNNER_NO_FALLBACKS=1, so they never depend on node at /usr/bin or
 * /opt/homebrew/bin. That harness is POSIX-only (skipped on win32); the node-present
 * rows use the inherited PATH on win32 (Git Bash) and run there.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const fc = require('./helpers/fast-check-setup.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { findExecutable, skipUnless, createSkipUnless, skipIfNoShell, platformSkip } = require('./helpers/bash-probe.cjs');
const hooksSurface = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

const HOOKS_DIR = path.join(__dirname, '..', 'hooks');
const isWindows = process.platform === 'win32';
const SKIP_WIN = isWindows
  ? 'POSIX-only: the symlinked node-less PATH harness is not portable to Git Bash'
  : false;

// Shell utilities the four .sh hooks may reach before they exit without node.
const UTILITIES = [
  'bash', 'sh', 'cat', 'head', 'tr', 'sed', 'grep', 'awk', 'dirname', 'basename',
  'mktemp', 'rm', 'mkdir', 'date', 'uname', 'env', 'git', 'printf', 'cut', 'sort',
  'wc', 'ls', 'pwd', 'true', 'false',
];

// Fixed search dirs (not a split of the inherited PATH) so the lookup is the
// same on every host and never picks up a node-bearing wrapper dir.
const which = findExecutable;

// Required tools (bash, sh) stay on skipUnless: absent, a missing one is a skip off CI and a
// load-time failure under CI or GSD_REQUIRE_BASH_TOOLS (#6677), because the file would test
// nothing. Asked once per tool so a skipped tool announces itself once, not once per row.
const toolSkips = new Map();
function needTool(tool) {
  if (!toolSkips.has(tool)) toolSkips.set(tool, skipUnless(tool));
  return toolSkips.get(tool);
}
// Optional extra-coverage shells, absent from some CI images (zsh on ubuntu): never a load-time
// throw. Each row skips itself with an announced t.skip through skipOptionalShell, called as the
// first line of the test body (a skipped describe would register no children).
const OPTIONAL_SHELLS = new Set(['zsh', 'ksh', 'dash']);
function skipOptionalShell(t, shLabel) {
  return OPTIONAL_SHELLS.has(shLabel) && skipIfNoShell(t, shLabel);
}
// A required shell that skipUnless found on PATH but findExecutable missed in the fixed dirs: the
// row cannot spawn it by absolute path, so it fails under CI or GSD_REQUIRE_BASH_TOOLS like any
// other required tool, and is an announced skip elsewhere. Callers reach it only when the fixed-dir
// path is absent; memoized per label so the skip is announced once, not once per call site.
const shellPathSkips = new Map();
function needShellPath(shLabel) {
  if (!shellPathSkips.has(shLabel)) {
    shellPathSkips.set(shLabel, createSkipUnless({ have: () => false })(`${shLabel} in the fixed system dirs`));
  }
  return shellPathSkips.get(shLabel);
}
// The PATH name needTool probes for a required shell whose row label is not itself a tool name.
const REQUIRED_TOOL_BY_LABEL = { bash: 'bash', '/bin/sh': 'sh', 'bash with POSIXLY_CORRECT=1': 'bash' };
// A host fact no switch can change, announced once per reason (platformSkip registers a named skipped test).
const hostSkips = new Map();
function hostSkip(reason) {
  if (!hostSkips.has(reason)) hostSkips.set(reason, platformSkip(reason));
  return hostSkips.get(reason);
}
// `tool` overrides the PATH name needTool probes (default: REQUIRED_TOOL_BY_LABEL[shLabel]);
// `shPath` is the fixed-dir absolute path the row spawns. An optional shell contributes only
// the win32 skip here; its absence is handled per test by skipOptionalShell.
function shellSkip(shLabel, shPath, tool) {
  if (SKIP_WIN) return SKIP_WIN;
  if (OPTIONAL_SHELLS.has(shLabel)) return false;
  const need = tool || REQUIRED_TOOL_BY_LABEL[shLabel];
  return (need ? needTool(need) : false) || (shPath ? false : needShellPath(shLabel));
}

function cleanup(dir) {
  // eslint-disable-next-line local/no-raw-rmsync-in-tests -- #6810: this IS the local teardown helper; wrapping helpers.cjs cleanup would create a circular dependency
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// Stub `node` bodies, keyed on what the hook passes it:
//  - opt-in probe: argv carries `community` (the config.json read)
//  - file-path probe: argv carries `tool_input` (phase-boundary's stdin parse)
//  - anything else (the envelope build, session-state's mode read and envelope): fails
const STUBS = {
  // Answers the opt-in probe with "1", fails every other call.
  optin: '#!/bin/sh\ncase "$*" in *community*) printf 1;; *) exit 1;; esac\n',
  // Answers the opt-in and file-path probes, fails only the envelope call.
  probe: '#!/bin/sh\ncase "$*" in *community*) printf 1;; *tool_input*) printf .planning/x.md;; *) exit 1;; esac\n',
  // Fails every call.
  fail: '#!/bin/sh\nexit 1\n',
};

let scratch;
let noNodeBin; // PATH dir with utilities only, never node
let nodeBin; // PATH dir with utilities plus the real node (undefined on win32: inherited PATH)
let optinStubBin; // utilities plus a node that answers only the opt-in probe
let probeStubBin; // utilities plus a node that fails only the envelope call
let failStubBin; // utilities plus a node that always exits 1
let candidateHome; // HOME whose $HOME/.volta/bin/node is the real node (a runner candidate)

function makeBin(name, withNode) {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const util of UTILITIES) {
    const target = which(util);
    if (target && !fs.existsSync(path.join(dir, util))) fs.symlinkSync(target, path.join(dir, util));
  }
  if (withNode === 'real') fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  if (STUBS[withNode]) {
    const stub = path.join(dir, 'node');
    fs.writeFileSync(stub, STUBS[withNode]);
    fs.chmodSync(stub, 0o755);
  }
  return dir;
}

function makeProject(name, configText, { state = false } = {}) {
  const dir = path.join(scratch, name);
  fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
  if (configText !== null) fs.writeFileSync(path.join(dir, '.planning', 'config.json'), configText);
  if (state) fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '# State\n');
  return dir;
}

// binDir undefined keeps the inherited PATH (the win32 node-present rows).
function run(hookFile, binDir, cwd, input, { home = scratch, noFallbacks = false } = {}) {
  const r = runHook(path.join(HOOKS_DIR, hookFile), [], {
    interpreter: 'bash',
    env: isolatedEnv({
      home,
      path: binDir,
      override: noFallbacks ? { GSD_NODE_RUNNER_NO_FALLBACKS: '1' } : undefined,
    }),
    cwd,
    input,
    timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
  });
  return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
}

// No runtime anywhere: no node on PATH and the runner's fallback candidates disabled.
const runNoNode = (hookFile, cwd, input) => run(hookFile, noNodeBin, cwd, input, { noFallbacks: true });

const PHASE_INPUT = JSON.stringify({ tool_input: { file_path: '.planning/x.md' } });
const SRC_INPUT = JSON.stringify({ tool_input: { file_path: 'src/a.js' } });
const BASH_INPUT = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo hi' } });

const CFG_OFF = JSON.stringify({ hooks: { community: false }, mode: 'yolo' });
const CFG_ON = JSON.stringify({ hooks: { community: true }, mode: 'yolo' });

describe('#6810 community .sh hooks without node on PATH', () => {
  let off; let on; let onState; let none; let broken;

  before(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6810-'));
    if (!isWindows) {
      noNodeBin = makeBin('bin-no-node', null);
      nodeBin = makeBin('bin-node', 'real');
      optinStubBin = makeBin('bin-optin-stub', 'optin');
      probeStubBin = makeBin('bin-probe-stub', 'probe');
      failStubBin = makeBin('bin-fail-stub', 'fail');
      candidateHome = path.join(scratch, 'candidate-home');
      fs.mkdirSync(path.join(candidateHome, '.volta', 'bin'), { recursive: true });
      fs.symlinkSync(process.execPath, path.join(candidateHome, '.volta', 'bin', 'node'));
    }
    off = makeProject('off', CFG_OFF);
    on = makeProject('on', CFG_ON);
    onState = makeProject('on-state', CFG_ON, { state: true });
    none = makeProject('none', null);
    broken = makeProject('broken', '{ not json');
  });

  after(() => cleanup(scratch));

  test('precondition: the node-less PATH really resolves no node', { skip: SKIP_WIN }, () => {
    const r = runHook('-c', ['command -v node'], {
      interpreter: 'bash',
      env: isolatedEnv({ home: scratch, path: noNodeBin }),
      timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
    assert.notEqual(r.exitCode, 0, `node must not resolve, got stdout ${JSON.stringify(r.stdout)}`);
    assert.equal(r.stdout.trim(), '');
  });

  describe('node present: envelopes unchanged (AC3)', () => {
    test('1 phase-boundary, community off: no output', () => {
      const r = run('gsd-phase-boundary.sh', nodeBin, off, PHASE_INPUT);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
    });
    test('2 phase-boundary, community on, .planning write: planning_modified envelope', () => {
      const r = run('gsd-phase-boundary.sh', nodeBin, on, PHASE_INPUT);
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout).hookSpecificOutput;
      assert.equal(out.planning_modified, true);
      assert.equal(out.file_path, '.planning/x.md');
    });
    test('3 phase-boundary, community on, non-planning write: no output', () => {
      const r = run('gsd-phase-boundary.sh', nodeBin, on, SRC_INPUT);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
    });
    test('6 session-state, community off: no output', () => {
      const r = run('gsd-session-state.sh', nodeBin, off, '{}');
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
    });
    test('7 session-state, community on: state_present and config_mode envelope', () => {
      const r = run('gsd-session-state.sh', nodeBin, onState, '{}');
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout).hookSpecificOutput;
      assert.equal(out.state_present, true);
      assert.equal(out.config_mode, 'yolo');
    });
  });

  describe('node missing: exit 0 and no output (AC1, AC2)', () => {
    const rows = [
      ['4 phase-boundary, community off', 'gsd-phase-boundary.sh', () => off, PHASE_INPUT],
      ['5 phase-boundary, community on', 'gsd-phase-boundary.sh', () => on, PHASE_INPUT],
      ['8 session-state, community off', 'gsd-session-state.sh', () => off, '{}'],
      ['9 session-state, community on', 'gsd-session-state.sh', () => onState, '{}'],
      ['10a phase-boundary, no config.json', 'gsd-phase-boundary.sh', () => none, PHASE_INPUT],
      ['10b session-state, no config.json', 'gsd-session-state.sh', () => none, '{}'],
      ['11a phase-boundary, broken config.json', 'gsd-phase-boundary.sh', () => broken, PHASE_INPUT],
      ['11b session-state, broken config.json', 'gsd-session-state.sh', () => broken, '{}'],
    ];
    for (const [name, hook, project, input] of rows) {
      test(name, { skip: SKIP_WIN }, () => {
        const r = runNoNode(hook, project(), input);
        assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
        assert.equal(r.stdout, '');
        assert.equal(r.stderr, '');
      });
    }
  });

  describe('node resolved through the gsd-node-runner.sh candidate list, not PATH (one resolution policy)', () => {
    test('16a phase-boundary: node only at $HOME/.volta/bin/node still yields the envelope', { skip: SKIP_WIN }, () => {
      const r = run('gsd-phase-boundary.sh', noNodeBin, on, PHASE_INPUT, { home: candidateHome });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).hookSpecificOutput.planning_modified, true);
    });
    test('16b session-state: node only at $HOME/.volta/bin/node still yields the envelope', { skip: SKIP_WIN }, () => {
      const r = run('gsd-session-state.sh', noNodeBin, onState, '{}', { home: candidateHome });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).hookSpecificOutput.state_present, true);
    });
    test('16c the same candidate is ignored when the runner fallbacks are disabled (silent exit 0)', { skip: SKIP_WIN }, () => {
      const r = run('gsd-phase-boundary.sh', noNodeBin, on, PHASE_INPUT, { home: candidateHome, noFallbacks: true });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
    });
  });

  // The runner is looked up beside the hook, never in the cwd: a gsd-node-runner.sh
  // planted in the project must not run when the hook's own dir cannot be resolved.
  describe('hook dir resolution never falls back to the cwd (r3)', () => {
    const HOOK_FILES = ['gsd-phase-boundary.sh', 'gsd-session-state.sh'];
    const inputFor = (hook) => (hook === 'gsd-phase-boundary.sh' ? PHASE_INPUT : '{}');

    // A cwd holding a config that opts in, a copy of every hook, and a planted
    // runner that records its execution and answers with the real node.
    function plantedCwd(name) {
      const dir = makeProject(name, CFG_ON, { state: true });
      const marker = path.join(dir, 'planted-ran');
      fs.writeFileSync(
        path.join(dir, 'gsd-node-runner.sh'),
        `#!/bin/sh\necho ran >> '${marker}'\nprintf '%s\\n' '${process.execPath}'\n`,
      );
      for (const hook of HOOK_FILES) fs.copyFileSync(path.join(HOOKS_DIR, hook), path.join(dir, hook));
      return { dir, marker };
    }

    function runTarget(target, cwd, input, { home = scratch } = {}) {
      const r = runHook(target, [], {
        interpreter: 'bash',
        env: isolatedEnv({ home, path: nodeBin }),
        cwd,
        input,
        timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      });
      return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
    }

    for (const hook of HOOK_FILES) {
      test(`18a ${hook}: a backslash-only hook path does not run a runner planted in the cwd`, { skip: SKIP_WIN }, () => {
        const { dir, marker } = plantedCwd(`bs-${hook}`);
        const target = `D:\\a\\gsd core\\hooks\\${hook}`;
        fs.copyFileSync(path.join(HOOKS_DIR, hook), path.join(dir, target));
        const r = runTarget(target, dir, inputFor(hook));
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, '');
        assert.equal(fs.existsSync(marker), false, 'the cwd runner must not execute');
      });

      test(`18b ${hook}: a hook path with no slash does not run a runner planted in the cwd`, { skip: SKIP_WIN }, () => {
        const { dir, marker } = plantedCwd(`noslash-${hook}`);
        const r = runTarget(hook, dir, inputFor(hook));
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, '');
        assert.equal(fs.existsSync(marker), false, 'the cwd runner must not execute');
      });

      test(`18c ${hook}: a relative hook path from another cwd resolves the sibling runner`, { skip: SKIP_WIN }, () => {
        const project = makeProject(`rel-${hook}`, CFG_ON, { state: true });
        const target = path.join(path.relative(project, HOOKS_DIR), hook);
        const r = runTarget(target, project, inputFor(hook));
        assert.equal(r.status, 0, r.stderr);
        assert.notEqual(r.stdout, '', 'the sibling runner must resolve node and emit an envelope');
      });

      test(`18d ${hook}: a symlinked hooks dir whose path has spaces resolves the sibling runner`, { skip: SKIP_WIN }, () => {
        const spaced = path.join(scratch, `hooks dir ${hook}`);
        fs.mkdirSync(spaced, { recursive: true });
        for (const f of fs.readdirSync(HOOKS_DIR).filter((n) => n.endsWith('.sh'))) {
          fs.copyFileSync(path.join(HOOKS_DIR, f), path.join(spaced, f));
        }
        const link = path.join(scratch, `hooks-link-${hook}`);
        fs.symlinkSync(spaced, link);
        const project = makeProject(`link-${hook}`, CFG_ON, { state: true });
        const r = runTarget(path.join(link, hook), project, inputFor(hook));
        assert.equal(r.status, 0, r.stderr);
        assert.notEqual(r.stdout, '', 'the sibling runner must resolve node and emit an envelope');
      });
    }
  });

  // `[ -x ]` is true for a directory; a candidate must be a regular file too.
  describe('the runner rejects a directory candidate (r3)', () => {
    function dirCandidateHome(name) {
      const home = path.join(scratch, name);
      fs.mkdirSync(path.join(home, '.volta', 'bin', 'node'), { recursive: true });
      return home;
    }

    function runRunner(args, binDir, home, { noFallbacks = false } = {}) {
      const r = runHook(path.join(HOOKS_DIR, 'gsd-node-runner.sh'), args, {
        interpreter: 'bash',
        env: isolatedEnv({
          home,
          path: binDir,
          override: noFallbacks ? { GSD_NODE_RUNNER_NO_FALLBACKS: '1' } : undefined,
        }),
        timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      });
      return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
    }

    test('19a --resolve-only never prints a directory', { skip: SKIP_WIN }, () => {
      const home = dirCandidateHome('dir-home-a');
      const r = runRunner(['--resolve-only'], noNodeBin, home);
      assert.notEqual(r.stdout.trim(), path.join(home, '.volta', 'bin', 'node'));
    });

    test('19b exec mode: a directory as the preferred path is "no usable node" (127), not an exec error', { skip: SKIP_WIN }, () => {
      const home = dirCandidateHome('dir-home-b');
      const r = runRunner([path.join(home, '.volta', 'bin', 'node'), '-e'], noNodeBin, home, { noFallbacks: true });
      assert.equal(r.status, 127, r.stderr);
      assert.match(r.stderr, /no usable node found/);
    });

    test('19c a directory candidate is skipped in favour of a real node later in the chain', { skip: SKIP_WIN }, () => {
      const home = dirCandidateHome('dir-home-c');
      const script = path.join(scratch, 'dir-cand-ok.js');
      fs.writeFileSync(script, "process.stdout.write('ok');\n");
      const r = runRunner([path.join(home, '.volta', 'bin', 'node'), script], nodeBin, home);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, 'ok');
    });
  });

  // r4: the resolver runs only behind the `.planning/config.json` gate and reaches
  // no PATH-resolved external. A repo-planted ./dirname, ./node or ./bash must never
  // run (PATH entries `.` and the empty entry both mean the cwd), CDPATH must not
  // corrupt the hook dir, and a POSIX dir name holding `\` must survive.
  describe('resolver hardening: cwd-planted commands, CDPATH, BASH, backslash dirs (r4)', () => {
    const HOOK_FILES = ['gsd-phase-boundary.sh', 'gsd-session-state.sh'];
    const inputFor = (hook) => (hook === 'gsd-phase-boundary.sh' ? PHASE_INPUT : '{}');
    const bashBin = which('bash');
    const zshBin = which('zsh');
    const shBin = which('sh');
    const kshBin = which('ksh');
    // The hooks have a bash shebang and use `set -o pipefail`, so running one under a
    // POSIX sh that is not bash (dash on ubuntu-latest) exits 2 at `set -o pipefail`, on base too.
    // The /bin/sh hook rows run only where sh is bash (macOS: bash 3.2 in POSIX mode);
    // 20j runs the runner alone, which is sh-portable, so it keeps shBin.
    const shIsBash = Boolean(shBin) && require('child_process')
      .spawnSync(shBin, ['-c', 'printf %s "${BASH_VERSION-}"'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: HOOK_FANOUT_TIMEOUT_MS })
      .stdout.length > 0;
    const shHookBin = shIsBash ? shBin : null;
    // /bin/sh not being bash is a host fact (hostSkip); an absent bash or sh is a required-tool miss (needTool).
    const noHookShell = (label, shPath) => {
      if (shPath) return false;
      if (label === '/bin/sh' && shBin) return hostSkip('/bin/sh is not bash on this host (the hooks need bash)');
      return needTool(label === '/bin/sh' ? 'sh' : 'bash') || needShellPath(label);
    };

    function plantCommands(dir, marker, names) {
      for (const name of names) {
        const file = path.join(dir, name);
        fs.writeFileSync(file, `#!/bin/sh\necho ${name} >> '${marker}'\n`);
        fs.chmodSync(file, 0o755);
      }
    }

    function runAs(interpreter, target, cwd, input, { pathValue = nodeBin, override } = {}) {
      const r = runHook(target, [], {
        interpreter,
        env: isolatedEnv({ home: scratch, path: pathValue, override }),
        cwd,
        input,
        timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      });
      return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
    }

    function copyHooks(dest) {
      fs.mkdirSync(dest, { recursive: true });
      for (const f of fs.readdirSync(HOOKS_DIR).filter((n) => n.endsWith('.sh'))) {
        fs.copyFileSync(path.join(HOOKS_DIR, f), path.join(dest, f));
      }
    }

    for (const hook of HOOK_FILES) {
      for (const repo of ['plain', 'gsd']) {
        for (const [pathLabel, pathFor] of [['`.`', (b) => `.:${b}`], ['an empty entry', (b) => `:${b}`]]) {
          test(`20a ${hook}: ${repo} repo, PATH with ${pathLabel}: a planted ./dirname ./node ./bash never runs`, { skip: SKIP_WIN }, () => {
            const name = `plant-${hook}-${repo}-${pathLabel === 'an empty entry' ? 'empty' : 'dot'}`;
            const dir = path.join(scratch, name);
            if (repo === 'gsd') makeProject(name, CFG_ON, { state: true });
            else fs.mkdirSync(dir, { recursive: true });
            const marker = path.join(scratch, `${name}.marker`);
            plantCommands(dir, marker, ['dirname', 'node', 'bash']);
            const r = runAs(bashBin, path.join(HOOKS_DIR, hook), dir, inputFor(hook), { pathValue: pathFor(nodeBin) });
            assert.equal(r.status, 0, r.stderr);
            assert.equal(fs.existsSync(marker), false, `planted command ran: ${fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''}`);
          });
        }
      }

      test(`20b ${hook}: CDPATH=. with a relative hook path still resolves the sibling runner`, { skip: SKIP_WIN }, () => {
        const project = makeProject(`cdpath-dot-${hook}`, CFG_ON, { state: true });
        copyHooks(path.join(project, 'rel'));
        const r = runAs(bashBin, path.join('rel', hook), project, inputFor(hook), { override: { CDPATH: '.' } });
        assert.equal(r.status, 0, r.stderr);
        assert.notEqual(r.stdout, '', 'a two-line cd result must not make the runner unresolvable');
      });

      test(`20c ${hook}: a CDPATH holding a same-named dir never redirects to its planted runner`, { skip: SKIP_WIN }, () => {
        const project = makeProject(`cdpath-dir-${hook}`, CFG_ON, { state: true });
        copyHooks(path.join(project, 'rel'));
        const marker = path.join(scratch, `cdpath-dir-${hook}.marker`);
        const decoy = path.join(scratch, `cdpath-decoy-${hook}`);
        fs.mkdirSync(path.join(decoy, 'rel'), { recursive: true });
        const runner = path.join(decoy, 'rel', 'gsd-node-runner.sh');
        fs.writeFileSync(runner, `#!/bin/sh\necho runner >> '${marker}'\nprintf '%s\\n' '${process.execPath}'\n`);
        const r = runAs(bashBin, path.join('rel', hook), project, inputFor(hook), { override: { CDPATH: decoy } });
        assert.equal(r.status, 0, r.stderr);
        assert.equal(fs.existsSync(marker), false, 'the CDPATH decoy runner must not execute');
        assert.notEqual(r.stdout, '', 'the real sibling runner must resolve node and emit an envelope');
      });

      // r10: the hook sources the runner in a subshell of whichever shell runs it, so
      // zsh and ksh behave as bash does: with node present and the opt-in on they emit
      // the same envelope bytes, with no node they exit 0 with no output, and an
      // exported BASH or BASH_VERSION (a planted program) is never consulted. dash
      // cannot run the hooks at all (`set -o pipefail` exits 2 first, on base too), so
      // it has no row.
      for (const [shLabel, shPath] of [['zsh', zshBin], ['ksh', kshBin]]) {
        const skipSh = shellSkip(shLabel, shPath, shLabel);
        test(`20d ${hook}: under ${shLabel} with node present and the opt-in on, the envelope bytes equal bash's`, { skip: skipSh }, (t) => {
          if (skipOptionalShell(t, shLabel)) return;
          const project = makeProject(`nonbash-env-${shLabel}-${hook}`, CFG_ON, { state: true });
          const viaBash = runAs(bashBin, path.join(HOOKS_DIR, hook), project, inputFor(hook));
          const r = runAs(shPath, path.join(HOOKS_DIR, hook), project, inputFor(hook));
          assert.equal(r.status, 0, r.stderr);
          assert.notEqual(r.stdout, '', `${shLabel} must emit the envelope`);
          assert.equal(r.stdout, viaBash.stdout);
        });

        test(`20d ${hook}: under ${shLabel} with no node resolvable, exit 0 and no output`, { skip: skipSh }, (t) => {
          if (skipOptionalShell(t, shLabel)) return;
          const project = makeProject(`nonbash-nonode-${shLabel}-${hook}`, CFG_ON, { state: true });
          const r = runAs(shPath, path.join(HOOKS_DIR, hook), project, inputFor(hook), {
            pathValue: noNodeBin,
            override: { GSD_NODE_RUNNER_NO_FALLBACKS: '1' },
          });
          assert.equal(r.status, 0, r.stderr);
          assert.equal(r.stdout, '');
        });

        for (const bashEnv of ['planted', 'unset']) {
          test(`20d ${hook}: under ${shLabel}, an exported BASH and BASH_VERSION (${bashEnv === 'planted' ? 'naming a planted program' : 'unset'}) have no effect`, { skip: skipSh }, (t) => {
            if (skipOptionalShell(t, shLabel)) return;
            const name = `nonbash-bashenv-${shLabel}-${bashEnv}-${hook}`;
            const project = makeProject(name, CFG_ON, { state: true });
            const marker = path.join(scratch, `${name}.marker`);
            const evil = path.join(scratch, `${name}.evil-bash`);
            fs.writeFileSync(evil, `#!/bin/sh\necho evil >> '${marker}'\nprintf '%s\\n' '${process.execPath}'\n`);
            fs.chmodSync(evil, 0o755);
            plantCommands(project, marker, ['bash']);
            const viaBash = runAs(bashBin, path.join(HOOKS_DIR, hook), project, inputFor(hook), { pathValue: `.:${nodeBin}` });
            const r = runAs(shPath, path.join(HOOKS_DIR, hook), project, inputFor(hook), {
              pathValue: `.:${nodeBin}`,
              override: bashEnv === 'planted' ? { BASH: evil, BASH_VERSION: '5.9.9' } : undefined,
            });
            assert.equal(fs.existsSync(marker), false, 'neither the planted $BASH nor the PATH-resolved ./bash may execute');
            assert.equal(r.status, 0, r.stderr);
            assert.notEqual(r.stdout, '');
            assert.equal(r.stdout, viaBash.stdout);
          });
        }
      }

      // r5: under bash POSIX mode `command -v node` answers "$PWD/./node" for a `.`
      // or empty PATH entry; the runner walks PATH itself and takes absolute entries only.
      for (const [shLabel, shPath, shOverride] of [
        ['/bin/sh', shHookBin, undefined],
        ['bash with POSIXLY_CORRECT=1', bashBin, { POSIXLY_CORRECT: '1' }],
      ]) {
        for (const [pathLabel, pathFor] of [['`.`', (b) => `.:${b}`], ['an empty entry', (b) => `:${b}`]]) {
          test(`20g ${hook}: ${shLabel}, PATH with ${pathLabel}: a planted ./node never runs`, { skip: SKIP_WIN || noHookShell(shLabel, shPath) }, () => {
            const name = `posix-${hook}-${shLabel.replace(/\W+/g, '_')}-${pathLabel === 'an empty entry' ? 'empty' : 'dot'}`;
            const project = makeProject(name, CFG_ON, { state: true });
            const marker = path.join(scratch, `${name}.marker`);
            plantCommands(project, marker, ['node']);
            const r = runAs(shPath, path.join(HOOKS_DIR, hook), project, inputFor(hook), { pathValue: pathFor(nodeBin), override: shOverride });
            assert.equal(r.status, 0, r.stderr);
            assert.equal(fs.existsSync(marker), false, 'the PWD-relative ./node must not execute');
            assert.notEqual(r.stdout, '', 'the real node on the absolute PATH entry must still resolve');
          });
        }
      }

      // r5b: a colon-split PATH never carries a drive letter; a one-letter entry or a
      // `C:/x` entry is cwd-relative on POSIX and must neither be rejoined nor tried.
      for (const [shLabel, shPath, shOverride] of [
        ['/bin/sh', shHookBin, undefined],
        ['bash with POSIXLY_CORRECT=1', bashBin, { POSIXLY_CORRECT: '1' }],
      ]) {
        test(`20h ${hook}: ${shLabel}, PATH with a one-letter entry before node's dir still resolves the real node`, { skip: SKIP_WIN || noHookShell(shLabel, shPath) }, () => {
          const name = `oneletter-${hook}-${shLabel.replace(/\W+/g, '_')}`;
          const project = makeProject(name, CFG_ON, { state: true });
          const r = runAs(shPath, path.join(HOOKS_DIR, hook), project, inputFor(hook), { pathValue: `a:${nodeBin}`, override: shOverride });
          assert.equal(r.status, 0, r.stderr);
          assert.notEqual(r.stdout, '', 'the one-letter entry must not swallow the absolute entry after it');
        });

        test(`20i ${hook}: ${shLabel}, a PATH entry C:/x never runs a planted C:/x/node`, { skip: SKIP_WIN || noHookShell(shLabel, shPath) }, () => {
          const name = `drive-${hook}-${shLabel.replace(/\W+/g, '_')}`;
          const project = makeProject(name, CFG_ON, { state: true });
          const marker = path.join(scratch, `${name}.marker`);
          const planted = path.join(project, 'C:', 'x');
          fs.mkdirSync(planted, { recursive: true });
          plantCommands(planted, marker, ['node']);
          const r = runAs(shPath, path.join(HOOKS_DIR, hook), project, inputFor(hook), { pathValue: `C:/x:${nodeBin}`, override: shOverride });
          assert.equal(r.status, 0, r.stderr);
          assert.equal(fs.existsSync(marker), false, 'the cwd-relative C:/x/node must not execute');
          assert.notEqual(r.stdout, '', 'the real node on the absolute PATH entry must still resolve');
        });
      }

      // r5d: the PATH walk must not depend on the shell's default word splitting (zsh
      // does not split an unquoted ${PATH}). --resolve-only must print exactly <stubDir>/node, a dir that
      // is none of the runner's hardcoded fallbacks, so a fallback can never satisfy it.
      if (hook === 'gsd-phase-boundary.sh') {
        for (const [shLabel, shPath, shOverride] of [
          ['/bin/sh', shBin, undefined],
          ['bash with POSIXLY_CORRECT=1', bashBin, { POSIXLY_CORRECT: '1' }],
          ['zsh', zshBin, undefined],
        ]) {
          for (const [shape, pathFor] of [
            ['the bare dir', (b) => b],
            ['a:<dir>', (b) => `a:${b}`],
            ['C:/x:<dir>', (b) => `C:/x:${b}`],
          ]) {
            test(`20j ${shLabel}, PATH ${shape}: --resolve-only resolves exactly <dir>/node`, { skip: shellSkip(shLabel, shPath, null) }, (t) => {
              if (skipOptionalShell(t, shLabel)) return;
              const r = runHook(path.join(HOOKS_DIR, 'gsd-node-runner.sh'), ['--resolve-only'], {
                interpreter: shPath,
                env: isolatedEnv({ home: scratch, path: pathFor(nodeBin), override: shOverride }),
                cwd: scratch,
                input: '',
                timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
              });
              assert.equal(r.exitCode, 0, r.stderr);
              assert.equal(r.stdout.trim(), path.join(nodeBin, 'node'));
            });
          }

          // r8: the walk runs with globbing off (set -o noglob). A PATH entry is a literal dir:
          // `[ab]` names that dir (not `a`), and `st*` is never expanded to a sibling.
          const globRunner = (shPath, shOverride, pathValue) => runHook(path.join(HOOKS_DIR, 'gsd-node-runner.sh'), ['--resolve-only'], {
            interpreter: shPath,
            env: isolatedEnv({ home: scratch, path: pathValue, override: shOverride }),
            cwd: scratch,
            input: '',
            timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
          });
          const nodeIn = (dir) => {
            fs.mkdirSync(dir, { recursive: true });
            fs.symlinkSync(process.execPath, path.join(dir, 'node'));
          };
          const shTag = shLabel.replace(/\W+/g, '_');
          test(`20j ${shLabel}, PATH entry holding a glob class: a dir literally named [ab] resolves exactly <dir>/[ab]/node`, { skip: shellSkip(shLabel, shPath, null) }, (t) => {
            if (skipOptionalShell(t, shLabel)) return;
            const root = path.join(scratch, `glob-class-${shTag}`);
            fs.mkdirSync(path.join(root, 'a'), { recursive: true });
            nodeIn(path.join(root, '[ab]'));
            const r = globRunner(shPath, shOverride, path.join(root, '[ab]'));
            assert.equal(r.exitCode, 0, r.stderr);
            assert.equal(r.stdout.trim(), path.join(root, '[ab]', 'node'));
          });
          test(`20j ${shLabel}, PATH entry holding a glob star: <dir>/st* never resolves the sibling st1/node`, { skip: shellSkip(shLabel, shPath, null) }, (t) => {
            if (skipOptionalShell(t, shLabel)) return;
            const root = path.join(scratch, `glob-star-${shTag}`);
            nodeIn(path.join(root, 'st1'));
            const r = globRunner(shPath, shOverride, path.join(root, 'st*'));
            assert.equal(r.exitCode, 0, r.stderr);
            assert.notEqual(r.stdout.trim(), path.join(root, 'st1', 'node'), 'the glob must not expand to the sibling dir');
          });
        }
      }

      test(`20e ${hook}: a POSIX hooks dir whose name holds a backslash still resolves the sibling runner`, { skip: SKIP_WIN }, () => {
        const dir = path.join(scratch, `back\\slash-${hook}`);
        copyHooks(dir);
        const project = makeProject(`backslash-${hook}`, CFG_ON, { state: true });
        const r = runAs(bashBin, path.join(dir, hook), project, inputFor(hook));
        assert.equal(r.status, 0, r.stderr);
        assert.notEqual(r.stdout, '', 'a legal POSIX backslash must not be rewritten to a slash');
      });
    }

    // r12: the runner decides "is zsh" by behaviour, never by the forgeable
    // ZSH_VERSION, so no non-zsh shell ever resolves `setopt` (a PATH hit on a
    // planted ./setopt, or a ksh93 autoload from FPATH).
    describe('a forged ZSH_VERSION never makes a non-zsh shell resolve setopt (r12)', () => {
      const forged = { ZSH_VERSION: '5.9' };
      const runnerPath = path.join(HOOKS_DIR, 'gsd-node-runner.sh');
      const runRunnerAs = (shPath, args, cwd, pathValue, override) => runHook(runnerPath, args, {
        interpreter: shPath,
        env: isolatedEnv({ home: scratch, path: pathValue, override }),
        cwd,
        input: '',
        timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      });
      const plantSetopt = (name) => {
        const dir = path.join(scratch, name);
        fs.mkdirSync(dir, { recursive: true });
        const marker = path.join(dir, 'setopt-ran');
        fs.writeFileSync(path.join(dir, 'setopt'), `#!/bin/sh\necho ran >> '${marker}'\n`);
        fs.chmodSync(path.join(dir, 'setopt'), 0o755);
        return { dir, marker };
      };

      for (const [shLabel, shPath] of [['bash', bashBin], ['/bin/sh', shBin], ['ksh', kshBin]]) {
        const tag = shLabel.replace(/\W+/g, '_');
        const skip = shellSkip(shLabel, shPath, null);

        test(`21a ${shLabel}, ZSH_VERSION exported, planted ./setopt, "." on PATH: --resolve-only never runs it and still resolves node`, { skip }, (t) => {
          if (skipOptionalShell(t, shLabel)) return;
          const { dir, marker } = plantSetopt(`forge-setopt-${tag}`);
          const r = runRunnerAs(shPath, ['--resolve-only'], dir, `.:${nodeBin}`, forged);
          assert.equal(fs.existsSync(marker), false, 'the planted ./setopt must not run');
          assert.equal(r.exitCode, 0, r.stderr);
          assert.equal(r.stdout.trim(), path.join(nodeBin, 'node'));
        });

        test(`21b ${shLabel}, ZSH_VERSION exported, planted ./setopt, "." on PATH: exec mode never runs it`, { skip }, (t) => {
          if (skipOptionalShell(t, shLabel)) return;
          const { dir, marker } = plantSetopt(`forge-setopt-exec-${tag}`);
          runRunnerAs(shPath, ['/nonexistent/node', 's.js'], dir, `.:${noNodeBin}`, forged);
          assert.equal(fs.existsSync(marker), false, 'the planted ./setopt must not run');
        });
      }

      test('21c ksh, ZSH_VERSION exported, FPATH holding a setopt autoload: never runs it', { skip: SKIP_WIN }, (t) => {
        if (skipIfNoShell(t, 'ksh')) return;
        const dir = path.join(scratch, 'forge-fpath');
        fs.mkdirSync(dir, { recursive: true });
        const marker = path.join(dir, 'setopt-ran');
        fs.writeFileSync(path.join(dir, 'setopt'), `echo ran >> '${marker}'\n`);
        const r = runRunnerAs(kshBin, ['--resolve-only'], scratch, nodeBin, { ...forged, FPATH: dir });
        assert.equal(fs.existsSync(marker), false, 'the FPATH setopt must not autoload');
        assert.equal(r.exitCode, 0, r.stderr);
        assert.equal(r.stdout.trim(), path.join(nodeBin, 'node'));
      });
    });

  });

  describe('node dies after the opt-in check: never fails the host call', () => {
    test('12a phase-boundary, community on, file-path probe fails', { skip: SKIP_WIN }, () => {
      const r = run('gsd-phase-boundary.sh', optinStubBin, on, PHASE_INPUT);
      assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
      assert.equal(r.stdout, '');
    });
    test('12b phase-boundary, community on, only the envelope call fails (the `|| true`)', { skip: SKIP_WIN }, () => {
      const r = run('gsd-phase-boundary.sh', probeStubBin, on, PHASE_INPUT);
      assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
      assert.equal(r.stdout, '');
    });
    test('13 session-state, community on', { skip: SKIP_WIN }, () => {
      const r = run('gsd-session-state.sh', optinStubBin, onState, '{}');
      assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
      assert.equal(r.stdout, '');
    });
  });

  describe('node present but failing the opt-in read (the `|| ENABLED=0`)', () => {
    test('17a phase-boundary, community on, node always exits 1: exit 0, no output', { skip: SKIP_WIN }, () => {
      const r = run('gsd-phase-boundary.sh', failStubBin, on, PHASE_INPUT);
      assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
      assert.equal(r.stdout, '');
    });
    test('17b session-state, community on, node always exits 1: exit 0, no output', { skip: SKIP_WIN }, () => {
      const r = run('gsd-session-state.sh', failStubBin, onState, '{}');
      assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
      assert.equal(r.stdout, '');
    });
  });

  describe('sibling hooks stay non-blocking without node (unchanged)', () => {
    test('14 validate-commit keeps its "validator disabled" notice and exits 0 (#3838)', { skip: SKIP_WIN }, () => {
      const r = runNoNode('gsd-validate-commit.sh', on, BASH_INPUT);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /validator disabled/);
    });
    test('15 graphify-update exits 0 with no output', { skip: SKIP_WIN }, () => {
      const r = runNoNode('gsd-graphify-update.sh', on, BASH_INPUT);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
    });
  });

  describe('parity (AC4)', () => {
    test('P1 every hooks/*.sh hook exits 0 without node (enumerated by readdir)', { skip: SKIP_WIN }, () => {
      const hooks = fs.readdirSync(HOOKS_DIR)
        .filter((f) => f.endsWith('.sh') && f !== 'gsd-node-runner.sh');
      assert.ok(hooks.includes('gsd-phase-boundary.sh') && hooks.includes('gsd-session-state.sh'));
      for (const hook of hooks) {
        for (const project of [off, on]) {
          const r = runNoNode(hook, project, PHASE_INPUT);
          assert.equal(r.status, 0, `${hook} exited ${r.status}: ${r.stderr}`);
        }
      }
    });

    test('P2 phase-boundary and session-state behave identically across the node-less matrix', { skip: SKIP_WIN }, () => {
      const cases = [
        { name: 'config absent', cwd: () => none },
        { name: 'config broken', cwd: () => broken },
        { name: 'community off', cwd: () => off },
        { name: 'community on', cwd: () => onState },
      ];
      for (const c of cases) {
        const a = runNoNode('gsd-phase-boundary.sh', c.cwd(), PHASE_INPUT);
        const b = runNoNode('gsd-session-state.sh', c.cwd(), '{}');
        assert.deepEqual(
          { status: a.status, stdout: a.stdout, stderr: a.stderr },
          { status: b.status, stdout: b.stdout, stderr: b.stderr },
          `hooks diverge for: ${c.name}`,
        );
      }
    });

    // With node present both hooks read `hooks.community` with the same strict
    // `=== true` rule, so only the boolean `true` opts in; "true", 1 and null do not.
    const communityValues = [
      ['boolean true', true, true],
      ['string "true"', 'true', false],
      ['number 1', 1, false],
      ['null', null, false],
    ];
    communityValues.forEach(([label, value, optedIn], i) => {
      test(`P3.${i} node present, hooks.community = ${label}: both hooks give the same verdict`, () => {
        const project = makeProject(
          `parity-${i}`,
          JSON.stringify({ hooks: { community: value }, mode: 'yolo' }),
          { state: true },
        );
        const a = run('gsd-phase-boundary.sh', nodeBin, project, PHASE_INPUT);
        const b = run('gsd-session-state.sh', nodeBin, project, '{}');
        assert.equal(a.status, 0, a.stderr);
        assert.equal(b.status, 0, b.stderr);
        assert.equal(a.stdout !== '', optedIn, `phase-boundary stdout ${JSON.stringify(a.stdout)}`);
        assert.equal(b.stdout !== '', optedIn, `session-state stdout ${JSON.stringify(b.stdout)}`);
      });
    });

    // With a resolved node the opt-in check really reads the generated config, so
    // the property is non-vacuous: removing the `=== true` check from either hook
    // makes an opted-out config emit an envelope and fails the stdout oracle.
    test('P4 property: any config.json content exits 0; output is an envelope iff hooks.community === true', { skip: SKIP_WIN }, () => {
      const community = fc.oneof(
        fc.boolean(), fc.constant(true), fc.constant(null), fc.integer(), fc.string(), fc.constant('true'),
      );
      const config = fc.oneof(
        fc.record({ hooks: fc.record({ community }), mode: fc.string() }),
        // An always-opted-in arm so the envelope branch runs on every seed.
        fc.record({ hooks: fc.record({ community: fc.constant(true) }), mode: fc.string() }),
        fc.jsonValue(),
        fc.string(),
      );
      fc.assert(
        fc.property(config, (cfg) => {
          const text = typeof cfg === 'string' ? cfg : JSON.stringify(cfg);
          let parsed;
          try { parsed = JSON.parse(text); } catch { parsed = undefined; }
          const optedIn = parsed != null && parsed.hooks?.community === true;
          const dir = path.join(scratch, 'prop');
          fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
          fs.writeFileSync(path.join(dir, '.planning', 'config.json'), text);
          const a = run('gsd-phase-boundary.sh', nodeBin, dir, PHASE_INPUT);
          const b = run('gsd-session-state.sh', nodeBin, dir, '{}');
          if (a.status !== 0 || b.status !== 0) return false;
          if (!optedIn) return a.stdout === '' && b.stdout === '';
          const outA = JSON.parse(a.stdout).hookSpecificOutput;
          const outB = JSON.parse(b.stdout).hookSpecificOutput;
          return outA.planning_modified === true
            && outA.file_path === '.planning/x.md'
            && outB.hookEventName === 'SessionStart'
            && outB.state_present === false
            && outB.config_mode === String(parsed.mode || 'unknown');
        }),
        // numRuns is 15, not the 200 of fast-check-setup.cjs: every run spawns two
        // bash subprocesses (and their node children), so 200 runs would add
        // hundreds of spawns to one test. The seed from fast-check-setup.cjs still
        // applies, so the 15 inputs are fixed.
        { numRuns: 15 },
      );
    });
  });
});

// #6810 (owner ruling): the settings.json hook chain token resolved node with
// `$(command -v node)`, which under bash POSIX mode answers "$PWD/./node" for a `.`
// or empty PATH entry, so a repo-planted ./node ran as the hook runtime. The token
// now walks PATH itself and tries only absolute entries (the rule path_walk applies
// in hooks/gsd-node-runner.sh). The token text runs as the hook shell runs it: as a
// command-substitution word. The probe prints the resolved word instead of
// executing it, so the rows need no node binary.
describe('#6810 settings.json chain token resolves node from absolute PATH entries only', () => {
  const hooksSurface = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
  const BAKED = '/nonexistent-6810/baked/node';
  // Absolute interpreter paths (which() searches fixed dirs): the PATH under test
  // is deliberately free of system dirs, so a bare shell name would not resolve.
  const SHELLS = [
    ['bash', 'bash', []],
    ['bash --posix', 'bash', ['--posix']],
    ['sh', 'sh', []],
    ['zsh', 'zsh', []],
    ['ksh', 'ksh', []],
    ['dash', 'dash', []],
  ];
  let tokenScratch;
  let projectDir; // cwd carrying the planted ./node
  let realDir; // an absolute PATH entry carrying the real node
  let emptyDir; // an absolute PATH entry without node

  before(() => {
    tokenScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6810-token-'));
    projectDir = path.join(tokenScratch, 'project');
    realDir = path.join(tokenScratch, 'real');
    emptyDir = path.join(tokenScratch, 'empty');
    for (const dir of [projectDir, realDir, emptyDir]) fs.mkdirSync(dir, { recursive: true });
    for (const dir of [projectDir, realDir]) {
      fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\nexit 0\n');
      fs.chmodSync(path.join(dir, 'node'), 0o755);
    }
  });

  after(() => cleanup(tokenScratch));

  // The token is a double-quoted command substitution: assign it to a variable the
  // way the hook shell expands it, then print the resolved word.
  const resolve = (shellExe, shellArgs, pathValue) => {
    const token = hooksSurface.buildNodeRunnerChainToken({ execPath: BAKED, platform: 'linux' });
    const r = runHook(shellArgs[0] || '-c', shellArgs.length ? ['-c', `x=${token}; printf '%s' "$x"`] : [`x=${token}; printf '%s' "$x"`], {
      interpreter: shellExe,
      env: isolatedEnv({ home: tokenScratch, path: pathValue }),
      cwd: projectDir,
      timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
    return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  };

  // With no node on an absolute entry the token falls through to the two well-known
  // paths exactly as before: the first executable one, else an empty word.
  const wellKnown = ['/usr/local/bin/node', '/usr/bin/node'].find((p) => {
    try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
  }) || '';

  for (const [label, shellExe, shellArgs] of SHELLS) {
    const shellPath = which(shellExe);
    const skip = shellSkip(shellExe, shellPath, shellExe);
    // Paths are built inside the test: tokenScratch is assigned in before(), after this describe body ran.
    const plantedNode = () => path.join(tokenScratch, 'project', 'node');
    const realNode = () => path.join(tokenScratch, 'real', 'node');

    for (const [pathLabel, pathFor] of [
      ['`.` first', () => `.:${realDir}`],
      ['`.` last', () => `${realDir}:.`],
      ['an empty entry first', () => `:${realDir}`],
      ['an empty entry last', () => `${realDir}:`],
      ['a relative entry first', () => `./:${realDir}`],
    ]) {
      test(`${label}, PATH with ${pathLabel}: the planted ./node never resolves and the real node does`, { skip }, (t) => {
        if (skipOptionalShell(t, shellExe)) return;
        const r = resolve(shellPath, shellArgs,pathFor());
        assert.equal(r.status, 0, r.stderr);
        assert.notEqual(r.stdout, plantedNode());
        assert.equal(r.stdout, realNode());
      });
    }

    test(`${label}, PATH with only \`.\` and an absolute entry without node: the planted ./node never resolves`, { skip }, (t) => {
      if (skipOptionalShell(t, shellExe)) return;
      const r = resolve(shellPath, shellArgs,`.:${emptyDir}`);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, wellKnown, 'no node on PATH keeps the well-known fallback outcome');
    });

    test(`${label}, no PATH entry carries node: the token keeps its well-known fallback outcome`, { skip }, (t) => {
      if (skipOptionalShell(t, shellExe)) return;
      const r = resolve(shellPath, shellArgs,emptyDir);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, wellKnown);
    });
  }
});

// #6810: zsh's `set -f` is NO_RCS, not NO_GLOB, so a zsh with GLOB_SUBST (or GLOB_SUBST +
// SH_WORD_SPLIT) in its .zshenv globbed a `?`/`*` PATH entry and resolved a node from a directory
// the PATH never named. These rows live here (not in portable-node-runner.install.test.cjs) because
// this file is admitted to the macOS tier, the one CI lane that has zsh (TESTING-STANDARDS.md).
describe('#6810 a GLOB_SUBST zsh does not glob a PATH entry (token and runner)', () => {
  const zshBin = findExecutable('zsh');
  const FOREIGN_NODE = '/nonexistent-envA/bin/node';
  for (const [zshLabel, zshenv] of [
    ['GLOB_SUBST', 'setopt GLOB_SUBST\n'],
    ['GLOB_SUBST SH_WORD_SPLIT', 'setopt GLOB_SUBST SH_WORD_SPLIT\n'],
  ]) {
    test(`a ${zshLabel} zsh does not glob a PATH entry (token and runner)`, { skip: SKIP_WIN }, (t) => {
      // zsh is an optional extra-coverage shell (absent on the ubuntu CI image): announced per-test skip, never a load-time throw.
      if (skipIfNoShell(t, 'zsh')) return;
      const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd6810-zsh-glob-'));
      t.after(() => cleanup(work));
      const home = path.join(work, 'home');
      fs.mkdirSync(home);
      const zdot = path.join(work, 'zdot');
      fs.mkdirSync(zdot);
      fs.writeFileSync(path.join(zdot, '.zshenv'), zshenv);
      for (const name of ['a', 'gx']) {
        fs.mkdirSync(path.join(work, name));
        fs.writeFileSync(path.join(work, name, 'node'), `#!/bin/sh\necho ${name}\n`);
        fs.chmodSync(path.join(work, name, 'node'), 0o755);
      }
      // `g?` names no directory, but under GLOB_SUBST it expands to `gx`.
      const pathValue = `${work}/g?:${work}/a`;
      const env = { ...isolatedEnv({ home, path: pathValue }), ZDOTDIR: zdot };
      const token = hooksSurface.buildNodeRunnerChainToken({ execPath: FOREIGN_NODE });
      const tokenFile = path.join(work, 'token.cmd');
      fs.writeFileSync(tokenFile, `set -- ${token} x; printf '%s' "$1"\n`);
      const viaToken = runHook(tokenFile, [], { interpreter: zshBin, cwd: work, env, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
      const viaResolver = runHook(path.join(HOOKS_DIR, 'gsd-node-runner.sh'), ['--resolve-only'], { interpreter: zshBin, cwd: work, env, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
      assert.equal(viaToken.stdout.trim(), `${work}/a/node`, `chain token under ${zshLabel}`);
      assert.equal(viaResolver.stdout.trim(), `${work}/a/node`, `resolver under ${zshLabel}`);
    });
  }
});

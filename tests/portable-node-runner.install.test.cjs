const { describe, test, before } = require('node:test');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode, runHook } = require('./helpers/process-seam.cjs');
const { isolatedEnv, homePair, setEnvForTest } = require('./helpers/isolated-env.cjs');
const { BUILD_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { runMinimalInstall } = require('./helpers/install-shared.cjs');
const { ensureHooksDist } = require('./helpers/hooks-dist.cjs');
const fc = require('./helpers/fast-check-setup.cjs');

const hooksSurface = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
const { NODE_CHAIN_HEAD, NODE_CHAIN_TAIL } = require('../gsd-core/bin/lib/gsd-hook-call.cjs');
const projection = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { HOOKS_TO_COPY } = require('../scripts/build-hooks.js');

const REPO_ROOT = path.join(__dirname, '..');
const RESOLVER_HOOK = 'gsd-node-runner.sh';
const FOREIGN_NODE = '/nonexistent-envA/bin/node';
const STUB_HOOK_BODY = ['#!/usr/bin/env node', 'process.stdout.write("hook-ran-ok");', ''].join('\n');
const MANAGED_JS_HOOKS = [
  'gsd-check-update.js',
  'gsd-config-reload.js',
  'gsd-statusline.js',
  'gsd-context-monitor.js',
  'gsd-prompt-guard.js',
  'gsd-read-guard.js',
  'gsd-read-injection-scanner.js',
  'gsd-update-banner.js',
  'gsd-workflow-guard.js',
];
const GUARD_HOOKS = [
  'gsd-write-guard.js',
  'gsd-agent-isolation-guard.js',
  'gsd-worktree-path-guard.js',
  'gsd-secret-read-guard.js',
];

// Every quoted absolute-node token (POSIX-form as emitted, .exe for win32
// projections) becomes the foreign environment's nonexistent path — the exact
// string a shared config root holds in environment B.
function foreignizeNodeTokens(command) {
  return command.replace(/"(\/[^"]*\/node(\.exe)?)"/g, `"${FOREIGN_NODE}"`);
}

function isAbsoluteNodeTokenQuoted(token) {
  return /^"(\/[^"]*\/node(\.exe)?)?"$/.test(token);
}

function makeHookTree(t, homeDirName) {
  const home = createTempDir(homeDirName);
  const configDir = path.join(home, '.claude');
  fs.mkdirSync(path.join(configDir, 'hooks'), { recursive: true });
  for (const hook of [...MANAGED_JS_HOOKS, ...GUARD_HOOKS]) {
    fs.writeFileSync(path.join(configDir, 'hooks', hook), STUB_HOOK_BODY);
  }
  fs.writeFileSync(path.join(configDir, 'hooks', 'gsd-session-state.sh'), '#!/bin/sh\nexit 0\n');
  const repoResolver = path.join(REPO_ROOT, 'hooks', RESOLVER_HOOK);
  if (fs.existsSync(repoResolver)) {
    fs.copyFileSync(repoResolver, path.join(configDir, 'hooks', RESOLVER_HOOK));
  }
  t.after(() => cleanup(home));
  return { home, configDir };
}

function withHomeAndGsdHome(t, home) {
  // #5017: the defaults store root follows HOME
  setEnvForTest(t, { ...homePair(home), GSD_HOME: home });
}

function makeNodeStub(t, label) {
  const dir = createTempDir(`gsd3662-stub-${label}`);
  const stubPath = path.join(dir, 'node');
  fs.writeFileSync(stubPath, ['#!/bin/sh', `echo "STUB-NODE:$1"`, ''].join('\n'));
  fs.chmodSync(stubPath, 0o755);
  t.after(() => cleanup(dir));
  return stubPath;
}

function posixRealNodeDir() {
  return process.execPath.replace(/\\/g, '/').replace(/\/[^/]*$/, '');
}

function writeCommandFile(t, command, name) {
  const file = path.join(createTempDir('gsd3662-cmd'), `${name}.cmd`);
  fs.writeFileSync(file, command + '\n');
  t.after(() => cleanup(path.dirname(file)));
  return file;
}

// Local class departure (CONTRIBUTING "Class-norm timeouts"): each execution
// row spans a bash spawn + a node child against a tiny script; 20s absorbs
// cold CI-runner startup for both without approaching the 600s ceiling. The
// existing classes (PROBE/GIT/BUILD/INSTALL) each describe a single-process
// shape, not this bash+node pair.
const RUN_TIMEOUT_MS = 20000;

// POSIX-sh execution semantics (the emitted command grammar) are proven on the
// POSIX lanes; win32 lanes prove the structural projection (see the win32
// describe below) — Git Bash availability is not guaranteed on every runner.
function skipOnWin32(t, reason) {
  if (process.platform === 'win32') {
    t.skip(reason);
    return true;
  }
  return false;
}

describe('#3662 runtime-resolving managed hook runners', () => {
  describe('emitted commands resolve node at run time (criteria 1+2)', () => {
    test('portable hook command resolves node when baked path is absent', (t) => {
      if (skipOnWin32(t, 'POSIX sh execution lane; win32 structural coverage below')) return;
      const { home, configDir } = makeHookTree(t, 'portable-run');
      withHomeAndGsdHome(t, home);
      const emitted = hooksSurface.buildHookCommand(configDir, 'gsd-statusline.js', {
        portableHooks: true,
        runtime: 'claude',
      });
      assert.ok(typeof emitted === 'string' && emitted.length > 0);
      const foreign = foreignizeNodeTokens(emitted);
      const file = writeCommandFile(t, foreign, 'portable');
      const result = runHook(file, [], {
        interpreter: 'bash',
        cwd: home,
        env: isolatedEnv({ home, path: `${posixRealNodeDir()}:/usr/bin:/bin` }),
        timeoutMs: RUN_TIMEOUT_MS,
      });
      assert.equal(result.exitCode, 0, `command: ${foreign}\nstderr: ${result.stderr}`);
      assert.equal(result.stdout, 'hook-ran-ok');
    });

    test('plain hook command resolves node when baked path is absent', (t) => {
      if (skipOnWin32(t, 'POSIX sh execution lane; win32 structural coverage below')) return;
      const { home, configDir } = makeHookTree(t, 'plain-run');
      withHomeAndGsdHome(t, home);
      const emitted = hooksSurface.buildHookCommand(configDir, 'gsd-statusline.js', {
        runtime: 'claude',
      });
      assert.ok(typeof emitted === 'string' && emitted.length > 0);
      const foreign = foreignizeNodeTokens(emitted);
      const file = writeCommandFile(t, foreign, 'plain');
      const result = runHook(file, [], {
        interpreter: 'bash',
        cwd: home,
        env: isolatedEnv({ home, path: `${posixRealNodeDir()}:/usr/bin:/bin` }),
        timeoutMs: RUN_TIMEOUT_MS,
      });
      assert.equal(result.exitCode, 0, `command: ${foreign}\nstderr: ${result.stderr}`);
      assert.equal(result.stdout, 'hook-ran-ok');
    });

    test('chain prefers the baked absolute runner first', (t) => {
      if (skipOnWin32(t, 'POSIX sh execution lane; win32 structural coverage below')) return;
      const { home, configDir } = makeHookTree(t, 'chain-order');
      withHomeAndGsdHome(t, home);
      const stub = makeNodeStub(t, 'chain-order');
      const emitted = hooksSurface.buildHookCommand(configDir, 'gsd-statusline.js', {
        runtime: 'claude',
        execPath: stub,
      });
      assert.ok(typeof emitted === 'string', `no command emitted: ${emitted}`);
      const file = writeCommandFile(t, emitted, 'chain-order');
      const result = runHook(file, [], {
        interpreter: 'bash',
        cwd: home,
        env: isolatedEnv({ home, path: `${posixRealNodeDir()}:/usr/bin:/bin` }),
        timeoutMs: RUN_TIMEOUT_MS,
      });
      assert.equal(result.exitCode, 0, `command: ${emitted}\nstderr: ${result.stderr}`);
      assert.match(result.stdout, /^STUB-NODE:\S+gsd-statusline\.js/);
    });

    test('resolver prefers its first argument', (t) => {
      if (skipOnWin32(t, 'POSIX sh execution lane; win32 structural coverage below')) return;
      const { home, configDir } = makeHookTree(t, 'resolver-order');
      withHomeAndGsdHome(t, home);
      const stub = makeNodeStub(t, 'resolver-order');
      const emitted = hooksSurface.buildHookCommand(configDir, 'gsd-statusline.js', {
        portableHooks: true,
        runtime: 'claude',
        execPath: stub,
      });
      assert.ok(typeof emitted === 'string', `no command emitted: ${emitted}`);
      const file = writeCommandFile(t, emitted, 'resolver-order');
      const result = runHook(file, [], {
        interpreter: 'bash',
        cwd: home,
        env: isolatedEnv({ home, path: `${posixRealNodeDir()}:/usr/bin:/bin` }),
        timeoutMs: RUN_TIMEOUT_MS,
      });
      assert.equal(result.exitCode, 0, `command: ${emitted}\nstderr: ${result.stderr}`);
      assert.match(result.stdout, /^STUB-NODE:\S+gsd-statusline\.js/);
    });

    test('chain resolves with the real execPath under a minimal PATH', (t) => {
      if (skipOnWin32(t, 'POSIX sh execution lane; win32 structural coverage below')) return;
      const { home, configDir } = makeHookTree(t, 'minimal-path');
      withHomeAndGsdHome(t, home);
      const emitted = hooksSurface.buildHookCommand(configDir, 'gsd-statusline.js', {
        runtime: 'claude',
      });
      assert.ok(typeof emitted === 'string');
      const file = writeCommandFile(t, emitted, 'minimal-path');
      const result = runHook(file, [], {
        interpreter: 'bash',
        cwd: home,
        env: isolatedEnv({ home, path: '/usr/bin:/bin' }),
        timeoutMs: RUN_TIMEOUT_MS,
      });
      assert.equal(result.exitCode, 0, `command: ${emitted}\nstderr: ${result.stderr}`);
      assert.equal(result.stdout, 'hook-ran-ok');
    });

    test('no bare node token in any emitted hook command', (t) => {
      const { home, configDir } = makeHookTree(t, 'bare-node');
      withHomeAndGsdHome(t, home);
      for (const hook of MANAGED_JS_HOOKS) {
        for (const portableHooks of [false, true]) {
          const emitted = hooksSurface.buildHookCommand(configDir, hook, {
            portableHooks,
            runtime: 'claude',
          });
          assert.ok(typeof emitted === 'string', `${hook} (portable=${portableHooks}) emitted nothing`);
          assert.ok(
            // The PowerShell runner (win32) names `node` as a Get-Command argument, not a bare launch token.
            !/(^|\s)["']?node["']?(\s|$)/.test(emitted.replace('Get-Command node ', 'Get-Command ')),
            `${hook} (portable=${portableHooks}) carries a bare node token: ${emitted}`,
          );
        }
      }
    });

    test('every managed js hook emits a resolving runner', (t) => {
      const { home, configDir } = makeHookTree(t, 'all-managed');
      withHomeAndGsdHome(t, home);
      for (const hook of MANAGED_JS_HOOKS) {
        const plain = hooksSurface.buildHookCommand(configDir, hook, { runtime: 'claude' });
        // #5850: Windows always gets the PowerShell runner; POSIX hosts the chain.
        const plainPrefix = process.platform === 'win32' ? '& ((@(' : '"$(for n in ';
        assert.ok(
          typeof plain === 'string' && plain.startsWith(plainPrefix),
          `${hook} plain runner is not the resolving runner: ${plain}`,
        );
        const portable = hooksSurface.buildHookCommand(configDir, hook, {
          portableHooks: true,
          runtime: 'claude',
        });
        assert.ok(
          typeof portable === 'string' && portable.includes(RESOLVER_HOOK),
          `${hook} portable command does not route through the resolver: ${portable}`,
        );
      }
    });
  });

  describe('update convergence — the mixed state cannot persist (criterion 3)', () => {
    function settingsWith(entries) {
      return {
        hooks: {
          PreToolUse: [
            {
              matcher: 'Write',
              hooks: entries.map((command) => ({ type: 'command', command })),
            },
          ],
        },
      };
    }

    test('update converges the mixed-state foreign runners from the issue', () => {
      const settings = settingsWith([
        `"${FOREIGN_NODE}" "/home/u/.claude/hooks/gsd-write-guard.js"`,
        `"/usr/bin/node" "/home/u/.claude/hooks/gsd-read-guard.js"`,
      ]);
      const changed = hooksSurface.rewriteLegacyManagedNodeHookCommands(
        settings,
        hooksSurface.buildNodeRunnerChainToken(),
        { platform: 'darwin', runtime: 'claude' },
      );
      assert.equal(changed, true, 'rewriter reported no change over a mixed-state install');
      for (const entry of settings.hooks.PreToolUse[0].hooks) {
        assert.ok(
          entry.command.startsWith('"$(for n in '),
          `entry not converged to the resolve chain: ${entry.command}`,
        );
        assert.ok(
          !isAbsoluteNodeTokenQuoted(entry.command.split(' ')[0] || ''),
          `absolute runner survived: ${entry.command}`,
        );
      }
    });

    test('rewriter converges the three guard hooks', () => {
      const settings = settingsWith(
        GUARD_HOOKS.map((hook) => `"${FOREIGN_NODE}" "/home/u/.claude/hooks/${hook}"`),
      );
      const changed = hooksSurface.rewriteLegacyManagedNodeHookCommands(
        settings,
        hooksSurface.buildNodeRunnerChainToken(),
        { platform: 'darwin', runtime: 'claude' },
      );
      assert.equal(changed, true);
      for (const entry of settings.hooks.PreToolUse[0].hooks) {
        assert.ok(
          entry.command.startsWith('"$(for n in '),
          `guard entry not converged: ${entry.command}`,
        );
      }
    });

    test('user and args-form entries are never rewritten', () => {
      const userCommand = `"/usr/bin/node" "/home/u/own-tools/not-gsd.js"`;
      const argsFormCommand = `"${FOREIGN_NODE}" "/home/u/.claude/hooks/gsd-statusline.js"`;
      const settings = {
        hooks: {
          PreToolUse: [
            {
              matcher: 'Write',
              hooks: [
                { type: 'command', command: userCommand },
                { type: 'command', command: argsFormCommand, args: ['extra'] },
              ],
            },
          ],
        },
      };
      hooksSurface.rewriteLegacyManagedNodeHookCommands(settings, hooksSurface.buildNodeRunnerChainToken(), {
        platform: 'darwin',
        runtime: 'claude',
      });
      assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, userCommand);
      assert.equal(settings.hooks.PreToolUse[0].hooks[1].command, argsFormCommand);
    });

    test('unmanaged basenames are not converged', () => {
      const command = `"${FOREIGN_NODE}" "/home/u/.claude/hooks/my-own-hook.js"`;
      const settings = settingsWith([command]);
      const changed = hooksSurface.rewriteLegacyManagedNodeHookCommands(
        settings,
        hooksSurface.buildNodeRunnerChainToken(),
        { platform: 'darwin', runtime: 'claude' },
      );
      assert.equal(changed, false);
      assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, command);
    });

    test('legacy bare-node entries are still converged', () => {
      const settings = settingsWith([`node "/home/u/.claude/hooks/gsd-statusline.js"`]);
      const changed = hooksSurface.rewriteLegacyManagedNodeHookCommands(
        settings,
        hooksSurface.buildNodeRunnerChainToken(),
        { platform: 'darwin', runtime: 'claude' },
      );
      assert.equal(changed, true);
      assert.ok(
        settings.hooks.PreToolUse[0].hooks[0].command.startsWith('"$(for n in '),
        `bare-node entry not converged: ${settings.hooks.PreToolUse[0].hooks[0].command}`,
      );
    });

    test('rewriter is idempotent and leaves resolving shapes alone', () => {
      const chainCommand = `${hooksSurface.buildNodeRunnerChainToken({ execPath: FOREIGN_NODE })} "/home/u/.claude/hooks/gsd-statusline.js"`;
      const resolverCommand = `bash "/home/u/.claude/hooks/${RESOLVER_HOOK}" "${FOREIGN_NODE}" "/home/u/.claude/hooks/gsd-statusline.js"`;
      const settings = settingsWith([chainCommand, resolverCommand]);
      const changed = hooksSurface.rewriteLegacyManagedNodeHookCommands(
        settings,
        hooksSurface.buildNodeRunnerChainToken(),
        { platform: 'darwin', runtime: 'claude' },
      );
      assert.equal(changed, false, 'already-resolving entries were churned');
      assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, chainCommand);
      assert.equal(settings.hooks.PreToolUse[0].hooks[1].command, resolverCommand);
    });
  });

  describe('resolver script (hooks/gsd-node-runner.sh)', () => {
    test('installer stages the node resolver script', () => {
      const repoResolver = path.join(REPO_ROOT, 'hooks', RESOLVER_HOOK);
      assert.ok(fs.existsSync(repoResolver), `${RESOLVER_HOOK} missing from hooks/`);
      assert.ok(
        HOOKS_TO_COPY.includes(RESOLVER_HOOK),
        `${RESOLVER_HOOK} missing from HOOKS_TO_COPY (build-hooks.js)`,
      );
      const build = runNode([path.join(REPO_ROOT, 'scripts', 'build-hooks.js')], {
        timeoutMs: BUILD_TIMEOUT_MS,
      });
      assert.equal(build.exitCode, 0, `build-hooks failed: ${build.stderr}`);
      assert.ok(
        fs.existsSync(path.join(REPO_ROOT, 'hooks', 'dist', RESOLVER_HOOK)),
        `${RESOLVER_HOOK} not copied to hooks/dist/`,
      );
    });

    test('resolver fails visibly when no node can be found', (t) => {
      if (skipOnWin32(t, 'POSIX sh execution lane')) return;
      const { home, configDir } = makeHookTree(t, 'resolver-none');
      const resolver = path.join(configDir, 'hooks', RESOLVER_HOOK);
      assert.ok(fs.existsSync(resolver), 'resolver not staged into fixture');
      const emptyBin = createTempDir('gsd3662-emptybin');
      t.after(() => cleanup(emptyBin));
      const result = runHook(resolver, [FOREIGN_NODE, path.join(configDir, 'hooks', 'gsd-statusline.js')], {
        interpreter: 'bash',
        cwd: home,
        env: isolatedEnv({
          home,
          path: `${emptyBin}:/usr/bin:/bin`,
          override: { GSD_NODE_RUNNER_NO_FALLBACKS: '1' },
        }),
        timeoutMs: RUN_TIMEOUT_MS,
      });
      assert.notEqual(result.exitCode, 0, 'resolver silently succeeded with no node anywhere');
      assert.ok(result.stderr.length > 0, 'resolver produced no stderr diagnostic');
      assert.ok(!/\bnode\b\s+\S*gsd-statusline/.test(result.stderr + result.stdout), 'resolver leaked a bare-node invocation');
    });
  });

  describe('unchanged surfaces (criterion 5)', () => {
    test('sh hook commands are unchanged', (t) => {
      const { home, configDir } = makeHookTree(t, 'sh-pins');
      withHomeAndGsdHome(t, home);
      const plain = hooksSurface.buildHookCommand(configDir, 'gsd-session-state.sh', {
        runtime: 'claude',
      });
      // The pre-#3662 .sh shapes, byte for byte: claude-on-win32 omits the
      // bash runner entirely (shellHookOmitsBashRunner, #580/#3393) and emits
      // the bare script token; POSIX prefixes resolveBashRunner's answer.
      const bareSh = process.platform === 'win32';
      const shRunner = hooksSurface.resolveBashRunner({ platform: process.platform }) || 'bash';
      const plainScript = JSON.stringify(path.join(configDir, 'hooks', 'gsd-session-state.sh').replace(/\\/g, '/'));
      assert.equal(plain, bareSh ? plainScript : `${shRunner} ${plainScript}`);
      const portable = hooksSurface.buildHookCommand(configDir, 'gsd-session-state.sh', {
        portableHooks: true,
        runtime: 'claude',
      });
      assert.equal(portable, bareSh ? '"$HOME/.claude/hooks/gsd-session-state.sh"' : `${shRunner} "$HOME/.claude/hooks/gsd-session-state.sh"`);
    });

    test('chain embeds shell-hostile baked paths safely', (t) => {
      if (skipOnWin32(t, 'POSIX sh execution lane')) return;
      const { home, configDir } = makeHookTree(t, 'hostile-path');
      withHomeAndGsdHome(t, home);
      const hostileDir = createTempDir('gsd3662-hostile');
      const weird = path.join(hostileDir, 'sp ace$dollar');
      fs.mkdirSync(weird, { recursive: true });
      t.after(() => cleanup(hostileDir));
      const stubPath = path.join(weird, 'node');
      fs.writeFileSync(stubPath, ['#!/bin/sh', 'echo "STUB-NODE:$1"', ''].join('\n'));
      fs.chmodSync(stubPath, 0o755);
      const emitted = hooksSurface.buildHookCommand(configDir, 'gsd-statusline.js', {
        runtime: 'claude',
        execPath: stubPath,
      });
      assert.ok(typeof emitted === 'string');
      const file = writeCommandFile(t, emitted, 'hostile');
      const result = runHook(file, [], {
        interpreter: 'bash',
        cwd: home,
        env: isolatedEnv({ home, path: `${posixRealNodeDir()}:/usr/bin:/bin` }),
        timeoutMs: RUN_TIMEOUT_MS,
      });
      assert.equal(result.exitCode, 0, `command: ${emitted}\nstderr: ${result.stderr}`);
      assert.match(result.stdout, /^STUB-NODE:\S*gsd-statusline\.js/, 'script path split or expanded by the shell');
    });

    test('chain stays valid sh when no candidate resolves', (t) => {
      if (skipOnWin32(t, 'POSIX sh execution lane')) return;
      const { home, configDir } = makeHookTree(t, 'sh-valid');
      withHomeAndGsdHome(t, home);
      const emitted = hooksSurface.buildHookCommand(configDir, 'gsd-statusline.js', {
        runtime: 'claude',
        execPath: FOREIGN_NODE,
      });
      assert.ok(typeof emitted === 'string');
      const foreign = foreignizeNodeTokens(emitted);
      const file = writeCommandFile(t, foreign, 'sh-valid');
      const dir = createTempDir('gsd3662-shn');
      const checker = path.join(dir, 'syntax-check.sh');
      fs.writeFileSync(checker, ['#!/bin/sh', 'exec bash -n "$1"', ''].join('\n'));
      fs.chmodSync(checker, 0o755);
      t.after(() => cleanup(dir));
      const result = runHook(checker, [file], {
        interpreter: 'bash',
        env: isolatedEnv({ home, path: '/usr/bin:/bin' }),
        timeoutMs: RUN_TIMEOUT_MS,
      });
      assert.equal(result.exitCode, 0, `bash -n rejected the emitted command (${foreign}): ${result.stderr}`);
    });

    test('win32 projection keeps forward-slash paths in the PowerShell runner (#5850)', () => {
      const emitted = hooksSurface.buildHookCommand('C:\\Users\\u\\.claude', 'gsd-statusline.js', {
        runtime: 'claude',
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
      });
      assert.ok(typeof emitted === 'string', `no command emitted: ${emitted}`);
      assert.ok(emitted.startsWith("& ((@('C:/Program Files/nodejs/node.exe')"), `win32 PowerShell runner shape missing: ${emitted}`);
      assert.ok(!emitted.includes('$(for'), `POSIX chain on win32: ${emitted}`);
      assert.ok(!emitted.includes('\\'), `backslash survived win32 projection: ${emitted}`);
    });
  });

  describe('managed-set parity (RULESET.GENERATIVE-FIX)', () => {
    // #3662: the guard basenames live in TWO parallel surfaces — the runner
    // rewriter's gate (MANAGED_HOOK_BASENAMES_BY_SURFACE, via
    // isManagedHookBasename) and the command recognizer
    // (MANAGED_HOOK_COMMAND_BASENAMES_BY_SURFACE, via isManagedHookCommand —
    // uninstall + settings-migration recognition). The two lists must agree
    // on every JS hook; this row fails the moment one gains a basename the
    // other lacks.
    test('every managed js basename is recognized by both managed sets', () => {
      const projection = require('../gsd-core/bin/lib/shell-command-projection.cjs');
      for (const basename of [...MANAGED_JS_HOOKS, ...GUARD_HOOKS]) {
        const scriptPath = `/home/u/.claude/hooks/${basename}`;
        assert.ok(
          projection.isManagedHookBasename(scriptPath, { surface: 'settings-json' }),
          `${basename} missing from the runner-rewriter gate set (isManagedHookBasename)`,
        );
        const command = `"/usr/bin/node" "${scriptPath}"`;
        assert.ok(
          projection.isManagedHookCommand(command, { surface: 'settings-json' }),
          `${basename} missing from the command recognizer set (isManagedHookCommand)`,
        );
      }
    });
  });

  describe('kimi config.toml surface', () => {
    test('kimi toml hook commands resolve node at run time', (t) => {
      if (skipOnWin32(t, 'POSIX sh execution lane')) return;
      const { home, configDir } = makeHookTree(t, 'kimi-run');
      withHomeAndGsdHome(t, home);
      const block = hooksSurface.buildKimiHooksTomlBlock(configDir, {
        hookOpts: { portableHooks: false, runtime: 'kimi' },
      });
      assert.ok(typeof block === 'string' && block.length > 0, 'kimi hooks block not built');
      const commands = [...block.matchAll(/^command = "(.*)"$/gm)].map((m) =>
        m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
      );
      assert.ok(commands.length > 0, 'no command entries found in kimi block');
      const jsCommand = commands.find((c) => c.includes('gsd-prompt-guard.js'));
      assert.ok(jsCommand, `no gsd-prompt-guard.js command in block: ${commands.join(' | ')}`);
      const foreign = foreignizeNodeTokens(jsCommand);
      const file = writeCommandFile(t, foreign, 'kimi');
      const result = runHook(file, [], {
        interpreter: 'bash',
        cwd: home,
        env: isolatedEnv({ home, path: `${posixRealNodeDir()}:/usr/bin:/bin` }),
        timeoutMs: RUN_TIMEOUT_MS,
      });
      assert.equal(result.exitCode, 0, `command: ${foreign}\nstderr: ${result.stderr}`);
      assert.equal(result.stdout, 'hook-ran-ok');
    });
  });
});

// #7974: the inline chain and the runner script use one rule to find Node.js.

/** The tail that releases from PR #3790 up to #7974 wrote after the baked path. */
const OLDER_CHAIN_TAIL = '" "$(command -v node)" /usr/local/bin/node /usr/bin/node; do [ -x "$n" ] && { [ "${n#/}" != "$n" ] || [ "${n#?:}" != "$n" ]; } && printf \'%s\' "$n" && break; done)"';

/** The shells of this host, each as [label, program, ...flags]. */
function presentShells() {
  const found = (name) => [`/bin/${name}`, `/usr/bin/${name}`].find((file) => fs.existsSync(file));
  return [['sh', 'sh'], ['bash', 'bash'], ['bash --posix', 'bash', '--posix'], ['zsh', 'zsh'], ['dash', 'dash'], ['ksh', 'ksh']]
    .map(([label, name, ...flags]) => [label, found(name), ...flags])
    .filter((shell) => shell[1] !== undefined);
}

/** A temporary tree of stand-in Node.js programs. None of them runs: both forms only select one. */
function nodeTree(t) {
  const root = createTempDir('gsd7974-tree');
  t.after(() => cleanup(root));
  const node = (...parts) => {
    const file = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\n');
    fs.chmodSync(file, 0o755);
    return file;
  };
  const cwd = path.join(root, 'cwd');
  for (const relative of [['node'], ['rel', 'node'], ['a:node'], ['~', 'bin', 'node'], ['-n', 'node']]) node('cwd', ...relative);
  const abs = node('abs', 'node');
  const spaced = node('abs dir', 'node');
  const newline = node('nl\nx', 'node');
  const quoted = node('q"$x', 'node');
  const volta = node('home-volta', '.volta', 'bin', 'node');
  const mise = node('home-mise', '.local', 'share', 'mise', 'shims', 'node');
  fs.mkdirSync(path.join(root, 'folder', 'node'), { recursive: true });
  fs.chmodSync(node('noexec', 'node'), 0o644);
  return {
    root, cwd, abs, spaced, newline, quoted, volta, mise,
    homeVolta: path.join(root, 'home-volta'),
    homeMise: path.join(root, 'home-mise'),
    none: path.join(root, 'none'),
  };
}

/**
 * What the chain of the real builder and the real runner script select in one shell. `searchPath` or `home` of null
 * takes the variable out of the shell.
 */
function selections(shell, tree, { baked, searchPath, home }) {
  const [, program, ...flags] = shell;
  const chain = hooksSurface.buildNodeRunnerChainToken({ execPath: baked });
  // The shell itself empties or removes a variable.
  const prelude = [searchPath === null ? 'unset PATH; ' : '', home === null ? 'unset HOME; ' : '', home === '' ? "HOME=''; " : ''].join('');
  // The runner is sourced last: it prints its answer and ends the shell.
  const script = `${prelude}printf '%s\\001' ${chain}; set -- --resolve-only "$GSD_T_BAKED" hook.js; . "$GSD_T_RUNNER"`;
  const env = isolatedEnv({
    home: home || tree.none,
    path: searchPath ?? '',
    override: { GSD_T_BAKED: baked, GSD_T_RUNNER: path.join(REPO_ROOT, 'hooks', RESOLVER_HOOK) },
  });
  const result = runHook(flags[0] || '-c', [...(flags[0] ? ['-c'] : []), script], { interpreter: program, cwd: tree.cwd, env });
  const parts = result.stdout.split('\u0001');
  assert.equal(parts.length, 2, `${shell[0]}: the chain did not finish: ${result.stderr}`);
  return { chain: parts[0], runner: parts[1].replace(/\n$/, '') };
}

describe('#7974 one rule to find Node.js for a hook', () => {
  test('the chain and the runner select the same program', (t) => {
    if (skipOnWin32(t, 'POSIX sh execution lane')) return;
    const tree = nodeTree(t);
    const { root, abs, none } = tree;
    const absDir = path.dirname(abs);
    const shells = presentShells();
    const labels = shells.map((shell) => shell[0]);
    t.diagnostic(`shells: ${labels.join(', ')}`);
    assert.ok(labels.includes('bash') && labels.includes('bash --posix'), `bash is missing: ${labels.join(', ')}`);
    const absent = path.join(none, 'node');
    // [case, PATH, HOME, baked path, the selected program; undefined where a system path of the host decides]
    const rows = [
      ['a relative entry first', `rel:${absDir}`, none, absent, abs],
      ['`.` first', `.:${absDir}`, none, absent, abs],
      ['an empty first entry', `:${absDir}`, none, absent, abs],
      ['an empty last entry', `${none}:`, tree.homeVolta, absent, undefined],
      ['only `:`', ':', tree.homeVolta, absent, undefined],
      ['an entry `-n`', `-n:${absDir}`, none, absent, abs],
      ['an entry `~/bin`', `~/bin:${absDir}`, none, absent, abs],
      ['only in volta', none, tree.homeVolta, absent, undefined],
      ['only in mise', none, tree.homeMise, absent, undefined],
      ['HOME empty', none, '', absent, undefined],
      ['HOME absent', none, null, absent, undefined],
      ['a folder named node', `${path.join(root, 'folder')}:${absDir}`, none, absent, abs],
      ['a file that is not executable', `${path.join(root, 'noexec')}:${absDir}`, none, absent, abs],
      ['an entry with a space', path.dirname(tree.spaced), none, absent, tree.spaced],
      ['an entry with a newline', path.dirname(tree.newline), none, absent, tree.newline],
      ['an entry with a quote and `$`', path.dirname(tree.quoted), none, absent, tree.quoted],
      ['an entry with `*`', `${none}/*:${absDir}`, none, absent, abs],
      ['an entry that ends in `/`', `${absDir}/`, none, absent, `${absDir}//node`],
      ['PATH absent', null, tree.homeVolta, absent, undefined],
      ['the baked path is there', absDir, none, tree.spaced, tree.spaced],
      ['the baked path is relative', absDir, none, './node', abs],
      ['the baked path is a bare name', absDir, none, 'node', abs],
      ['the baked path is drive-relative', absDir, none, 'a:node', abs],
      ['the baked path is a folder', absDir, none, path.join(root, 'folder', 'node'), abs],
    ];
    for (const [label, searchPath, home, baked, expected] of rows) {
      for (const shell of shells) {
        const got = selections(shell, tree, { baked, searchPath, home });
        assert.equal(got.chain, got.runner, `${label}, ${shell[0]}`);
        if (expected !== undefined) assert.equal(got.chain, expected, `${label}, ${shell[0]}`);
      }
    }
  });

  test('property: the chain and the runner select the same program for a generated PATH', (t) => {
    if (skipOnWin32(t, 'POSIX sh execution lane')) return;
    const tree = nodeTree(t);
    const shells = presentShells();
    const good = new Map([tree.abs, tree.spaced, tree.newline, tree.quoted].map((file) => [path.dirname(file), file]));
    const entry = fc.constantFrom(...good.keys(), '', '.', 'rel', '-n', '~/bin', tree.none, `${tree.none}/*`,
      path.join(tree.root, 'folder'), path.join(tree.root, 'noexec'));
    fc.assert(fc.property(fc.array(entry, { maxLength: 6 }), (entries) => {
      const first = good.get(entries.find((dir) => good.has(dir)));
      for (const shell of shells) {
        const got = selections(shell, tree, { baked: path.join(tree.none, 'node'), searchPath: entries.join(':'), home: tree.homeVolta });
        assert.equal(got.chain, got.runner, shell[0]);
        if (first !== undefined) assert.equal(got.chain, first, shell[0]);
      }
    }), { numRuns: 30 });
  });

  describe('an older chain gets the new form', () => {
    before(() => ensureHooksDist());

    const olderChain = (baked) => `${NODE_CHAIN_HEAD}${baked}${OLDER_CHAIN_TAIL}`;
    const CONFIG_FILES = new Set(['settings.json', 'settings.local.json', 'hooks.json', 'config.toml']);
    // Both settings.json and Kimi's TOML hold a command with JSON's escapes.
    const inFile = (text) => JSON.stringify(text).slice(1, -1);

    /** The files below `dir` that register a hook through the chain, with their text. */
    function chainFiles(dir, found = new Map()) {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, item.name);
        if (item.isDirectory()) chainFiles(file, found);
        else if (CONFIG_FILES.has(item.name)) {
          const text = fs.readFileSync(file, 'utf8');
          if (text.includes(NODE_CHAIN_HEAD.slice(1, -1))) found.set(file, text);
        }
      }
      return found;
    }

    /** Write `files` back as an older release wrote them. */
    function age(files) {
      for (const [file, text] of files) {
        const aged = text.split(inFile(NODE_CHAIN_TAIL)).join(inFile(OLDER_CHAIN_TAIL));
        assert.notEqual(aged, text, `${file} holds no chain of this release`);
        fs.writeFileSync(file, aged);
      }
    }

    function installer(t, { runtime, scope }) {
      const root = createTempDir(`gsd7974-${runtime}-${scope}`);
      t.after(() => cleanup(root));
      return { root, run: (...extraArgs) => runMinimalInstall({ runtime, scope, root, extraArgs }) };
    }

    /** As an older release registered the opt-in update banner: the update check's command, for the banner. */
    function addBanner(root) {
      for (const [file, text] of chainFiles(root)) {
        const settings = JSON.parse(text);
        const check = settings.hooks.SessionStart.flatMap((group) => group.hooks)
          .find((hook) => hook.command.includes('gsd-check-update.js'));
        settings.hooks.SessionStart.push({ hooks: [{ type: 'command', command: check.command.replace('gsd-check-update.js', 'gsd-update-banner.js') }] });
        fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
      }
    }

    const parsed = (files) => [...files].map(([file, text]) => [file, file.endsWith('.json') ? JSON.parse(text) : text])
      .sort(([a], [b]) => a.localeCompare(b));

    const SURFACES = [
      { name: 'Claude global, hooks, statusLine and update banner', runtime: 'claude', scope: 'global', banner: true },
      { name: 'Claude local, hooks, statusLine and update banner', runtime: 'claude', scope: 'local', banner: true, first: ['--force-statusline'] },
      { name: 'Kimi config.toml', runtime: 'kimi', scope: 'global' },
      { name: 'Antigravity hooks.json', runtime: 'antigravity', scope: 'global' },
      { name: 'Cursor hooks.json', runtime: 'cursor', scope: 'global' },
      { name: 'Windsurf hooks.json', runtime: 'windsurf', scope: 'global' },
    ];

    for (const { name, banner, first = [], ...surface } of SURFACES) {
      test(`${name}: one row for each hook, and a second install changes nothing`, (t) => {
        if (skipOnWin32(t, 'the chain is the POSIX hosts\' form')) return;
        const { root, run } = installer(t, surface);
        run(...first);
        if (banner) addBanner(root);
        const fresh = chainFiles(root);
        assert.ok(fresh.size > 0, 'the install registered no chain');
        age(fresh);
        for (const round of [1, 2]) {
          run();
          assert.deepStrictEqual(parsed(chainFiles(root)), parsed(fresh), `install ${round} over the older chain`);
        }
      });

      test(`${name}: uninstall removes an older row`, (t) => {
        if (skipOnWin32(t, 'the chain is the POSIX hosts\' form')) return;
        const { root, run } = installer(t, surface);
        run(...first);
        if (banner) addBanner(root);
        age(chainFiles(root));
        run('--uninstall');
        assert.deepStrictEqual([...chainFiles(root).keys()], []);
      });
    }

    const rewritten = (hook) => {
      const settings = { hooks: { PreToolUse: [{ hooks: [{ type: 'command', ...hook }] }] } };
      hooksSurface.rewriteLegacyManagedNodeHookCommands(settings, hooksSurface.buildNodeRunnerChainToken(),
        { platform: 'linux', runtime: 'claude' });
      return settings.hooks.PreToolUse[0].hooks[0].command;
    };
    const script = '"/home/u/.claude/hooks/gsd-write-guard.js"';

    test('the baked path and the script stay, and the command is still GSD\'s own', () => {
      const older = `${olderChain('/old/release/bin/node')} ${script}`;
      assert.equal(projection.isManagedHookCommand(older, { surface: 'settings-json' }), true);
      assert.equal(rewritten({ command: older }),
        `${hooksSurface.buildNodeRunnerChainToken({ execPath: '/old/release/bin/node' })} ${script}`);
    });

    test('an older chain with a command of the user\'s, or a condition, stays as written', () => {
      for (const hook of [
        { command: `${olderChain('/usr/bin/node')} ${script}; team-audit` },
        { command: `${olderChain('/usr/bin/node')} ${script}`, if: 'Bash(git *)' },
        { command: `${olderChain('$(team-audit)')} ${script}` },
      ]) assert.equal(rewritten(hook), hook.command);
    });
  });
});

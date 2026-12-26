/**
 * #7539 / #7540: a user hook that only names a GSD hook script is the user's. Uninstall removes, and an install counts
 * as registered, only what calls the script (or the url and args forms of #1004 and #976).
 *
 * The commands are literals, never built with the code under test.
 */
'use strict';

const { after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runMinimalInstall } = require('./helpers/install-shared.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { FIXTURE_HOOK_TIMEOUT_SECONDS } = require('./helpers/timeouts.cjs');
const { isManagedHookCommand } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const {
  applySettingsJsonHooks, buildHookCommand, buildPowerShellLocalHookCommand, ensureCodexHooksJsonSessionStart, keepsPortableHooks, projectPowerShellHookShell,
  reconcileManagedShellHookCommands, registersHook,
  removeCodexHooksJsonSessionStart,
  rewriteLegacyManagedNodeHookCommands, SETTINGS_JSON_HOOK_ROWS, buildLocalJsHookCommand, buildNodeRunnerChainToken, standsInFor,
} = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
const {
  gsdHookCallFile, gsdHookCallPath, gsdHookWorks, gsdScriptPlace, hookScriptFile, installHookFile, isGsdHookName,
  SHIPPED_HOOK_FILES, comparedByScript, isThisInstallsHook,
} = require('../gsd-core/bin/lib/gsd-hook-call.cjs');
const { buildLocalShellHookCommand } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { cleanupOrphanedHooks, mergeSharedGsdHooks } = require('../bin/install.js');

const CHAIN = String.raw`"$(for n in "/usr/local/bin/node" "$(command -v node)" /usr/local/bin/node /usr/bin/node; do [ -x "$n" ] && { [ "${'${n#/}'}" != "$n" ] || [ "${'${n#?:}'}" != "$n" ]; } && printf '%s' "$n" && break; done)"`;
const PS_HEAD = String.raw`& ((@('C:/node/node.exe') + @(Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -like '*.exe' } | ForEach-Object { $_.Source })) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1) `;
const PS_TAIL = '; exit $(if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 1 })';
const GIT_BASH = '"C:/Program Files/Git/bin/bash.exe"';

const call = (command, extra = {}) => ({ command, ...extra });

const SETTINGS_SHAPES = [
  call('node "$HOME/.claude/hooks/gsd-check-update.js"'),
  call('node .claude/hooks/gsd-check-update.js'),
  call('node .gemini/hooks/gsd-statusline.js'),
  call('node "C:/Users/u/.claude/hooks/gsd-statusline.js"'),
  call('bash /u/.claude/hooks/gsd-validate-commit.sh'),
  call('bash .claude/hooks/gsd-session-state.sh'),
  call('bash "/u/.claude/hooks/gsd-phase-boundary.sh"'),
  call('node "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-prompt-guard.js'),
  call('bash "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-validate-commit.sh'),
  call('"/usr/local/bin/node" "/u/.claude/hooks/gsd-read-guard.js"'),
  call('"/usr/local/bin/node" "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-read-guard.js'),
  call(String.raw`"C:/node/node.exe" "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/gsd-read-guard.js"`),
  call(`${GIT_BASH} "C:/u/.claude/hooks/gsd-session-state.sh"`),
  call('"C:/u/.claude/hooks/gsd-session-state.sh"'),
  call('"$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-session-state.sh'),
  call('"$HOME/.claude/hooks/gsd-session-state.sh"'),
  call(`${CHAIN} "/u/.claude/hooks/gsd-write-guard.js"`),
  call('bash "$HOME/.claude/hooks/gsd-node-runner.sh" "/usr/local/bin/node" "$HOME/.claude/hooks/gsd-write-guard.js"'),
  call(`${GIT_BASH} "$HOME/.claude/hooks/gsd-node-runner.sh" "C:/node/node.exe" "$HOME/.claude/hooks/gsd-write-guard.js"`),
  call(`${PS_HEAD}'C:/u/.claude/hooks/gsd-write-guard.js'${PS_TAIL}`),
  call(`${PS_HEAD}"$env:CLAUDE_PROJECT_DIR/.claude/hooks/gsd-write-guard.js"${PS_TAIL}`),
  call(`${PS_HEAD}"$HOME/.claude/hooks/gsd-write-guard.js"${PS_TAIL}`),
  call(String.raw`powershell -NoProfile -Command "if (Test-Path -LiteralPath 'C:/node/node.exe') { & 'C:/node/node.exe' 'C:/u/.claude/hooks/gsd-statusline.js' } else { & node 'C:/u/.claude/hooks/gsd-statusline.js' }"`),
  call('"/usr/local/bin/node" "/u/.claude/hooks/gsd-update-banner.js"'),
  call('node', { args: ['/u/.claude/hooks/gsd-check-update.js'] }),
  call('node "${CLAUDE_PLUGIN_ROOT}/hooks/gsd-write-guard.js"'),
  call('bash "/u/.kimi/hooks/gsd-graphify-update.sh"'),
  call('bash /Users/John Doe/.claude/hooks/gsd-validate-commit.sh', { installDir: '/Users/John Doe/.claude' }),
];

const CODEX_TOML_SHAPES = [
  call('node /u/.codex/hooks/gsd-check-update.js'),
  call('"/usr/local/bin/node" "/u/.codex/hooks/gsd-check-update.js"'),
  call('node /u/.codex/get-shit-done/hooks/gsd-update-check.js', { includeLegacyAliases: true }), // gsd-allow-legacy-name
  call('node /Users/John Doe/.codex/get-shit-done/hooks/gsd-update-check.js', // gsd-allow-legacy-name
    { includeLegacyAliases: true, installDir: '/Users/John Doe/.codex' }),
  // The block an old installer wrote: the retired script by its name, outside a `hooks/` folder.
  call('node /old/path/gsd-update-check.js', { includeLegacyAliases: true }),
];

const CODEX_JSON_SHAPES = [
  call('"/usr/local/bin/node" "/u/.codex/hooks/gsd-context-monitor.js"'),
  call('"C:/u/.codex/hooks/gsd-check-update.cmd"'),
];

// Nothing but a call of a GSD script, in a spelling GSD does not write today: GSD's by its shape all the same (#7539).
// What an install or uninstall then does also depends on where the script is.
const OWNED_ONLY = [
  call('node */hooks/gsd-write-guard.js'),
  call('node ?/hooks/gsd-write-guard.js'),
  call('node [a]/hooks/gsd-write-guard.js'),
  call('node {/a,/b}/hooks/gsd-write-guard.js'),
  call('node ~someone/.claude/hooks/gsd-write-guard.js'),
  call('node "~/.claude/hooks/gsd-write-guard.js"'),
  call("node '$HOME/.claude/hooks/gsd-write-guard.js'"),
  call('node %USERPROFILE%/.claude/hooks/gsd-write-guard.js'),
  call('node !x/hooks/gsd-write-guard.js'),
  call('& /u/.claude/hooks/gsd-write-guard.js'),
  call('bash /u/.claude/hooks/gsd-write-guard.js'),
  call('node /u/.claude/hooks/gsd-session-state.sh'),
  call('pwsh /u/.claude/hooks/gsd-write-guard.js'),
  call('bash', { args: ['/u/.claude/hooks/gsd-write-guard.js'] }),
  call('"/home/a$b/bin/node" "/u/.claude/hooks/gsd-write-guard.js"'),
  call('"/home/a`b/bin/node" "/u/.claude/hooks/gsd-write-guard.js"'),
  call('"/home/%X%/bin/node" "/u/.codex/hooks/gsd-check-update.js"'),
];

const managed = (surface, { command, ...opts }) => isManagedHookCommand(command, { surface, ...opts });

const MENTIONS = [
  call('sha256sum hooks/gsd-context-monitor.js'),
  call('echo checked gsd-write-guard.js >> /dev/null'),
  call('echo checked /u/.claude/hooks/gsd-write-guard.js >> /dev/null'),
  call('cat /u/.claude/hooks/gsd-write-guard.js | wc -l'),
  call('team-audit; node /u/.claude/hooks/gsd-write-guard.js'),
  call('node audit.js /u/.claude/hooks/gsd-write-guard.js'),
  call('sha256sum', { args: ['hooks/gsd-write-guard.js'] }),
  call('"$(team-audit)/node" "/u/.claude/hooks/gsd-write-guard.js"'),
  call('node -x /u/.claude/hooks/gsd-write-guard.js'),
  call('node /u/.claude/hooks/gsd-write-guard.js > /dev/null'),
  call('node /u/.claude/hooks/gsd-write-guard.js --flag'),
  call('cat /Users/John Doe/.claude/hooks/gsd-write-guard.js', { installDir: '/Users/John Doe/.claude' }),
  call('node audit.js /u/.claude/hooks/gsd-write-guard.js', { installDir: '/u/.claude' }),
  // Words the shell does not run as that path.
  call('#/u/.claude/hooks/gsd-write-guard.js'),
  call('node #/u/.claude/hooks/gsd-write-guard.js'),
  call('node --check=/u/.claude/hooks/gsd-write-guard.js'),
  call('node "--check=/u/.claude/hooks/gsd-write-guard.js"'),
  call('X=/u/.claude/hooks/gsd-write-guard.js'),
  call('X=/node /u/.claude/hooks/gsd-write-guard.js'),
  call('node X=/u/.claude/hooks/gsd-write-guard.js'),
  call(String.raw`node \"x; team-audit; \"/u/.claude/hooks/gsd-write-guard.js`),
  call(String.raw`node \'x; team-audit; \'/u/.claude/hooks/gsd-write-guard.js`),
  // The escaped quote in the runner's own word.
  call(String.raw`\"x; team-audit; \"/usr/bin/node /u/.claude/hooks/gsd-write-guard.js`),
];

describe('isManagedHookCommand: a call of a GSD hook script, not a mention (#7539)', () => {
  for (const [surface, shapes] of [
    ['settings-json', SETTINGS_SHAPES], ['codex-toml', CODEX_TOML_SHAPES], ['codex-hooks-json', CODEX_JSON_SHAPES],
  ]) {
    for (const shape of shapes) {
      test(`${surface}: recognises ${shape.command.slice(0, 90)}`, () => {
        assert.strictEqual(managed(surface, shape), true);
      });
    }
  }

  for (const shape of OWNED_ONLY) {
    test(`settings-json: owns ${shape.command}${shape.args ? ' (args)' : ''}`, () => {
      assert.strictEqual(managed('settings-json', shape), true);
    });
  }

  for (const surface of ['settings-json', 'codex-toml', 'codex-hooks-json']) {
    for (const mention of MENTIONS) {
      test(`${surface}: leaves ${mention.command}${mention.args ? ' (args)' : ''}`, () => {
        assert.strictEqual(managed(surface, mention), false);
      });
    }
  }

  test('property: a statement joined to a call makes it the user\'s', () => {
    const calls = SETTINGS_SHAPES.filter((shape) => !shape.args);
    fc.assert(fc.property(
      fc.constantFrom(...calls),
      fc.constantFrom(';', '&&', '|', '\n'),
      fc.constantFrom('team-audit', 'wc -l', 'node audit.js'),
      fc.boolean(),
      ({ command, installDir }, joint, other, before) => {
        const joined = before ? `${other} ${joint} ${command}` : `${command} ${joint} ${other}`;
        assert.strictEqual(managed('settings-json', { command: joined, installDir }), false, joined);
      },
    ));
  });
});

describe('registersHook: what counts as a registration (#7540)', () => {
  const stem = 'gsd-check-update';
  const launcher = (...args) => ({ command: 'C:/launcher.exe', args });
  const own = 'C:/u/.claude/hooks/gsd-check-update.js';
  for (const [name, hook, expected] of [
    ['a call', { command: 'node /u/.claude/hooks/gsd-check-update.js' }, true],
    ['the url form (#1004)', { type: 'http', url: 'https://host/hooks/gsd-check-update' }, true],
    ['the url form with the extension', { type: 'http', url: 'https://host/gsd-check-update.js?x=1' }, true],
    ['the args form of any launcher (#976)', launcher(own), true],
    ['the args form with options before the path', launcher('--quiet', own), true],
    ['the args form through $CLAUDE_PROJECT_DIR', launcher('$CLAUDE_PROJECT_DIR/.claude/hooks/gsd-check-update.js'), true],
    ['a command that only names it', { command: 'sha256sum /u/.claude/hooks/gsd-check-update.js' }, false],
    ['a command that only echoes the name', { command: 'echo gsd-check-update' }, false],
    ['an argument that only holds the name', { command: 'team-audit', args: ['--skip=gsd-check-update'] }, false],
    ['a relative path as an argument', { command: 'sha256sum', args: ['hooks/gsd-check-update.js'] }, false],
    ['another folder\'s script as an argument', launcher('/nowhere/hooks/gsd-check-update.js'), false],
    ['the path before another argument', launcher(own, '--dry-run'), false],
    ['a url that names it in the query', { type: 'http', url: 'https://host/?skip=gsd-check-update' }, false],
    ['a url that names it in the fragment', { type: 'http', url: 'https://host/x#gsd-check-update' }, false],
    ['a url that names it before the last segment', { type: 'http', url: 'https://host/gsd-check-update/off' }, false],
    ['nothing', null, false],
  ]) {
    test(name, () => {
      assert.strictEqual(registersHook(hook, stem, 'C:/u/.claude', false), expected);
    });
  }
});

// A server no test may reach: a lookup that names it is recorded and answered without the disk or the network.
const SERVER = 'gsd-7539-server';
const OTHER_SERVER = 'gsd-7539-other';
const NAMES_SERVER = new RegExp(String.raw`^[\\/]{1,2}(?:[?.][\\/](?:UNC[\\/])?)?(?:${SERVER}|${OTHER_SERVER})(?:[\\/]|$)`, 'i');
/** Every path the code under test hands to `fs`, with `/` separators. */
function watchLookups(t) {
  const seen = [];
  for (const name of ['existsSync', 'realpathSync', 'lstatSync', 'statSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (file, ...rest) => {
      seen.push(String(file).replace(/\\/g, '/'));
      if (!NAMES_SERVER.test(String(file))) return original(file, ...rest);
      if (name === 'existsSync') return false;
      throw Object.assign(new Error(`ENOENT ${name}`), { code: 'ENOENT' });
    });
  }
  return seen;
}

describe('a hook path that reaches the install folder through a link (#7539, #976)', () => {
  const FILE = 'gsd-check-update.js';
  // `real/.claude/hooks`, `elsewhere/hooks`, and a link to each of the two folders (a junction on Windows).
  const tree = (t) => {
    const root = createTempDir('gsd-7539-link-');
    t.after(() => cleanup(root));
    const base = fs.realpathSync(root);
    for (const hooks of [['real', '.claude', 'hooks'], ['elsewhere', 'hooks']]) {
      fs.mkdirSync(path.join(base, ...hooks), { recursive: true });
      fs.writeFileSync(path.join(base, ...hooks, FILE), '');
    }
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'), 'junction');
    fs.symlinkSync(path.join(base, 'elsewhere'), path.join(base, 'linked-elsewhere'), 'junction');
    return (...parts) => path.join(base, ...parts);
  };

  for (const [name, installDir, script, expected] of [
    ['install folder by its real path, hook by the link', ['real', '.claude'], ['link', '.claude', 'hooks', FILE], FILE],
    ['install folder by the link, hook by the real path', ['link', '.claude'], ['real', '.claude', 'hooks', FILE], FILE],
    ['another folder, through a link', ['real', '.claude'], ['linked-elsewhere', 'hooks', FILE], null],
    ['another folder, install folder by the link', ['link', '.claude'], ['elsewhere', 'hooks', FILE], null],
    ['below the hooks folder, through a link', ['real', '.claude'], ['link', '.claude', 'hooks', 'old', FILE], null],
    ['the file is absent, hook by the link', ['real', '.claude'], ['link', '.claude', 'hooks', 'gsd-context-monitor.js'],
      'gsd-context-monitor.js'],
  ]) {
    test(name, (t) => {
      const at = tree(t);
      const dir = at(...installDir);
      const hook = { command: '/opt/launcher', args: [at(...script)] };
      assert.strictEqual(installHookFile(at(...script), dir, { isGlobal: true }), expected, name);
      assert.strictEqual(registersHook(hook, path.basename(script.at(-1), '.js'), dir, true), expected !== null, name);
    });
  }

  test('the retired statusline.js, called through a link to the install, is retired', (t) => {
    const at = tree(t);
    fs.writeFileSync(at('real', '.claude', 'hooks', 'statusline.js'), '// Claude Code Statusline - GSD Edition\n');
    t.mock.method(console, 'log', () => {});
    const entry = hookOf(`node "${slashed(at('link', '.claude', 'hooks', 'statusline.js'))}"`);
    const after = cleanupOrphanedHooks({ hooks: { Stop: [{ hooks: [entry] }] }, statusLine: { ...entry } },
      { installDir: at('real', '.claude'), isGlobal: true });
    assert.strictEqual(after.hooks, undefined);
    assert.strictEqual(after.statusLine.command, entry.command.replace('statusline.js', 'gsd-statusline.js'));
  });

  test('a name that is not GSD\'s is read by its text alone: the path is not looked up', (t) => {
    const at = tree(t);
    const dir = at('real', '.claude');
    const seen = watchLookups(t);
    for (const folder of [['link', '.claude'], ['linked-elsewhere'], ['elsewhere'], ['nowhere']]) {
      const script = at(...folder, 'hooks', 'user.js');
      const hook = { command: 'node', args: [script] };
      assert.strictEqual(installHookFile(script, dir, { isGlobal: true }), null, script);
      assert.strictEqual(registersHook(hook, 'user', dir, true), false, script);
      assert.strictEqual(gsdScriptPlace(hook, dir, true), null, script);
      const top = slashed(at(folder[0]));
      assert.deepStrictEqual(seen.filter((file) => file === top || file.startsWith(`${top}/`)), [], script);
    }
    assert.strictEqual(installHookFile(at('real', '.claude', 'hooks', 'user.js'), dir, { isGlobal: true }), 'user.js');
  });
});

describe('a hook path that names a server is not looked up (#7539)', () => {
  const posix = `//${SERVER}/share/p/.claude/hooks/gsd-write-guard.js`;
  for (const [name, script] of [
    ['slashes', posix],
    ['backslashes', posix.replace(/\//g, '\\')],
    ['the long UNC form', String.raw`\\?\UNC\gsd-7539-server\share\p\.claude\hooks\gsd-write-guard.js`],
    ['the device form', String.raw`\\.\gsd-7539-server\share\p\.claude\hooks\gsd-write-guard.js`],
  ]) {
    test(name, (t) => {
      const dir = path.join(sandbox(t), '.claude');
      const seen = watchLookups(t);
      const command = { command: `node "${script}"` };
      const args = { command: 'node', args: [script] };

      assert.strictEqual(installHookFile(script, dir, { isGlobal: true }), null);
      assert.strictEqual(registersHook(command, 'gsd-write-guard', dir, true), true);
      assert.strictEqual(registersHook(args, 'gsd-write-guard', dir, true), false);
      for (const hook of [command, args]) {
        assert.strictEqual(gsdScriptPlace(hook, dir, true), 'unresolved');
        assert.strictEqual(hookScriptFile(hook, dir, true), null);
      }

      assert.deepStrictEqual(seen.filter((file) => NAMES_SERVER.test(file)), []);
    });
  }

  test('on the host and share of the install folder it is looked up, in any case of the two', (t) => {
    const seen = watchLookups(t);
    const dir = `//${SERVER}/share/p/.claude`;
    const script = `${dir}/hooks/gsd-write-guard.js`;
    assert.strictEqual(installHookFile(script, dir, { isGlobal: true }), 'gsd-write-guard.js');
    assert.strictEqual(registersHook({ command: 'node', args: [script] }, 'gsd-write-guard', dir, true), true);
    for (const spelled of [script, script.replace(`//${SERVER}/share`, `//${SERVER.toUpperCase()}/SHARE`)]) {
      const before = seen.length;
      assert.strictEqual(gsdScriptPlace({ command: `node "${spelled}"` }, dir, true), 'gone', spelled);
      assert.ok(seen.slice(before).some((file) => NAMES_SERVER.test(file)), spelled);
    }
    const before = seen.length;
    const elsewhere = script.replace('/share/', '/other/');
    assert.strictEqual(gsdScriptPlace({ command: `node "${elsewhere}"` }, dir, true), 'unresolved');
    assert.deepStrictEqual(seen.slice(before).filter((file) => file.includes('/other/')), []);
  });

  // `fs` gets a path resolved, so `..` may lead it to another server than the one the text starts with.
  const up = String.raw`\\?\UNC\gsd-7539-server\home\..\..\gsd-7539-other\s\hooks\gsd-write-guard.js`;
  const out = String.raw`\\?\C:\p\..\..\UNC\gsd-7539-other\s\hooks\gsd-write-guard.js`;
  for (const [name, dir, script] of [
    ['`..` out of the install\'s share', `//${SERVER}/home/.claude`, up],
    ['`..` out of the install\'s share, slashes', `//${SERVER}/home/.claude`, up.replace(/\\/g, '/')],
    ['`..` from a drive to a share', '//?/C:/p/.claude', out],
    ['`..` from a drive to a share, slashes', '//?/C:/p/.claude', out.replace(/\\/g, '/')],
  ]) {
    test(name, (t) => {
      const seen = watchLookups(t);
      assert.strictEqual(installHookFile(script, dir, { isGlobal: true }), null);
      for (const hook of [{ command: `node "${script}"` }, { command: 'node', args: [script] }]) {
        assert.strictEqual(gsdScriptPlace(hook, dir, true), 'unresolved');
        assert.strictEqual(hookScriptFile(hook, dir, true), null);
      }
      assert.deepStrictEqual(seen.filter((file) => file.includes(OTHER_SERVER)), []);
    });
  }

  test('`..` that stays on the install\'s share is looked up', (t) => {
    const seen = watchLookups(t);
    const script = `//${SERVER}/home/p/../.claude/hooks/gsd-write-guard.js`;
    assert.strictEqual(gsdScriptPlace({ command: `node "${script}"` }, `//${SERVER}/home/.claude`, true), 'gone');
    assert.ok(seen.some((file) => NAMES_SERVER.test(file)));
  });

  test('an entry with a network path survives an install and the removal of retired hooks', (t) => {
    const { configDir, own, run } = tables(t);
    watchLookups(t);
    const at = (file) => `//${SERVER}/share/p/.claude/hooks/${file}`;
    const guards = [
      hookOf(`node "${at('gsd-write-guard.js')}"`, { timeout: LEGACY_GUARD_BUDGET_S }),
      { type: 'command', command: 'node', args: [at('gsd-write-guard.js')], timeout: LEGACY_GUARD_BUDGET_S },
    ];
    const retired = hookOf(`bash "${at('gsd-notify.sh')}"`);
    const before = structuredClone({ PreToolUse: [{ matcher: 'Write', hooks: guards }], Stop: [{ hooks: [retired] }] });

    const after = cleanupOrphanedHooks(run(before).settings, { installDir: configDir, isGlobal: true });

    assert.deepStrictEqual(hooksOf(after).map(({ hook }) => hook).filter((h) => JSON.stringify(h).includes(SERVER)),
      [...guards, retired]);
    assert.strictEqual(commandsOf(after).filter((c) => c === own('gsd-write-guard.js')).length, 1);
  });
});

describe('a hook path that cannot be followed to its end (#7539)', () => {
  const FILE = 'gsd-write-guard.js';
  const MISSING = 'gsd-context-monitor.js';
  // `real/.claude/hooks`, a link to `real`, a link to nothing, and two links that name each other.
  const tree = (t) => {
    const base = fs.realpathSync(sandbox(t));
    fs.mkdirSync(path.join(base, 'real', '.claude', 'hooks'), { recursive: true });
    for (const [target, link] of [['real', 'link'], ['no-target', 'dangling'], ['loop-b', 'loop-a'], ['loop-a', 'loop-b']]) {
      fs.symlinkSync(path.join(base, target), path.join(base, link), 'junction');
    }
    return base;
  };

  for (const [name, spell, file, place] of [
    ['a link loop', (base) => path.join(base, 'loop-a', 'hooks', FILE), null, 'gone'],
    ['a link to nothing', (base) => path.join(base, 'dangling', 'hooks', FILE), null, 'gone'],
    ['a missing file below a link to the install', (base) => path.join(base, 'link', '.claude', 'hooks', MISSING), MISSING, 'gone'],
    ['a path of 20,000 segments', (base) => `${base}${'/a'.repeat(20000)}/hooks/${FILE}`, null, 'gone'],
  ]) {
    test(name, (t) => {
      const base = tree(t);
      const dir = path.join(base, 'real', '.claude');
      const script = spell(base);
      const stem = path.basename(script, '.js');
      assert.strictEqual(installHookFile(script, dir, { isGlobal: true }), file);
      assert.strictEqual(registersHook({ command: '/opt/launcher', args: [script] }, stem, dir, true), file !== null);
      assert.strictEqual(gsdScriptPlace({ command: `node "${slashed(script)}"` }, dir, true), place);
    });
  }
});

describe('a hooks link to a folder that is not named hooks (#7539)', () => {
  test('either spelling, as a command or in args, is this install\'s and is registered once', (t) => {
    const { configDir, run } = tables(t);
    const hooks = path.join(configDir, 'hooks');
    const shared = path.join(path.dirname(configDir), 'shared');
    fs.renameSync(hooks, shared);
    fs.symlinkSync(shared, hooks, 'junction');
    const calls = (settings) => hooksOf(settings).filter(({ hook }) => JSON.stringify(hook).includes('gsd-check-update.js'));

    for (const folder of [hooks, shared]) {
      const script = slashed(path.join(folder, 'gsd-check-update.js'));
      for (const entry of [hookOf(`node "${script}"`), { type: 'command', command: 'node', args: [script] }]) {
        const label = `${entry.args ? 'args' : 'command'} ${script}`;
        assert.strictEqual(gsdScriptPlace(entry, configDir, true), 'own', label);
        const first = run({ SessionStart: [{ hooks: [entry] }] }).settings;
        assert.strictEqual(calls(first).length, 1, label);
        assert.strictEqual(calls(run(first.hooks).settings).length, 1, label);
      }
    }

    const other = write(path.join(path.dirname(configDir), 'other', 'shared', 'gsd-check-update.js'), '//\n');
    for (const entry of [{ command: `node "${other}"` }, { command: 'node', args: [other] }]) {
      assert.strictEqual(gsdScriptPlace(entry, configDir, true), null);
    }
  });
});

describe('a home or project folder at the filesystem root (#7539)', () => {
  // `$HOME/x` must read `/x`, not `//x`, which names a server.
  const atRoot = (t) => {
    const base = fs.realpathSync(sandbox(t));
    const { root } = path.parse(base);
    t.mock.method(os, 'homedir', () => root);
    return { base, root, below: slashed(base.slice(root.length)) };
  };

  for (const home of ['$HOME', '~']) {
    test(`${home}: a gone call of another folder is gone, one through a linked hooks folder is this install's`, (t) => {
      const { base, below } = atRoot(t);
      const configDir = path.join(base, '.claude');
      write(path.join(base, 'shared', 'gsd-check-update.js'), '');
      fs.mkdirSync(configDir);
      fs.symlinkSync(path.join(base, 'shared'), path.join(configDir, 'hooks'), 'junction');
      const gone = { command: `node "${home}/${below}/nowhere/hooks/gsd-write-guard.js"` };
      const linked = { command: `node "${home}/${below}/shared/gsd-check-update.js"` };
      assert.strictEqual(gsdScriptPlace(gone, configDir, true), 'gone');
      assert.strictEqual(gsdScriptPlace(linked, configDir, true), 'own');
    });
  }

  test('a project at the root: its variable and a relative path are read below the root', (t) => {
    const configDir = path.join(path.parse(fs.realpathSync(sandbox(t))).root, '.claude');
    for (const script of ['$CLAUDE_PROJECT_DIR/nowhere-7539/hooks/gsd-write-guard.js', 'nowhere-7539/hooks/gsd-write-guard.js']) {
      assert.strictEqual(gsdScriptPlace({ command: `node "${script}"` }, configDir, false), 'gone', script);
    }
  });
});

describe('Codex hooks.json and a call of this install through a link (#7539)', () => {
  const NAME = 'gsd-check-update.js';
  for (const [spelling, parts] of [
    ['a link to the install', ['link', '.codex', 'hooks', NAME]],
    ['the target of a linked hooks folder', ['shared', NAME]],
  ]) {
    test(`${spelling}: a reinstall leaves one update check and uninstall none`, (t) => {
      const base = fs.realpathSync(sandbox(t));
      const codex = path.join(base, '.codex');
      write(path.join(base, 'shared', NAME), '');
      fs.mkdirSync(codex);
      fs.symlinkSync(path.join(base, 'shared'), path.join(codex, 'hooks'), 'junction');
      fs.symlinkSync(base, path.join(base, 'link'), 'junction');
      const json = path.join(codex, 'hooks.json');
      const install = () => ensureCodexHooksJsonSessionStart(codex, { absoluteRunner: '"/usr/bin/node"', platform: 'linux' });
      const commands = () => commandsOf(readJson(json));
      install();
      const [own] = commands();
      const linked = `node "${slashed(path.join(base, ...parts))}"`;
      const other = `node "${otherScript(base, NAME)}"`;
      const seed = () => writeJson(json, { hooks: { SessionStart: [{ hooks: [hookOf(linked), hookOf(other)] }] } });

      seed();
      install();
      install();
      assert.deepStrictEqual(commands(), [other, own]);

      seed();
      removeCodexHooksJsonSessionStart(codex);
      assert.deepStrictEqual(commands(), [other]);
    });
  }
});

const SECRET = 'SECRET-7539';
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
// As the installer writes a settings file, so that bytes compare across an edit.
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const textOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const settingsOrEmpty = (file) => (fs.existsSync(file) ? readJson(file) : {});
const hooksOf = (settings) => Object.entries(settings.hooks || {})
  .flatMap(([event, groups]) => groups.flatMap((g) => g.hooks.map((h) => ({ event, hook: h }))));
const commandsOf = (settings) => hooksOf(settings).map(({ hook }) => hook.command);
const printed = (stdout, ...words) => splitLines(stdout).filter((line) => words.every((word) => line.includes(word)));
const slashed = (file) => file.split(path.sep).join('/');
const claudeSettings = (root) => path.join(root, '.claude', 'settings.json');

function sandbox(t) {
  const root = createTempDir('gsd-7539-');
  t.after(() => cleanup(root));
  return root;
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return slashed(file);
}
// Once per test: node restores in the order things were made, so a second mock or saved value would outlast the test.
const homeKept = new WeakSet();
const consoleHushed = new WeakSet();
/** `os.homedir()` is `home` until the test ends. */
function homeAt(t, home) {
  if (!homeKept.has(t)) {
    homeKept.add(t);
    const saved = ['HOME', 'USERPROFILE'].map((key) => [key, process.env[key]]);
    t.after(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
}
/** No console output until the test ends. */
function hush(t) {
  if (consoleHushed.has(t)) return;
  consoleHushed.add(t);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
}
const otherScript = (root, file) => write(path.join(root, 'other', 'hooks', file), '// another install\n');

const OWN_TIMEOUT = FIXTURE_HOOK_TIMEOUT_SECONDS + 600;

const callsOfKinds = (root, configDir, file) => KINDS.map(({ kind }) => `node "${pathOfKind(root, configDir, kind, file)}"`);

/** The hook tables over a config folder that holds every row's script, with the command this install writes for each. */
function tables(t, platform = 'linux') {
  const configDir = path.join(sandbox(t), '.claude');
  for (const row of SETTINGS_JSON_HOOK_ROWS) write(path.join(configDir, 'hooks', row.file), '');
  const hookOpts = { runtime: 'claude', platform };
  const own = (file) => buildHookCommand(configDir, file, hookOpts);
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  const run = (hooks) => {
    const [logged, warned] = [log.mock.callCount(), warn.mock.callCount()];
    const settings = { hooks: structuredClone(hooks) };
    applySettingsJsonHooks(settings, {
      runtime: 'claude', isGlobal: true, targetDir: configDir, postToolEvent: 'PostToolUse', hookEvents: 'claude',
      extendedHookEvents: [], hooksSurface: 'settings-json', hookOpts, localCmd: () => null, localShellCmd: () => null,
      updateCheckCommand: own('gsd-check-update.js'), contextMonitorCommand: own('gsd-context-monitor.js'),
      promptGuardCommand: own('gsd-prompt-guard.js'), readGuardCommand: own('gsd-read-guard.js'),
      readInjectionScannerCommand: own('gsd-read-injection-scanner.js'), configReloadCommand: null,
    });
    // finishInstall names the shell of the PowerShell commands before it writes the file.
    projectPowerShellHookShell(settings, configDir);
    const stdout = [...log.mock.calls.slice(logged), ...warn.mock.calls.slice(warned)]
      .map((c) => c.arguments.join(' ')).join('\n');
    return { settings, stdout };
  };
  return { configDir, own, run };
}

// [script, event, matcher as installed, a part of it (null where the matcher names one tool)]
const GUARD_ROWS = [
  ['gsd-prompt-guard.js', 'PreToolUse', 'Write|Edit', 'Edit'],
  ['gsd-read-guard.js', 'PreToolUse', 'Write|Edit', 'Write'],
  ['gsd-worktree-path-guard.js', 'PreToolUse', 'Write|Edit|MultiEdit', 'Edit'],
  ['gsd-agent-isolation-guard.js', 'PreToolUse', 'Agent|Task', 'Agent'],
  ['gsd-write-guard.js', 'PreToolUse', 'Write', null],
  ['gsd-read-injection-scanner.js', 'PostToolUse', 'Read', null],
];
// The groups of `event` that call `file`, as `{ matcher, hooks }` of that script only.
const groupsOf = (settings, event, file) => (settings.hooks[event] || [])
  .map((g) => ({ matcher: g.matcher, hooks: g.hooks.filter((h) => h.command.includes(file)) }))
  .filter((g) => g.hooks.length > 0);

describe('a reinstall restores the full coverage of the six guard rows (#7539)', () => {
  // Register, replace the row's registration by `change(matcher, hook)`, then register again.
  function reinstallOver(t, platform, event, file, change) {
    const { run } = tables(t, platform);
    const [group] = groupsOf(run({}).settings, event, file);
    assert.strictEqual(group.hooks[0].shell, platform === 'win32' ? 'powershell' : undefined, `${file}: the shell named`);
    const { settings, stdout } = run({ [event]: [change(group.matcher, group.hooks[0])] });
    const after = groupsOf(settings, event, file);
    assert.deepStrictEqual(groupsOf(run(settings.hooks).settings, event, file), after, `${file}: a third install changes nothing`);
    return { after, stdout, installed: group.hooks[0] };
  }

  for (const platform of ['linux', 'win32']) {
    for (const [file, event, matcher, part] of GUARD_ROWS) {
      test(`${platform}, ${file}: installed under ${matcher}; a condition of the user keeps his entry and adds GSD's`, (t) => {
        const { after, installed } = reinstallOver(t, platform, event, file, (m, hook) => {
          assert.strictEqual(m, matcher);
          return { matcher: m, hooks: [{ ...hook, if: 'Write(*.md)' }] };
        });
        const hooks = after.filter((g) => g.matcher === matcher).flatMap((g) => g.hooks);
        assert.deepStrictEqual(hooks.map((h) => h.if), ['Write(*.md)', undefined]);
        assert.strictEqual(hooks[1].command, installed.command);
      });

      test(`${platform}, ${file}: a wider matcher and a timeout of the user stay`, (t) => {
        const { after } = reinstallOver(t, platform, event, file,
          (m, hook) => ({ matcher: `${m}|NotebookEdit`, hooks: [{ ...hook, timeout: OWN_TIMEOUT }] }));
        assert.deepStrictEqual(after.map((g) => [g.matcher, g.hooks.map((h) => h.timeout)]),
          [[`${matcher}|NotebookEdit`, [OWN_TIMEOUT]]]);
      });

      test(`${platform}, ${file}: under a matcher that names another tool, GSD's own is added`, (t) => {
        const { after, installed } = reinstallOver(t, platform, event, file, (_m, hook) => ({ matcher: 'Nothing', hooks: [hook] }));
        assert.deepStrictEqual(after.map((g) => g.matcher), ['Nothing', matcher]);
        assert.strictEqual(after[1].hooks[0].command, installed.command);
      });

      if (part === null) continue;
      test(`${platform}, ${file}: a narrowed matcher is widened back, with a line`, (t) => {
        const { after, stdout } = reinstallOver(t, platform, event, file,
          (_m, hook) => ({ matcher: part, hooks: [{ ...hook, timeout: OWN_TIMEOUT }] }));
        assert.deepStrictEqual(after.map((g) => [g.matcher, g.hooks.map((h) => h.timeout)]), [[matcher, [OWN_TIMEOUT]]]);
        assert.ok(splitLines(stdout).some((line) => /Updated .+ registration \(#7539\)/.test(line)), stdout);
      });
    }
  }
});

describe('what an install does beside an entry of the user (#7539, #7540)', () => {
  const RELIED = 'relies on that entry and registered none of its own';
  const guardGroup = (hooks, matcher = 'Write') => ({ PreToolUse: [{ matcher, hooks }] });

  for (const [name, hook] of [
    ['args', (own) => ({ type: 'command', command: '/opt/launcher', args: [own] })],
    ['url', () => ({ type: 'http', url: 'http://127.0.0.1:1/hooks/gsd-check-update' })],
  ]) {
    test(`a row left to the user's ${name} entry is named, without its text`, (t) => {
      const { configDir, run } = tables(t);
      const entry = hook(path.join(configDir, 'hooks', 'gsd-check-update.js'));
      const { stdout } = run({ SessionStart: [{ hooks: [entry] }] });
      assert.strictEqual(printed(stdout, 'SessionStart', 'gsd-check-update.js', RELIED).length, 1, stdout);
      assert.ok(!stdout.includes('/opt/launcher') && !stdout.includes('127.0.0.1'));
    });
  }

  for (const [name, entry] of [
    ['another path', () => ({ matcher: 'Write', hooks: [hookOf('node "/nowhere/hooks/gsd-write-guard.js"')] })],
    ['`async`', (own) => ({ matcher: 'Write', hooks: [hookOf(own, { async: true })] })],
    ['`if`', (own) => ({ matcher: 'Write', hooks: [hookOf(own, { if: 'Write(*.md)' })] })],
    ['a narrower matcher', (own) => ({ matcher: 'Read', hooks: [hookOf(own)] })],
  ]) {
    test(`the write guard is registered beside a call with ${name}`, (t) => {
      const { own, run } = tables(t);
      const guard = own('gsd-write-guard.js');
      const full = run({ PreToolUse: [entry(guard)] }).settings.hooks.PreToolUse
        .filter((g) => g.matcher === 'Write')
        .flatMap((g) => g.hooks)
        .filter((h) => h.command === guard && !h.if && !h.async);
      assert.strictEqual(full.length, 1, name);
    });
  }

  for (const [name, extra] of [['with an `if`', { if: 'Write(x)' }], ['that is async', { async: true }]]) {
    test(`an own guard entry ${name}: GSD adds its own and says the script may run twice`, (t) => {
      const { own, run } = tables(t);
      const { stdout } = run(guardGroup([hookOf(own('gsd-write-guard.js'), extra)]));
      assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'under a condition or in the background', 'run twice').length, 1,
        stdout);
    });
  }

  for (const [name, value] of [['a string', '1'], ['null', null]]) {
    test(`a guard timeout that is ${name} stays, with a line`, (t) => {
      const { own, run } = tables(t);
      const { settings, stdout } = run(guardGroup([hookOf(own('gsd-write-guard.js'), { timeout: value })]));
      assert.strictEqual(hooksOf(settings).find(({ hook }) => hook.command === own('gsd-write-guard.js')).hook.timeout, value);
      assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'not a number').length, 1, stdout);
    });
  }

  test('GSD\'s own guard under a shorter timeout keeps it, with a line that names both', (t) => {
    const { own, run } = tables(t);
    const guard = (settings) => hooksOf(settings).find(({ hook }) => hook.command === own('gsd-write-guard.js')).hook;
    const installed = run({}).settings;
    const budget = guard(installed).timeout;
    guard(installed).timeout = 0.001;

    const { settings, stdout } = run(installed.hooks);

    assert.strictEqual(guard(settings).timeout, 0.001);
    assert.strictEqual(printed(stdout, 'gsd-write-guard.js', '0.001 s', `${budget} s`).length, 1, stdout);
  });

  for (const [name, extra, left] of [
    ['with no timeout leaves one call', {}, 1],
    ['with a timeout of the user stays beside it', { timeout: OWN_TIMEOUT }, 2],
  ]) {
    test(`a second spelling of GSD's own guard ${name}`, (t) => {
      const { configDir, run } = tables(t);
      const installed = run({}).settings;
      const spelled = hookOf(`node "${slashed(configDir)}/hooks/gsd-write-guard.js"`, extra);
      installed.hooks.PreToolUse.push({ matcher: 'Write', hooks: [spelled] });
      const guards = hooksOf(run(installed.hooks).settings)
        .filter(({ hook }) => hook.command.includes('gsd-write-guard.js'));
      assert.strictEqual(guards.length, left, JSON.stringify(guards));
    });
  }

  // #7539: one call may stand in for another of the same script only with the same timeout, or with a number at or above
  // the row's own. A row without a timeout of its own (the update check) has only the first.
  const GUARD = 'gsd-write-guard.js';
  const UPDATE = 'gsd-check-update.js';
  const ofFile = (settings, file) => hooksOf(settings).filter(({ hook }) => hook.command.includes(file)).map(({ hook }) => hook);
  const timeouts = (settings, file) => ofFile(settings, file).map((h) => (h.timeout === undefined ? 'none' : h.timeout));
  // A shell script in single quotes: with double quotes it is the very command the installer writes.
  // A JavaScript hook's second spelling is GSD's command of another node, which stands in for today's.
  const secondSpelling = (configDir, file, extra = {}, execPath = '/opt/other/bin/node') => hookOf(file.endsWith('.sh')
    ? `bash '${slashed(configDir)}/hooks/${file}'`
    : buildHookCommand(configDir, file, { runtime: 'claude', platform: 'linux', execPath }), extra);
  const hookIn = (settings, file) => hooksOf(settings).find(({ hook }) => hook.command.includes(file)).hook;

  for (const [name, value] of [['1 s', () => 1], ['the string "x"', () => 'x'], ['the row budget of a guard', (budget) => budget]]) {
    test(`an update check with a timeout of ${name} does not replace the untimed one`, (t) => {
      const { run } = tables(t);
      const installed = run({}).settings;
      const extra = value(hookIn(installed, GUARD).timeout);
      installed.hooks.SessionStart.push({ hooks: [{ ...hookIn(installed, UPDATE), timeout: extra }] });
      assert.deepStrictEqual(timeouts(run(installed.hooks).settings, UPDATE), ['none', extra]);
    });
  }

  for (const [name, value, stays] of [
    ['1 s', () => 1, false], ['-1', () => -1, false], ['one under the row budget', (b) => b - 1, false],
    ['the row budget', (b) => b, true], ['one over the row budget', (b) => b + 1, true],
    ['the string "x"', () => 'x', false], ['the string "NaN"', () => 'NaN', false],
    ['the string of the row budget', (b) => String(b), false], ['null', () => null, false],
  ]) {
    test(`an untimed second spelling beside the guard with a timeout of ${name}`, (t) => {
      const { configDir, run } = tables(t);
      const installed = run({}).settings;
      const own = hookIn(installed, GUARD);
      own.timeout = value(own.timeout);
      installed.hooks.PreToolUse.push({ matcher: 'Write', hooks: [secondSpelling(configDir, GUARD)] });
      assert.deepStrictEqual(timeouts(run(installed.hooks).settings, GUARD), stays ? [own.timeout] : [own.timeout, 'none']);
    });
  }

  for (const [name, before] of [['after', false], ['before', true]]) {
    test(`a second spelling of every row ${name} GSD's own call leaves GSD's call alone`, (t) => {
      const { configDir, own, run } = tables(t);
      const installed = run({}).settings;
      const clean = structuredClone(installed);
      // Each copy under the matcher of the row it repeats: under another one it is another registration.
      for (const [event, groups] of Object.entries(clean.hooks)) {
        for (const { matcher, hooks } of groups) {
          for (const hook of hooks) {
            const file = SETTINGS_JSON_HOOK_ROWS.find((row) => hook.command.includes(row.file)).file;
            const group = { ...(matcher === undefined ? {} : { matcher }), hooks: [secondSpelling(configDir, file)] };
            installed.hooks[event][before ? 'unshift' : 'push'](group);
          }
        }
      }
      const after = run(installed.hooks).settings;
      assert.deepStrictEqual(after, clean);
      assert.ok(ofFile(after, UPDATE).every((h) => h.command === own(UPDATE)));
      assert.deepStrictEqual(run(after.hooks).settings, after);
    });
  }

  test('of two second spellings and no call in this install\'s spelling, the first stays', (t) => {
    const { configDir, run } = tables(t);
    const first = secondSpelling(configDir, 'gsd-context-monitor.js');
    const second = secondSpelling(configDir, 'gsd-context-monitor.js', {}, '/opt/third/bin/node');
    const { settings } = run({ Stop: [{ hooks: [first, second] }] });
    assert.deepStrictEqual(settings.hooks.Stop, [{ hooks: [first] }]);
  });

  for (const [name, other] of [
    ['has an `if`', (c, own) => ({ ...own, if: 'Write(*.md)' })],
    ['is async', (c, own) => ({ ...own, async: true })],
    ['holds a key of the user', (c, own) => ({ ...own, note: 'mine' })],
    ['has another type', (c, own) => ({ ...own, type: 'prompt' })],
    ['is in the args form', (c) => ({ type: 'command', command: 'node', args: [path.join(c, 'hooks', GUARD)] })],
    ['only names the script', (c) => hookOf(`wc -l "${slashed(c)}/hooks/${GUARD}"`)],
    ['is in another folder', (c) => hookOf(`node "${otherScript(path.dirname(c), GUARD)}"`)],
  ]) {
    test(`a call that ${name} stays beside GSD's own`, (t) => {
      const { configDir, run } = tables(t);
      const installed = run({}).settings;
      const hook = other(configDir, hookIn(installed, GUARD));
      installed.hooks.PreToolUse.push({ matcher: 'Write', hooks: [hook] });
      const after = run(installed.hooks).settings;
      assert.strictEqual(after.hooks.PreToolUse.filter((g) => g.matcher === 'Write').flatMap((g) => g.hooks).length, 2);
    });
  }

  // The update check, whose calls no install rewrites: a guard's would become today's command first.
  test('a call that does not run the script stays beside GSD\'s own', (t) => {
    const { configDir, run } = tables(t);
    const installed = run({}).settings;
    installed.hooks.SessionStart.push({ hooks: [hookOf(`bash "${slashed(configDir)}/hooks/${UPDATE}"`)] });
    assert.strictEqual(ofFile(run(installed.hooks).settings, UPDATE).length, 2);
  });

  // #338: what the move leaves in the local file, and then the install over it, twice.
  const moveAndInstall = ({ configDir, run }, shared, local) => {
    mergeSharedGsdHooks(shared, local, () => true, (h) => comparedByScript(h, configDir, true, standsInFor(configDir, true, { platform: 'linux', runtime: 'claude' })));
    const after = run(local).settings;
    assert.deepStrictEqual(run(after.hooks).settings, after, 'a second install changes nothing');
    return after;
  };
  const SPELLINGS = [['the same', (c, own) => ({ ...own })], ['another', (c, own, file) => secondSpelling(c, file)]];
  // [shared timeout, local timeout, what stays of the guard, what stays of the update check]
  const MOVES = (budget) => [
    ['none', 0.001, [0.001, 'none'], [0.001, 'none']],
    ['none', null, [null, 'none'], [null, 'none']],
    ['none', -1, [-1, 'none'], [-1, 'none']],
    ['none', budget, [budget], [budget, 'none']],
    ['none', budget + 1, [budget + 1], [budget + 1, 'none']],
    ['none', 'none', ['none'], ['none']],
    [600, 0.001, [0.001, 600], [0.001, 600]],
    [600, null, [null, 600], [null, 600]],
    [600, 'x', ['x', 600], ['x', 600]],
    [600, -1, [-1, 600], [-1, 600]],
    [600, budget, [budget], [budget, 600]],
    [600, budget + 1, [budget + 1], [budget + 1, 600]],
    [600, 'none', [600], ['none', 600]],
    [600, 600, [600], [600]],
  ];
  for (const [file, event, matcher, column] of [[GUARD, 'PreToolUse', 'Write', 2], [UPDATE, 'SessionStart', undefined, 3]]) {
    for (const [spelling, spelled] of SPELLINGS) {
      test(`#338 move of ${file}, ${spelling} spelling: a shared call goes only when the local one may stand in`, (t) => {
        const made = tables(t);
        const own = { type: 'command', command: made.own(file) };
        const group = (hook, timeout) => ({ [event]: [{ ...(matcher ? { matcher } : {}),
          hooks: [timeout === 'none' ? hook : { ...hook, timeout }] }] });
        const budget = hookIn(made.run({}).settings, GUARD).timeout;
        for (const row of MOVES(budget)) {
          const [shared, local] = row;
          const after = moveAndInstall(made,
            group(spelled(made.configDir, own, file), shared), group(own, local));
          assert.deepStrictEqual(timeouts(after, file), row[column], `shared ${shared}, local ${local}`);
        }
      });
    }
  }

  // The older, narrower matcher of a row is widened on reinstall: an entry that already stands there replaces it only
  // under the same rule.
  for (const [name, held, narrow, stays] of [
    ['0.001 s', () => 0.001, (b) => b, (b) => [0.001, b]],
    ['the string "x"', () => 'x', (b) => b, (b) => ['x', b]],
    ['null', () => null, (b) => b, (b) => [null, b]],
    ['the row budget', (b) => b, (b) => b, (b) => [b]],
    ['the row budget, the narrower one with 600 s', (b) => b, () => 600, (b) => [b]],
  ]) {
    test(`a guard under an older matcher beside one with a timeout of ${name}`, (t) => {
      const { run } = tables(t);
      const installed = run({}).settings;
      const own = hookIn(installed, 'gsd-prompt-guard.js');
      const budget = own.timeout;
      own.timeout = held(budget);
      installed.hooks.PreToolUse.push({ matcher: 'Edit', hooks: [{ ...own, timeout: narrow(budget) }] });
      assert.deepStrictEqual(timeouts(run(installed.hooks).settings, 'gsd-prompt-guard.js'), stays(budget));
    });
  }

  // A timer holds 2147483647 ms: a larger timeout runs out at once, and JSON reads `1e999` as Infinity, written back
  // as null. Neither stands in for a call that works.
  for (const [text, holds] of [['2147483', true], ['2147484', false], ['1e999', false]]) {
    const value = JSON.parse(text);

    test(`an untimed second spelling beside the guard with a timeout of ${text}`, (t) => {
      const { configDir, run } = tables(t);
      const installed = run({}).settings;
      hookIn(installed, GUARD).timeout = value;
      installed.hooks.PreToolUse.push({ matcher: 'Write', hooks: [secondSpelling(configDir, GUARD)] });
      const { settings, stdout } = run(installed.hooks);
      assert.deepStrictEqual(timeouts(settings, GUARD), holds ? [value] : [value, 'none']);
      assert.strictEqual(printed(stdout, GUARD, 'may not honor').length, holds ? 0 : 1, stdout);
    });

    test(`#338 move beside a local guard with a timeout of ${text}`, (t) => {
      const made = tables(t);
      const own = hookOf(made.own(GUARD));
      const group = (hook) => ({ PreToolUse: [{ matcher: 'Write', hooks: [hook] }] });
      const after = moveAndInstall(made, group(secondSpelling(made.configDir, GUARD)), group({ ...own, timeout: value }));
      assert.deepStrictEqual(timeouts(after, GUARD), holds ? [value] : [value, 'none']);
    });

    test(`a guard under an older matcher beside one with a timeout of ${text}`, (t) => {
      const { run } = tables(t);
      const installed = run({}).settings;
      const own = hookIn(installed, 'gsd-prompt-guard.js');
      const budget = own.timeout;
      own.timeout = value;
      installed.hooks.PreToolUse.push({ matcher: 'Edit', hooks: [{ ...own, timeout: budget }] });
      assert.deepStrictEqual(timeouts(run(installed.hooks).settings, 'gsd-prompt-guard.js'), holds ? [value] : [value, budget]);
    });
  }

  // Equal timeouts are equal by value: two reads of one file give two objects.
  for (const text of ['{"a":1}', '[120]']) {
    test(`a shared guard with a timeout of ${text}, put back twice, is in the local file once`, (t) => {
      const { configDir } = tables(t);
      const shared = () => ({ PreToolUse: [{ matcher: 'Write',
        hooks: [secondSpelling(configDir, GUARD, { timeout: JSON.parse(text) })] }] });
      const local = {};
      for (let i = 0; i < 2; i++) mergeSharedGsdHooks(shared(), local, () => true, (h) => comparedByScript(h, configDir, true, standsInFor(configDir, true, { platform: 'linux', runtime: 'claude' })));
      assert.strictEqual(hooksOf({ hooks: local }).length, 1);
    });

    test(`two calls of the guard with a timeout of ${text} are one`, (t) => {
      const { configDir, own, run } = tables(t);
      const installed = run({}).settings;
      hookIn(installed, GUARD).timeout = JSON.parse(text);
      installed.hooks.PreToolUse.push({ matcher: 'Write', hooks: [secondSpelling(configDir, GUARD, { timeout: JSON.parse(text) })] });
      assert.deepStrictEqual(ofFile(run(installed.hooks).settings, GUARD).map((h) => h.command), [own(GUARD)]);
    });
  }

  // Two scripts may be links to one file; each keeps its own call. A file link needs a privilege on Windows.
  const linkRowsToOneFile = (configDir) => {
    for (const row of SETTINGS_JSON_HOOK_ROWS.filter((r) => r.file !== GUARD)) {
      const file = path.join(configDir, 'hooks', row.file);
      fs.unlinkSync(file);
      fs.symlinkSync(path.join(configDir, 'hooks', GUARD), file);
    }
  };

  test('rows whose scripts are links to one file keep one call each', { skip: process.platform === 'win32' }, (t) => {
    const { configDir, run } = tables(t);
    const clean = run({}).settings;
    linkRowsToOneFile(configDir);
    const once = run(clean.hooks).settings;
    assert.deepStrictEqual(once, clean);
    assert.deepStrictEqual(run(once.hooks).settings, clean);
  });

  test('#338 move: a script that is a link to the file of a local call is still added', { skip: process.platform === 'win32' }, (t) => {
    const { configDir, own } = tables(t);
    linkRowsToOneFile(configDir);
    const local = { SessionStart: [{ hooks: [hookOf(own(UPDATE))] }] };
    mergeSharedGsdHooks({ SessionStart: [{ hooks: [hookOf(own('gsd-session-state.sh'))] }] }, local, () => true,
      (h) => comparedByScript(h, configDir, true, standsInFor(configDir, true, { platform: 'linux', runtime: 'claude' })));
    assert.deepStrictEqual(commandsOf({ hooks: local }), [own(UPDATE), own('gsd-session-state.sh')]);
  });

  test('an args entry does not keep a guard row', (t) => {
    const { configDir, run } = tables(t);
    const { settings } = run(guardGroup([
      { type: 'command', command: 'sha256sum', args: [path.join(configDir, 'hooks', 'gsd-write-guard.js')] },
      hookOf('node "/nowhere/hooks/gsd-write-guard.js"'),
    ]));
    const hooks = settings.hooks.PreToolUse.flatMap((g) => g.hooks)
      .filter((h) => !h.args && h.command.includes('gsd-write-guard.js') && !h.command.includes('/nowhere/'));
    assert.strictEqual(hooks.length, 1);
  });

  test('a guard added beside an args entry and beside an existing other path says each may run twice', (t) => {
    const { configDir, run } = tables(t);
    const { stdout } = run(guardGroup([
      { type: 'command', command: 'node', args: [path.join(configDir, 'hooks', 'gsd-write-guard.js')] },
      hookOf(`node "${otherScript(path.dirname(configDir), 'gsd-write-guard.js')}"`),
    ]));
    assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'in args or url', 'run twice').length, 1, stdout);
    assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'in another folder', 'run twice').length, 1, stdout);
  });

  test('a row left to an args entry says so also beside a call of a dead path', (t) => {
    const { configDir, run } = tables(t);
    const { stdout } = run({ SessionStart: [{ hooks: [
      { type: 'command', command: '/opt/launcher', args: [path.join(configDir, 'hooks', 'gsd-check-update.js')] },
      hookOf('node "/nowhere/hooks/gsd-check-update.js"'),
    ] }] });
    assert.strictEqual(printed(stdout, 'gsd-check-update.js', 'relies on that entry').length, 1, stdout);
    assert.ok(!stdout.includes('/opt/launcher') && !stdout.includes('/nowhere/'));
  });

  for (const [name, exists] of [['is there', true], ['is missing', false]]) {
    test(`gsd-check-update.sh, the script ${name}: the entry is retired`, (t) => {
      const root = sandbox(t);
      const file = path.join(root, '.claude', 'hooks', 'gsd-check-update.sh');
      if (exists) write(file, '# retired\n');
      t.mock.method(console, 'log', () => {});
      const after = cleanupOrphanedHooks({ hooks: { SessionStart: [{ hooks: [hookOf(`bash "${slashed(file)}"`)] }] } },
        { installDir: path.join(root, '.claude') });
      assert.strictEqual(after.hooks, undefined);
    });
  }
});

describe('the retired un-prefixed statusline.js is GSD\'s only in the install\'s own hooks folder (#7539)', () => {
  const installDir = '/u/.claude';
  const clean = (settings) => cleanupOrphanedHooks(structuredClone(settings), { installDir, isGlobal: false });

  for (const [name, hook] of [
    ['a command', { type: 'command', command: 'node /proj/hooks/statusline.js' }],
    ['the args form', { type: 'command', command: 'node', args: ['/proj/hooks/statusline.js'] }],
    ['backslashes', { type: 'command', command: String.raw`node "C:\proj\hooks\statusline.js"` }],
  ]) {
    test(`a user's own hook stays: ${name}`, () => {
      const settings = { hooks: { Stop: [{ hooks: [hook] }] }, statusLine: hook };
      assert.deepStrictEqual(clean(settings), settings);
    });
  }

  test('the install\'s own is removed from hooks and its statusLine is rewritten', () => {
    const command = 'node "/u/.claude/hooks/statusline.js"';
    const after = clean({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] },
      statusLine: { type: 'command', command } });
    assert.strictEqual(after.hooks, undefined);
    assert.strictEqual(after.statusLine.command, 'node "/u/.claude/hooks/gsd-statusline.js"');
  });
});

describe('the statusLine that calls a `statusline.js` in the install\'s hooks folder (#7539)', () => {
  const run = (t, content) => {
    const dir = sandbox(t);
    const script = path.join(dir, 'hooks', 'statusline.js');
    if (content !== null) {
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, content);
    }
    const command = `node "${script.split(path.sep).join('/')}"`;
    const settings = cleanupOrphanedHooks({ statusLine: { type: 'command', command } }, { installDir: dir, isGlobal: false });
    return { before: command, after: settings.statusLine.command };
  };
  test('a file of the user\'s stays', (t) => {
    const { before, after } = run(t, '// my own statusline\n');
    assert.strictEqual(after, before);
  });
  for (const [name, content] of [['GSD\'s old file', '// Claude Code Statusline - GSD Edition\n'], ['no file', null]]) {
    test(`with ${name} it is moved to gsd-statusline.js`, (t) => {
      assert.ok(run(t, content).after.endsWith('/hooks/gsd-statusline.js"'));
    });
  }
});

describe('what this install writes is read back as its own working call (#7539)', () => {
  // The portable Windows form spells a folder under the home folder as `"$HOME/…"`.
  for (const platform of ['linux', 'win32']) {
    for (const portableHooks of [false, true]) {
      for (const dir of [path.join(os.homedir(), '.claude'), '/srv/a b$c/.claude']) {
        test(`${platform}, portable ${portableHooks}, ${path.basename(path.dirname(dir))}`, () => {
          const command = buildHookCommand(dir, 'gsd-write-guard.js',
            { platform, portableHooks, runtime: 'claude', homeDir: os.homedir() });
          assert.strictEqual(gsdHookCallFile({ command }, { installDir: dir }), 'gsd-write-guard.js', command);
          assert.strictEqual(gsdHookWorks({ command }, { installDir: dir }), true, command);
        });
      }
    }
  }

  // A backtick or `$(` in the folder's name must not hide the command from the step that names its shell.
  for (const name of ['a`b', 'a$b`c d', 'a$(x)b']) {
    test(`the PowerShell command under ${JSON.stringify(name)} gets its shell`, () => {
      const dir = `/srv/${name}/.claude`;
      const command = buildHookCommand(dir, 'gsd-write-guard.js', { platform: 'win32', runtime: 'claude' });
      const settings = { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [hookOf(command)] }] } };
      projectPowerShellHookShell(settings, dir);
      assert.strictEqual(settings.hooks.PreToolUse[0].hooks[0].shell, 'powershell', command);
    });
  }

  // Each name alone; the installs below use them all in one folder name.
  for (const name of ['a$b', 'a`b', 'a"b', 'a b']) {
    for (const [runtime, file] of [['claude', 'gsd-write-guard.js'], ['codex', 'gsd-check-update.js']]) {
      for (const platform of ['linux', 'win32']) {
        test(`${runtime} on ${platform} under ${JSON.stringify(name)}`, () => {
          const dir = `/srv/${name}/.${runtime}`;
          const command = buildHookCommand(dir, file, { platform, runtime, homeDir: os.homedir() });
          assert.strictEqual(gsdHookCallFile({ command }, { installDir: dir }), file, command);
          assert.strictEqual(gsdHookWorks({ command }, { installDir: dir }), true, command);
        });
      }
    }
  }
});

describe('the Windows .sh reconcile takes this install\'s scripts only (#3329, #7539)', () => {
  // The install stages the scripts before it reconciles, so the file is on disk; a call with no file stays as written.
  const installed = (t) => {
    const installDir = slashed(path.join(sandbox(t), '.claude'));
    fs.mkdirSync(path.join(installDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'hooks', 'gsd-session-state.sh'), '');
    return {
      installDir,
      expected: `"${installDir}/hooks/gsd-session-state.sh"`,
      legacy: `bash "${installDir}/hooks/gsd-session-state.sh"`,
    };
  };
  const run = ({ installDir, expected }, ...commands) => {
    const settings = { hooks: { SessionStart: [{ hooks: commands.map((command) => ({ type: 'command', command })) }] } };
    reconcileManagedShellHookCommands(settings, { 'gsd-session-state.sh': expected },
      { platform: 'win32', runtime: 'claude', installDir, isGlobal: true });
    return settings.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command));
  };

  test('another folder\'s existing script stays as written', (t) => {
    const other = `bash "${slashed(otherScript(sandbox(t), 'gsd-session-state.sh'))}"`;
    const own = installed(t);
    assert.deepStrictEqual(run(own, other, own.legacy), [other, own.expected]);
  });
  test('it never leaves two equal commands', (t) => {
    const own = installed(t);
    assert.deepStrictEqual(run(own, own.legacy, own.expected), [own.expected]);
    assert.deepStrictEqual(run(own, own.legacy, `bash.exe "${own.installDir}/hooks/gsd-session-state.sh"`), [own.expected]);
  });
});

// The budget an older installer gave a blocking guard (#3981).
const LEGACY_GUARD_BUDGET_S = 5;

// Every place that changes a hook asks whether it is this install's: a script in its hooks folder or one that is gone.
// Another folder's script and an unreadable path are not. Each place below fails here when it does not ask.
// A place marked `leavesGone` would rewrite or strengthen the entry: it leaves a call with no file as written.
const KINDS = [
  { kind: 'own', ours: true },
  { kind: 'dead', ours: true },
  { kind: 'another folder', ours: false },
  { kind: 'unresolved', ours: false },
];

/** A config folder with `file` in its hooks, and the path of `file` of each kind. */
function installWith(t, file) {
  const root = sandbox(t);
  const configDir = path.join(root, '.claude');
  fs.mkdirSync(path.join(configDir, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hooks', file), '');
  return { root, configDir, at: (kind) => pathOfKind(root, configDir, kind, file) };
}

function pathOfKind(root, configDir, kind, file) {
  if (kind === 'own') return slashed(path.join(configDir, 'hooks', file));
  if (kind === 'dead') return slashed(path.join(root, 'nowhere', 'hooks', file));
  if (kind === 'another folder') return slashed(otherScript(root, file));
  return `$TEAM_HOOKS/hooks/${file}`;
}

/** The hook tables over `hooks`, with no command to register unless `commands` gives one. */
function applyTables(t, configDir, hooks, { commands = {}, ...extra } = {}) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const settings = { hooks };
  applySettingsJsonHooks(settings, {
    runtime: 'claude', isGlobal: true, targetDir: configDir, postToolEvent: 'PostToolUse', hookEvents: 'claude',
    extendedHookEvents: [], hooksSurface: 'settings-json', hookOpts: { runtime: 'claude', platform: 'linux' },
    localCmd: () => null, localShellCmd: () => null, ...commands, ...extra,
  });
  return settings;
}

const hookOf = (command, extra = {}) => ({ type: 'command', command, ...extra });
// By path, not by command: this install's own entry may be rewritten to the command written today.
const entriesOf = (settings, event, script) => (settings.hooks[event] || [])
  .flatMap((g) => g.hooks.map((hook) => ({ group: g, hook }))).filter(({ hook }) => hook.command.includes(script));

const PLACES = [
  {
    place: 'the node runner rewrite',
    leavesGone: true,
    file: 'gsd-write-guard.js',
    changes: (t, { configDir }, script) => {
      const settings = { hooks: { PreToolUse: [{ hooks: [hookOf(`/opt/pinned/bin/node "${script}"`)] }] } };
      return rewriteLegacyManagedNodeHookCommands(settings, '"/usr/bin/node"',
        { platform: 'linux', runtime: 'claude', installDir: configDir, isGlobal: true });
    },
  },
  {
    place: 'the Windows .sh reconcile',
    leavesGone: true,
    file: 'gsd-session-state.sh',
    changes: (t, { configDir }, script) => reconcileManagedShellHookCommands(
      { hooks: { SessionStart: [{ hooks: [hookOf(`bash "${script}"`)] }] } },
      { 'gsd-session-state.sh': `"${slashed(configDir)}/hooks/gsd-session-state.sh"` },
      { platform: 'win32', runtime: 'claude', installDir: configDir, isGlobal: true }),
  },
  {
    place: 'the blocking guard budget (#3981)',
    leavesGone: true,
    file: 'gsd-write-guard.js',
    changes: (t, { configDir }, script) => {
      const command = `node "${script}"`;
      const settings = applyTables(t, configDir, { PreToolUse: [{ matcher: 'Write', hooks: [hookOf(command, { timeout: LEGACY_GUARD_BUDGET_S })] }] });
      return entriesOf(settings, 'PreToolUse', script)[0].hook.timeout !== LEGACY_GUARD_BUDGET_S;
    },
  },
  {
    place: 'the matcher repair',
    leavesGone: true,
    file: 'gsd-prompt-guard.js',
    changes: (t, { configDir }, script) => {
      const command = `node "${script}"`;
      const settings = applyTables(t, configDir, { PreToolUse: [{ matcher: 'Edit', hooks: [hookOf(command)] }] });
      return entriesOf(settings, 'PreToolUse', script)[0].group.matcher !== 'Edit';
    },
  },
  {
    place: 'the matcher an older installer omitted, beside an own call in one group',
    leavesGone: true,
    file: 'gsd-context-monitor.js',
    changes: (t, { configDir }, script) => {
      const command = `bun "${script}"`;
      const own = `node "${slashed(configDir)}/hooks/gsd-context-monitor.js"`;
      const settings = applyTables(t, configDir, { PostToolUse: [{ hooks: [hookOf(own), hookOf(command)] }] },
        { commands: { contextMonitorCommand: own } });
      return entriesOf(settings, 'PostToolUse', script).find(({ hook }) => hook.command.startsWith('bun')
        || script.startsWith(slashed(configDir))).group.matcher !== undefined;
    },
  },
  {
    place: 'the repeated-call drop',
    file: 'gsd-check-update.js',
    changes: (t, { configDir }, script) => {
      const command = `node "${script}"`;
      const settings = applyTables(t, configDir, { SessionStart: [{ hooks: [hookOf(command), hookOf(command)] }] });
      return entriesOf(settings, 'SessionStart', script).length !== 2;
    },
  },
  {
    place: 'the context monitor removal (#4840)',
    file: 'gsd-context-monitor.js',
    changes: (t, { configDir }, script) => {
      const command = `node "${script}"`;
      const settings = applyTables(t, configDir, { PostToolUse: [{ hooks: [hookOf(command)] }] }, { contextWarnings: false });
      return entriesOf(settings, 'PostToolUse', script).length === 0;
    },
  },
  {
    place: 'the retired hook removal',
    file: 'gsd-notify.sh',
    changes: (t, { configDir }, script) => {
      t.mock.method(console, 'log', () => {});
      const settings = { hooks: { Stop: [{ hooks: [hookOf(`bash "${script}"`)] }] } };
      return cleanupOrphanedHooks(settings, { installDir: configDir, isGlobal: true }).hooks === undefined;
    },
  },
];

describe('every place that changes a hook asks whether it is this install\'s (#7539)', () => {
  for (const { place, file, changes, leavesGone } of PLACES) {
    for (const { kind, ours } of KINDS) {
      const changed = ours && !(leavesGone && kind === 'dead');
      test(`${place}, ${kind}: ${changed ? 'changed' : 'left'}`, (t) => {
        const install = installWith(t, file);
        assert.strictEqual(changes(t, install, install.at(kind)), changed);
      });
    }
  }
});

describe('where a script is (#7539)', () => {
  const place = (configDir, script) => gsdScriptPlace({ command: `node "${script}"` }, configDir, true);
  const touch = (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    return slashed(file);
  };

  test('only a script directly in the config folder\'s hooks/ is this install\'s', (t) => {
    const root = sandbox(t);
    const configDir = path.join(root, '.claude');
    const name = 'gsd-write-guard.js';
    assert.strictEqual(place(configDir, touch(path.join(configDir, 'hooks', name))), 'own');
    assert.strictEqual(place(configDir, touch(path.join(configDir, '..old', 'hooks', name))), 'other');
    assert.strictEqual(place(configDir, touch(path.join(configDir, 'hooks', 'old', name))), null);
    assert.strictEqual(place(configDir, touch(path.join(root, 'hooks', name))), 'other');
    assert.strictEqual(place(configDir, touch(path.join(root, '.claude..', 'hooks', name))), 'other');
  });
});

describe('a command and a hooks folder, read as this install\'s (#7539)', () => {
  for (const execPath of ['/opt/a"b/node', '/opt/a\\"b/node', '/opt/"/node']) {
    test(`the command built with the node path ${execPath} is read back`, () => {
      for (const configDir of ['/u/.claude', '/u/a"b/.claude']) {
        const command = buildHookCommand(configDir, 'gsd-write-guard.js', { platform: 'darwin', runtime: 'claude', execPath });
        assert.notStrictEqual(gsdHookCallPath({ command }, { installDir: configDir }), null, command);
      }
    });
  }

  test('a hooks folder linked elsewhere still holds this install\'s scripts', { skip: process.platform === 'win32' }, (t) => {
    const root = sandbox(t);
    const configDir = path.join(root, '.claude');
    fs.mkdirSync(path.join(root, 'dotfiles'), { recursive: true });
    fs.mkdirSync(configDir);
    fs.symlinkSync(path.join(root, 'dotfiles'), path.join(configDir, 'hooks'));
    fs.writeFileSync(path.join(configDir, 'hooks', 'gsd-write-guard.js'), '');
    const settings = { hooks: { PreToolUse: [{ hooks: [hookOf(`/opt/pinned/bin/node "${configDir}/hooks/gsd-write-guard.js"`)] }] } };

    assert.strictEqual(rewriteLegacyManagedNodeHookCommands(settings, '"/usr/bin/node"',
      { platform: 'linux', runtime: 'claude', installDir: configDir, isGlobal: true }), true);
  });
});

describe('what else the review asked (#7539)', () => {
  test('a url that is not http or https does not register', () => {
    assert.strictEqual(registersHook({ type: 'http', url: 'file:///hooks/gsd-write-guard' }, 'gsd-write-guard', '/u/.claude', true), false);
  });
  test('a command that already holds the reader\'s marker is read as written', () => {
    const command = 'node "/u/.claude/hooks/gsd-write-guard.js" # /__gsd0__';
    assert.strictEqual(isManagedHookCommand(command, { surface: 'settings-json', installDir: '/u/.claude' }), false);
    assert.strictEqual(isManagedHookCommand('node /__gsd0__/hooks/gsd-write-guard.js',
      { surface: 'settings-json', installDir: '/u/.claude' }), true);
  });
  test('a long run of underscores after the marker\'s text does not change the reading', () => {
    const held = `/__gsd${'_'.repeat(100000)}0__/hooks/gsd-write-guard.js`;
    assert.strictEqual(isManagedHookCommand(`node ${held}`, { surface: 'settings-json', installDir: '/u/.claude' }), true);
    assert.strictEqual(isManagedHookCommand(`node /u/.claude/hooks/gsd-write-guard.js # ${held}`,
      { surface: 'settings-json', installDir: '/u/.claude' }), false);
  });
});

describe('a guard entry GSD cannot repair (#7539)', () => {
  for (const [name, script, command, why] of [
    ['the script is missing', false, 'node own', 'did not find the script'],
    ['no command can be built', true, null, 'cannot build its command'],
  ]) {
    test(`a guard entry when ${name}: one line, the entry unchanged`, (t) => {
      const targetDir = sandbox(t);
      if (script) {
        fs.mkdirSync(path.join(targetDir, 'hooks'));
        fs.writeFileSync(path.join(targetDir, 'hooks', 'gsd-write-guard.js'), '');
      }
      const entry = { matcher: 'Write', hooks: [{ type: 'command', command: `node "${slashed(targetDir)}/hooks/gsd-write-guard.js"` }] };
      const settings = { hooks: { PreToolUse: [structuredClone(entry)] } };
      t.mock.method(console, 'log', () => {});
      const warned = t.mock.method(console, 'warn', () => {});

      applySettingsJsonHooks(settings, {
        runtime: 'claude', isGlobal: false, targetDir, postToolEvent: 'PostToolUse', hookEvents: 'claude',
        extendedHookEvents: [], hooksSurface: 'settings-json', hookOpts: { runtime: 'claude' },
        writeGuardCommand: command, localCmd: () => command, localShellCmd: () => null,
      });

      assert.deepStrictEqual(settings.hooks.PreToolUse[0], entry);
      const lines = warned.mock.calls.map((c) => c.arguments[0]).filter((l) => l.includes('an entry for gsd-write-guard.js'));
      assert.strictEqual(lines.length, 1);
      assert.ok(lines[0].includes(why), lines[0]);
    });
  }
});

describe('the list of GSD hook names (#7539)', () => {
  test('every hook file GSD ships or registers has its name in the list', () => {
    const repo = path.join(__dirname, '..');
    const { HOOKS_TO_COPY } = require('../scripts/build-hooks.js');
    const { MANAGED_HOOKS } = require('../hooks/managed-hooks-registry.cjs');
    const surface = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
    const registered = [...surface.SETTINGS_JSON_HOOK_ROWS, ...surface.SETTINGS_JSON_EXTENDED_ROWS].map((row) => row.file);
    const files = fs.readdirSync(path.join(repo, 'hooks')).filter((file) => /\.(?:js|sh)$/.test(file));
    const scripts = [...HOOKS_TO_COPY, ...MANAGED_HOOKS].filter((file) => /\.(?:js|sh)$/.test(file));
    assert.deepStrictEqual([...new Set([...files, ...scripts, ...registered])].filter((file) => !isGsdHookName(file)), []);
    assert.deepStrictEqual(SHIPPED_HOOK_FILES.filter((file) => file.endsWith('.cmd') === false && !files.includes(file)), []);
    assert.strictEqual(isGsdHookName('gsd-mine.js'), false);
  });
});

// Real installs and uninstalls, as a user runs them. An install takes seconds (#7539: the Windows lane), so the rows
// below share sandboxes: each scenario runs once, keeps what it saw, and every test reads its own row of that. This
// file may spawn the installer 45 times; a new row joins a scenario or asks a module.
const sharedRoots = [];
after(() => sharedRoots.forEach((root) => cleanup(root)));
function sharedRoot(name = null) {
  const root = createTempDir('gsd-7539-');
  sharedRoots.push(root);
  if (name === null) return root;
  const named = path.join(root, name);
  fs.mkdirSync(named);
  return named;
}
/** `build`, run by the first test that asks; a failure is every asking test's failure. */
function once(build) {
  let done = null;
  return () => {
    if (done === null) {
      try {
        done = { value: build() };
      } catch (error) {
        done = { error };
      }
    }
    if (done.error) throw done.error;
    return done.value;
  };
}

// Every character a shell reads specially, in one folder name. Windows cannot create a `"`.
const SPECIAL_NAME = process.platform === 'win32' ? 'a$b`c d' : 'a$b`c"d e';

const installAt = (root, { runtime = 'claude', scope = 'global', flags = [], extraEnv = {} } = {}) => runMinimalInstall({
  runtime, scope, root, extraArgs: ['--no-sdk', ...flags], extraEnv,
});

// A `gsd-*` file of the user's in hooks/, and a plugin's copy of a shipped name below the config folder.
const USER_FILES = [['mine', 'hooks/gsd-mine.js'], ['plugin', 'plugins/x/hooks/gsd-write-guard.js']];
/** Put those files and calls of them into an installed config folder; `seen` says what is left of them. */
function seedUserFiles(configDir, settingsFile) {
  const entries = USER_FILES.flatMap(([, file]) => ['node', 'bun'].map((runner) => (
    hookOf(`${runner} "${slashed(configDir)}/${file}"`, { timeout: FIXTURE_HOOK_TIMEOUT_SECONDS }))));
  for (const [label, file] of USER_FILES) write(path.join(configDir, file), `// ${label}\n`);
  const seeded = readJson(settingsFile);
  seeded.hooks ??= {};
  (seeded.hooks.Stop ??= []).push({ hooks: entries });
  writeJson(settingsFile, seeded);
  const mine = (hook) => entries.some((entry) => entry.command === hook.command);
  const seen = () => ({
    entries: hooksOf(readJson(settingsFile)).map(({ hook }) => hook).filter(mine),
    files: USER_FILES.map(([, file]) => textOf(path.join(configDir, file))),
  });
  const removeFiles = () => USER_FILES.forEach(([, file]) => cleanup(path.join(configDir, file)));
  const restoreFiles = () => USER_FILES.forEach(([label, file]) => write(path.join(configDir, file), `// ${label}\n`));
  return { entries, mine, seen, removeFiles, restoreFiles };
}
function assertUserFilesKept({ entries }, seen, when) {
  assert.deepStrictEqual(seen.entries, entries, when);
  assert.deepStrictEqual(seen.files, USER_FILES.map(([label]) => `// ${label}\n`), when);
}

// Claude, global, in a folder whose name a shell reads specially, over hooks that only name a script.
const userHooks = () => ({
  PreToolUse: [{ matcher: 'Write', hooks: [
    { type: 'command', command: `echo ${SECRET} checked gsd-write-guard.js >> /dev/null`, timeout: FIXTURE_HOOK_TIMEOUT_SECONDS },
  ] }],
  PostToolUse: [{ hooks: [{ type: 'command', command: `sha256sum hooks/gsd-context-monitor.js # ${SECRET}` }] }],
});
const EVIL_EVENT = 'Evil\u001b[31m\u202e';
const named = once(() => {
  const root = sharedRoot(SPECIAL_NAME);
  const file = claudeSettings(root);
  const user = userHooks();
  write(file, JSON.stringify({ hooks: user }));
  const first = installAt(root);
  const installed = readJson(file);

  // One hand-written `$HOME` call among absolute ones; a second install over it.
  const edited = structuredClone(installed);
  const handWritten = 'node "$HOME/.claude/hooks/gsd-check-update.js"';
  hooksOf(edited).find(({ hook }) => hook.command.includes('gsd-check-update.js')).hook.command = handWritten;
  writeJson(file, edited);
  const editedBytes = textOf(file);
  const second = installAt(root);
  const secondBytes = textOf(file);

  const beforeRemoval = readJson(file);
  beforeRemoval.hooks[EVIL_EVENT] = [{ hooks: [hookOf('cat gsd-write-guard.js')] }];
  writeJson(file, beforeRemoval);
  const removed = installAt(root, { flags: ['--uninstall'] });
  return { user, first, installed, second, handWritten, editedBytes, secondBytes, removed, after: readJson(file) };
});

// Claude, global, in a config folder outside the home folder.
const rounds = once(() => {
  const root = sharedRoot();
  const home = sharedRoot();
  const configDir = path.join(root, '.claude');
  const file = claudeSettings(root);
  const run = (flags = [], env = {}) => installAt(root, { flags, extraEnv: { ...isolatedEnv({ home }), ...env } });
  run();
  const clean = readJson(file);
  // The installed folder as it is now; moved elsewhere once this one is gone, it is a renamed config folder.
  const snapshot = sharedRoot();
  fs.cpSync(configDir, path.join(snapshot, '.claude'), { recursive: true });

  const user = seedUserFiles(configDir, file);
  const link = path.join(root, 'link');
  fs.symlinkSync(root, link, 'junction');
  const settings = readJson(file);
  const rowHook = (row, event) => structuredClone(groupsOf(clean, event, row)[0].hooks[0]);
  const narrowed = GUARD_ROWS.filter(([, , , part]) => part !== null)
    .map(([row, event, , part]) => ({ matcher: part, hooks: [{ ...rowHook(row, event), timeout: OWN_TIMEOUT }] }));
  const projectGuard = 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-write-guard.js';
  const linkArgs = { type: 'command', command: '/opt/launcher', args: [path.join(link, '.claude', 'hooks', 'gsd-check-update.js')] };
  const linkGuard = `node "${slashed(link)}/.claude/hooks/gsd-read-injection-scanner.js"`;
  const dead = 'node "/nowhere/hooks/gsd-context-monitor.js"';
  const intel = `node "${write(path.join(configDir, 'hooks', 'gsd-intel-index.js'), '// removed\n')}"`;
  const retiredSh = `bash "${write(path.join(configDir, 'hooks', 'gsd-check-update.sh'), '# retired\n')}"`;
  // Every blocking guard the rows above do not hold goes back to the old budget (#3981).
  const slow = hooksOf(clean).filter(({ hook }) => hook.timeout === 120)
    .map(({ hook }) => hook.command)
    .filter((command) => !GUARD_ROWS.some(([row]) => command.includes(row)));
  const conditional = { ...rowHook('gsd-write-guard.js', 'PreToolUse'), if: 'Write(*.md)' };
  settings.hooks = {
    PreToolUse: [
      ...narrowed,
      { matcher: 'Write', hooks: [conditional] },
      { matcher: 'Write', hooks: [hookOf(projectGuard)] },
      ...(settings.hooks.PreToolUse || []).flatMap((g) => {
        const hooks = g.hooks.filter((h) => slow.includes(h.command)).map((h) => ({ ...h, timeout: LEGACY_GUARD_BUDGET_S }));
        return hooks.length > 0 ? [{ matcher: g.matcher, hooks }] : [];
      }),
    ],
    PostToolUse: [{ matcher: 'Read', hooks: [hookOf(linkGuard)] }, { hooks: [hookOf(dead)] }],
    SessionStart: [{ hooks: [linkArgs] }, { hooks: [hookOf(retiredSh)] }],
    Stop: [...settings.hooks.Stop.filter((g) => g.hooks.some(user.mine)), { hooks: [hookOf(intel)] }],
  };
  writeJson(file, settings);

  const first = run();
  const after = readJson(file);
  const bytes = textOf(file);
  const second = run();
  const secondBytes = textOf(file);
  const kept = user.seen();

  // Uninstall over every row's call moved to another folder, beside calls of every kind.
  const removal = structuredClone(clean);
  const move = (hook) => {
    const script = /gsd-[\w-]+\.(?:js|sh)(?=[^/]*$)/.exec(hook.command)[0];
    hook.command = `${script.endsWith('.sh') ? 'bash' : 'node'} "${otherScript(root, script)}"`;
  };
  hooksOf(removal).forEach(({ hook }) => move(hook));
  move(removal.statusLine);
  const [own, gone, , unresolved] = callsOfKinds(root, configDir, 'gsd-write-guard.js');
  const expected = structuredClone(removal);
  expected.hooks.PreToolUse.push({ matcher: 'Write', hooks: [projectGuard, unresolved].map((c) => hookOf(c)) });
  const byVariable = 'node "$CLAUDE_CONFIG_DIR/hooks/gsd-write-guard.js"';
  removal.hooks.PreToolUse.push({ matcher: 'Write', hooks: [projectGuard, own, gone, unresolved, byVariable].map((c) => hookOf(c)) });
  writeJson(file, removal);
  const removed = run(['--uninstall'], { CLAUDE_CONFIG_DIR: configDir });

  return {
    root, snapshot, user, clean, after, bytes, first, second, secondBytes, kept,
    projectGuard, conditional, linkArgs, dead, intel, retiredSh, slow,
    moved: { left: readJson(file), expected: commandsOf(expected), statusLine: removal.statusLine, stdout: removed.stdout },
  };
});

// Claude, global, --portable-hooks and back. The sandbox is the home folder, so its `.claude` is `$HOME/.claude`.
const portable = once(() => {
  const root = sharedRoot();
  const configDir = path.join(root, '.claude');
  const file = claudeSettings(root);
  const run = (flags = [], extraEnv = {}) => installAt(root, { flags, extraEnv });
  const edit = (change) => {
    const settings = readJson(file);
    change(settings);
    writeJson(file, settings);
  };

  run([], { GSD_PORTABLE_HOOKS: '1' });
  const rows = commandsOf(readJson(file)).filter((c) => /gsd-[\w-]+\.(?:js|sh)/.test(c)).length;
  let user = null;
  const isRow = (hook) => !user.mine(hook) && /gsd-[\w-]+\.(?:js|sh)/.test(hook.command);
  const rowHooks = (settings) => hooksOf(settings).map(({ hook }) => hook).filter(isRow);
  const seen = (stdout = '') => ({
    commands: commandsOf(readJson(file)).filter((c) => !user?.entries.some((e) => e.command === c)
      && /gsd-[\w-]+\.(?:js|sh)/.test(c) && !c.includes('/nowhere/')),
    settings: readJson(file), bytes: textOf(file), kept: user?.seen(), stdout,
  });

  const installed = seen();
  const plain = seen(run().stdout);
  user = seedUserFiles(configDir, file);

  const found = (value, what) => {
    assert.ok(value, `the portable scenario found no ${what}`);
    return value;
  };
  const guardOf = (settings) => found(rowHooks(settings).find((hook) => hook.command.includes('gsd-write-guard.js')),
    'write guard call');
  const groupOf = (settings, script) => found(
    settings.hooks.PreToolUse.find((g) => g.hooks.some((h) => isRow(h) && h.command.includes(script))), `group of ${script}`);
  const today = guardOf(plain.settings).command;
  const fullMatcher = groupOf(plain.settings, 'gsd-prompt-guard.js').matcher;
  edit((settings) => {
    // A row that is missing, a narrowed matcher, every second call absolute, and the guard in an outdated portable form.
    settings.hooks.PreToolUse = settings.hooks.PreToolUse
      .filter((g) => !g.hooks.some((h) => h.command.includes('gsd-read-guard.js')));
    groupOf(settings, 'gsd-prompt-guard.js').matcher = 'Edit';
    rowHooks(settings).filter((_, i) => i % 2 === 0).forEach((hook) => {
      // The script is the last file the command names: the portable form names the node runner first.
      const script = /gsd-[\w-]+\.(?:js|sh)/.exec(hook.command.split('/hooks/').pop())?.[0];
      if (script) hook.command = `${script.endsWith('.sh') ? 'bash' : 'node'} "${slashed(root)}/.claude/hooks/${script}"`;
    });
    guardOf(settings).command = 'node "$HOME/.claude/hooks/gsd-write-guard.js"';
  });
  const repaired = seen(run().stdout);
  const repairedAgain = seen(run().stdout);

  // As an older version wrote it: every call a plain `$HOME` path.
  edit((settings) => {
    for (const hook of [...rowHooks(settings), found(settings.statusLine, 'statusLine')]) {
      const script = /gsd-[\w-]+\.(?:js|sh)/g.exec(hook.command.split('/hooks/').pop())?.[0];
      if (script) hook.command = `${script.endsWith('.sh') ? 'bash' : 'node'} "$HOME/.claude/hooks/${script}"`;
    }
  });
  const older = seen(run().stdout);

  // Uninstall over a guard and a statusLine whose scripts are gone.
  const nowhere = `${slashed(root)}/nowhere/hooks`;
  edit((settings) => {
    settings.hooks = {
      PreToolUse: [{ matcher: 'Write', hooks: [hookOf(`node "${nowhere}/gsd-write-guard.js"`)] }],
      Stop: [{ hooks: user.entries }],
    };
    settings.statusLine = hookOf(`node "${nowhere}/gsd-statusline.js"`);
  });
  const removedStdout = run(['--uninstall']).stdout;
  const removed = seen(removedStdout);
  // Without a manifest, an unknown file in hooks/ stops the installer's migration.
  user.removeFiles();

  // The way back, over a call with no file on this machine; then the flag over absolute calls, then a plain reinstall.
  const gone = hookOf('/usr/local/bin/node "/nowhere/hooks/gsd-write-guard.js"', { timeout: LEGACY_GUARD_BUDGET_S });
  edit((settings) => { (settings.hooks ??= {}).PreToolUse = [{ matcher: 'Write', hooks: [gone] }]; });
  const back = seen(run().stdout);
  user.restoreFiles();
  const flagged = seen(run(['--portable-hooks']).stdout);
  const flaggedAgain = seen(run().stdout);

  return { root, rows, user, installed, plain, today, fullMatcher, repaired, repairedAgain, older, removed, gone, back, flagged, flaggedAgain, guardOf, groupOf };
});

// Codex, global, in a folder whose name a shell reads specially, over hooks.json and config.toml that only name a script.
const codexNamed = once(() => {
  const root = sharedRoot(SPECIAL_NAME);
  const codex = path.join(root, '.codex');
  const [json, toml] = ['hooks.json', 'config.toml'].map((f) => path.join(codex, f));
  const command = `sha256sum hooks/gsd-check-update.js # ${SECRET}`;
  const second = `wc -l hooks/gsd-check-update.js # ${SECRET}`;
  write(json, JSON.stringify({ hooks: { SessionStart: [{ hooks: [hookOf(command), hookOf(second)] }] } }));
  write(toml, `[[hooks.SessionStart]]\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "${command}"\n`);
  const counts = () => [splitLines(textOf(toml)).filter((line) => line === `command = "${command}"`).length,
    commandsOf(settingsOrEmpty(json)).filter((c) => c === command).length];
  const run = (flags = []) => installAt(root, { runtime: 'codex', flags });

  const first = run();
  const installed = { counts: counts(), total: commandsOf(readJson(json)).length };
  run();
  const again = { counts: counts(), total: commandsOf(readJson(json)).length };
  // Root keys stay above the first table.
  fs.writeFileSync(toml,
    `hooks = { PreCompact = [ { hooks = [ { type = "command", command = "sha256sum hooks/gsd-check-update.js" } ] } ] }\n${textOf(toml)}`);
  const removed = run(['--uninstall']);
  return { command, second, first, installed, again, removed, left: { counts: counts(), commands: commandsOf(settingsOrEmpty(json)) } };
});

// Codex, global: config.toml sections that call a script somewhere, over a reinstall and then an uninstall.
const codexCalls = once(() => {
  const root = sharedRoot();
  const run = (flags = []) => installAt(root, { runtime: 'codex', flags });
  const { configDir } = run();
  const config = path.join(configDir, 'config.toml');
  const installed = textOf(config);
  const section = (script) => `\n[[hooks.SessionStart]]\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = 'node "${script}"'\n`;
  // An old installer wrote `<config>/get-shit-done/hooks/gsd-update-check.js`. // gsd-allow-legacy-name
  const earlier = (base) => path.join(base, 'get-shit-done', 'hooks', 'gsd-update-check.js'); // gsd-allow-legacy-name
  const scripts = {
    otherThere: otherScript(root, 'gsd-check-update.js'),
    otherGone: slashed(path.join(root, 'gone', 'hooks', 'gsd-check-update.js')),
    oldThere: write(earlier(configDir), '//\n'),
    oldGone: slashed(earlier(path.join(configDir, 'removed'))),
    oldOutside: write(earlier(path.join(root, 'else')), '//\n'),
  };
  const sections = Object.values(scripts).map(section).join('');
  const held = () => Object.fromEntries(Object.entries(scripts).map(([name, script]) => [name, textOf(config).includes(script)]));

  fs.writeFileSync(config, installed + sections);
  run();
  const reinstalled = held();

  const kinds = callsOfKinds(path.join(root, 'strip'), configDir, 'gsd-check-update.js');
  fs.writeFileSync(config, installed + sections
    + kinds.map((c) => `\n[[hooks.SessionStart]]\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = '${c}'\n`).join('')
    + '\n[["hooks"."Session.Start"]]\n[["hooks"."Session.Start".hooks]]\ncommand = "sha256sum hooks/gsd-check-update.js"\n');
  const removed = run(['--uninstall']);
  return { reinstalled, uninstalled: held(), stripped: kinds.map((c) => textOf(config).includes(`'${c}'`)), stdout: removed.stdout };
});

// Claude, local, the project as the home folder, beside a shared settings.json of the team.
const local = once(() => {
  const root = sharedRoot();
  const configDir = path.join(root, '.claude');
  const shared = path.join(configDir, 'settings.json');
  const own = path.join(configDir, 'settings.local.json');
  const run = (flags = []) => installAt(root, { scope: 'local', flags });
  const beside = [
    `node "${otherScript(root, 'gsd-write-guard.js')}"`,
    'node "/nowhere/.claude/hooks/gsd-prompt-guard.js"',
  ];
  write(shared, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: beside.map((c) => hookOf(c)) }] } }));
  const first = run();
  const firstShared = commandsOf(readJson(shared));
  const snapshot = sharedRoot();
  fs.cpSync(configDir, path.join(snapshot, '.claude'), { recursive: true });
  let seeded = [...beside];
  const count = () => [shared, own].flatMap((f) => commandsOf(settingsOrEmpty(f))).filter((c) => !seeded.includes(c)).length;
  const rows = count();

  const user = seedUserFiles(configDir, own);
  seeded = [...seeded, ...user.entries.map((e) => e.command)];
  run(['--portable-hooks']);
  const flagged = { kept: user.seen(), count: count() };

  // #338 move and a retired hook: only this install's calls leave the shared file.
  const [mine, deadOutside, other, unresolved] = callsOfKinds(root, configDir, 'gsd-write-guard.js');
  const deadInside = `node "${slashed(configDir)}/old/hooks/gsd-write-guard.js"`;
  const retired = callsOfKinds(root, configDir, 'gsd-notify.sh').map((c) => c.replace(/^node/, 'bash'));
  const retiredInside = `bash "${slashed(configDir)}/hooks/gsd-notify.sh"`;
  const statusLine = hookOf(`node "${pathOfKind(root, configDir, 'another folder', 'gsd-statusline.js')}"`);
  // A second row, one whose calls no install rewrites to today's spelling.
  const [update] = callsOfKinds(root, configDir, 'gsd-check-update.js');
  writeJson(shared, { statusLine, hooks: {
    SessionStart: [{ hooks: [hookOf(update)] }],
    PreToolUse: [{ matcher: 'Write', hooks: [mine, deadInside, deadOutside, other, unresolved].map((c) => hookOf(c)) }],
    Stop: [{ hooks: [retiredInside, ...retired.slice(1)].map((c) => hookOf(c)) }],
  } });
  const stay = [deadInside, deadOutside, other, unresolved, ...retired.slice(1)];
  // `mine` moves into the local file, beside the call the install wrote there.
  seeded = [...seeded, ...stay, mine];
  run();
  const movedOwn = commandsOf(readJson(own));
  const moved = { left: readJson(shared), own: movedOwn, stay, statusLine, kept: user.seen(), count: count() };

  const { statusLine: _theirs, ...rest } = readJson(shared);
  writeJson(shared, rest);
  const naming = { type: 'command', command: `cat hooks/gsd-statusline.js | wc -l # ${SECRET}` };
  writeJson(own, { ...readJson(own), statusLine: naming });
  const removed = run(['--uninstall']);
  return {
    snapshot, beside, first, firstShared, rows, user, flagged, moved, naming,
    removed: { stdout: removed.stdout, count: count(), kept: user.seen(), statusLine: readJson(own).statusLine },
  };
});

// Qwen, local with the project as the home folder. Its scopes share one settings.json.
const qwenLocal = once(() => {
  const root = sharedRoot();
  const configDir = path.join(root, '.qwen');
  const file = path.join(configDir, 'settings.json');
  const run = (flags = []) => installAt(root, { runtime: 'qwen', scope: 'local', flags });
  run();
  const snapshot = sharedRoot();
  fs.cpSync(configDir, path.join(snapshot, '.qwen'), { recursive: true });
  const user = seedUserFiles(configDir, file);
  const count = () => commandsOf(readJson(file)).filter((c) => !user.entries.some((e) => e.command === c)).length;
  const rows = count();
  run(['--portable-hooks']);
  const flagged = { kept: user.seen(), count: count() };
  run();
  const plain = { kept: user.seen(), count: count() };
  run(['--uninstall']);
  return { snapshot, user, rows, flagged, plain, removed: { kept: user.seen(), count: count() } };
});

// Qwen, global over that local install.
const qwenGlobal = once(() => {
  const root = sharedRoot();
  const configDir = path.join(root, '.qwen');
  const file = path.join(configDir, 'settings.json');
  fs.cpSync(path.join(qwenLocal().snapshot, '.qwen'), configDir, { recursive: true });
  const run = (flags = []) => installAt(root, { runtime: 'qwen', flags });
  run();
  const installed = readJson(file);
  // What the global install alone wrote, for a renamed config folder.
  const snapshot = sharedRoot();
  fs.cpSync(configDir, path.join(snapshot, '.qwen'), { recursive: true });
  const globalOnly = structuredClone(installed);
  for (const groups of Object.values(globalOnly.hooks)) {
    for (const group of groups) group.hooks = group.hooks.filter((h) => !h.command.includes('$CLAUDE_PROJECT_DIR'));
  }
  for (const [event, groups] of Object.entries(globalOnly.hooks)) globalOnly.hooks[event] = groups.filter((g) => g.hooks.length > 0);
  writeJson(path.join(snapshot, '.qwen', 'settings.json'), globalOnly);

  const user = seedUserFiles(configDir, file);
  run(['--portable-hooks']);
  const flagged = user.seen();
  run();
  const plain = user.seen();
  const kept = [
    'node "$CLAUDE_PROJECT_DIR"/tools/hooks/gsd-write-guard.js',
    `node "${otherScript(root, 'gsd-write-guard.js')}"`,
  ];
  const settings = readJson(file);
  settings.hooks.PreToolUse.push({ matcher: 'Bash',
    hooks: [...kept, 'node "$CLAUDE_PROJECT_DIR"/.qwen/hooks/gsd-write-guard.js'].map((c) => hookOf(c)) });
  writeJson(file, settings);
  const removed = run(['--uninstall']);
  return { root, snapshot, installed, user, flagged, plain, kept, removed: { stdout: removed.stdout, commands: commandsOf(readJson(file)), kept: user.seen() } };
});

describe('a user hook that names a GSD script survives install and uninstall (#7539, #7540)', () => {
  test('Claude: every row registers beside it, a second install changes nothing, uninstall keeps it', () => {
    const { user, first, installed, handWritten, editedBytes, secondBytes, removed, after: left } = named();
    const { clean } = rounds();
    const own = commandsOf(installed).filter((c) => c.includes(SECRET));
    assert.deepStrictEqual(own, commandsOf({ hooks: user }));
    assert.strictEqual(commandsOf(installed).length, commandsOf(clean).length + own.length, 'every row must register beside them');
    assert.strictEqual(hooksOf(installed).find(({ hook }) => hook.command === own[0]).hook.timeout, FIXTURE_HOOK_TIMEOUT_SECONDS);
    const noted = splitLines(first.stdout).filter((line) => line.includes('is not a plain call'));
    assert.ok(noted.some((line) => line.includes('PreToolUse') && line.includes('gsd-write-guard.js')), first.stdout);
    assert.ok(noted.some((line) => line.includes('PostToolUse') && line.includes('gsd-context-monitor.js')), first.stdout);
    assert.ok(!first.stdout.includes(SECRET), 'no command text may be printed');
    // A second install changes nothing but the runner of the hand-written call the next test is about.
    const second = JSON.parse(secondBytes);
    const rewritten = hooksOf(second).find(({ hook }) => hook.command.includes('gsd-check-update.js')).hook;
    rewritten.command = handWritten;
    assert.strictEqual(`${JSON.stringify(second, null, 2)}\n`, editedBytes);

    assert.deepStrictEqual(commandsOf(left).filter((c) => c !== 'cat gsd-write-guard.js'), commandsOf({ hooks: user }));
    const kept = splitLines(removed.stdout).filter((line) => line.includes('kept an entry'));
    assert.ok(kept.some((line) => line.includes('PreToolUse') && line.includes('gsd-write-guard.js')), removed.stdout);
    assert.ok(kept.some((line) => line.includes('PostToolUse') && line.includes('gsd-context-monitor.js')), removed.stdout);
    assert.ok(!removed.stdout.includes(SECRET), 'no command text may be printed');
  });

  test(`Claude under ${JSON.stringify(SPECIAL_NAME)}: installs add nothing, uninstall leaves nothing of GSD's`, () => {
    const { user, installed, secondBytes, after: left } = named();
    assert.ok(commandsOf(installed).length > commandsOf({ hooks: user }).length);
    assert.strictEqual(commandsOf(JSON.parse(secondBytes)).length, commandsOf(installed).length);
    assert.strictEqual(left.statusLine, undefined);
  });

  test('one hand-written $HOME call among absolute ones changes nothing and prints nothing', () => {
    const { second, secondBytes } = named();
    assert.strictEqual(printed(second.stdout, 'portable hook commands', 'uninstall, then install without the flag').length, 0,
      second.stdout);
    assert.deepStrictEqual(commandsOf(JSON.parse(secondBytes)).filter((c) => c.includes('gsd-node-runner')), []);
  });

  test('an event name from the file is printed with its control characters escaped', () => {
    const { removed } = named();
    assert.strictEqual(printed(removed.stdout, String.raw`Evil\x1b[31m\u202e`, 'kept an entry').length, 1, removed.stdout);
    assert.ok(!removed.stdout.includes('\u001b[31m\u202e'));
  });

  test('Claude: a statusLine that only names the statusline script stays through uninstall', () => {
    const { naming, removed } = local();
    assert.deepStrictEqual(removed.statusLine, naming);
    assert.ok(printed(removed.stdout, 'statusLine', 'gsd-statusline.js').length > 0, removed.stdout);
    assert.ok(!removed.stdout.includes(SECRET), 'no command text may be printed');
  });

  test('Codex: config.toml and hooks.json keep the hooks that only name a script', () => {
    const { installed, again, left } = codexNamed();
    assert.deepStrictEqual([installed.counts, again.counts, left.counts], [[1, 1], [1, 1], [1, 1]]);
  });

  test('Codex: install and uninstall name each hook that only names the script, the inline table\'s too', () => {
    const { first, removed } = codexNamed();
    // Two lines for the two entries of hooks.json and one for config.toml: 3 only when both files are read.
    assert.strictEqual(printed(first.stdout, 'SessionStart', 'gsd-check-update.js', 'is not a plain call').length, 3, first.stdout);
    assert.strictEqual(printed(removed.stdout, 'SessionStart', 'gsd-check-update.js', 'kept an entry').length, 3, removed.stdout);
    assert.strictEqual(printed(removed.stdout, 'PreCompact', 'gsd-check-update.js', 'kept an entry').length, 1, removed.stdout);
    assert.ok(!`${first.stdout}${removed.stdout}`.includes(SECRET), 'no command text may be printed');
  });

  test(`Codex under ${JSON.stringify(SPECIAL_NAME)}: installs add nothing, uninstall leaves nothing of GSD's`, () => {
    const { command, second, installed, again, left } = codexNamed();
    assert.ok(installed.total > 1);
    assert.strictEqual(again.total, installed.total);
    assert.deepStrictEqual(left.commands, [command, second]);
  });
});

describe('a reinstall over one settings file (#7539)', () => {
  const groupsWith = (settings, command) => Object.values(settings.hooks).flat()
    .filter((g) => g.hooks.some((h) => h.command === command));

  test('the six guard rows come back to full coverage', () => {
    const { clean, after: left, first } = rounds();
    for (const [file, event, matcher, part] of GUARD_ROWS) {
      if (part === null) continue;
      assert.deepStrictEqual(groupsOf(left, event, file).map((g) => [g.matcher, g.hooks.map((h) => h.timeout)]),
        [[matcher, [OWN_TIMEOUT]]], file);
      assert.strictEqual(groupsOf(left, event, file)[0].hooks[0].command, groupsOf(clean, event, file)[0].hooks[0].command, file);
    }
    assert.ok(splitLines(first.stdout).some((line) => /Updated .+ registration \(#7539\)/.test(line)), first.stdout);
  });

  test('an own guard entry under `if` stays as it is, beside GSD\'s own', () => {
    const { after: left, clean, conditional, first } = rounds();
    const own = groupsOf(clean, 'PreToolUse', 'gsd-write-guard.js')[0].hooks[0];
    const hooks = left.hooks.PreToolUse.flatMap((g) => g.hooks).filter((h) => h.command === own.command);
    assert.deepStrictEqual(hooks.map((h) => h.if), [conditional.if, undefined]);
    assert.deepStrictEqual(hooks[0], conditional);
    assert.strictEqual(printed(first.stdout, 'gsd-write-guard.js', 'under a condition or in the background').length, 1,
      first.stdout);
  });

  test('a blocking guard on the old 5 s timeout is raised again (#3981)', () => {
    const { after: left, slow } = rounds();
    assert.ok(slow.length > 0);
    for (const command of slow) {
      assert.deepStrictEqual(hooksOf(left).filter(({ hook }) => hook.command === command).map(({ hook }) => hook.timeout), [120],
        command);
    }
  });

  test('a second install keeps an args entry spelled through a link as the only one (#976)', () => {
    const { after: left, linkArgs } = rounds();
    const found = left.hooks.SessionStart.flatMap((g) => g.hooks)
      .filter((h) => [h.command, ...(h.args || [])].some((text) => text.includes('gsd-check-update.js')));
    assert.deepStrictEqual(found, [linkArgs]);
  });

  test('a guard spelled through a link to this install is rewritten, not doubled', () => {
    const guards = commandsOf(rounds().after).filter((c) => c.includes('gsd-read-injection-scanner.js'));
    assert.strictEqual(guards.length, 1);
    assert.ok(!guards[0].includes('/link/'));
  });

  test('a dead context monitor path: GSD registers its own and leaves that entry\'s group as it was, with one line', () => {
    const { after: left, bytes, secondBytes, first, second, dead } = rounds();
    assert.strictEqual(left.hooks.PostToolUse.flatMap((g) => g.hooks).filter((h) => h.command.includes('gsd-context-monitor.js')).length, 2);
    const [group] = groupsWith(left, dead);
    assert.deepStrictEqual([group.matcher, group.hooks[0].timeout], [undefined, undefined]);
    assert.strictEqual(secondBytes, bytes, 'a further install changes nothing');
    for (const { stdout } of [first, second]) {
      assert.strictEqual(printed(stdout, 'settings.json', '1 hook calls a GSD script', 'there is no file').length, 1, stdout);
      assert.strictEqual(printed(stdout, 'gsd-context-monitor.js', 'run twice').length, 0, stdout);
      assert.ok(!stdout.includes('/nowhere/'));
    }
  });

  test('a global install outside the home folder keeps a project\'s guard entry and registers its own', () => {
    const { after: left, first, moved } = rounds();
    // The project's entry, the user's entry under `if`, and GSD's own.
    assert.strictEqual(commandsOf(left).filter((c) => c.includes('/.claude/hooks/gsd-write-guard.js')).length, 3);
    assert.strictEqual(printed(first.stdout, 'gsd-write-guard.js', 'cannot resolve here', 'run twice').length, 1, first.stdout);
    // The `$CLAUDE_PROJECT_DIR` one and the `$TEAM_HOOKS` one.
    assert.strictEqual(printed(moved.stdout, 'gsd-write-guard.js', 'cannot resolve here').length, 2, moved.stdout);
  });

  test('a registration of a removed GSD hook is still taken out', () => {
    const { after: left, intel, retiredSh } = rounds();
    assert.ok(!commandsOf(left).includes(intel), 'gsd-intel-index.js');
    assert.ok(!commandsOf(left).includes(retiredSh), 'gsd-check-update.sh');
  });

  test('Claude global, a plain reinstall: the user\'s entries and files stay byte for byte', () => {
    const { user, kept } = rounds();
    assertUserFilesKept(user, kept, 'reinstall');
  });
});

describe('uninstall and a call of another folder (#7539)', () => {
  test('the script is there: every row\'s call and the statusLine stay, with a line', () => {
    const { moved } = rounds();
    // This install's own, its gone one and the `$CLAUDE_CONFIG_DIR` spelling of it leave.
    assert.deepStrictEqual(commandsOf(moved.left), moved.expected);
    assert.deepStrictEqual(moved.left.statusLine, moved.statusLine);
    assert.ok(printed(moved.stdout, 'another folder').length > 0, moved.stdout);
  });

  test('the script is gone: the entry and the statusLine are removed, with no line about them', () => {
    const { removed, user } = portable();
    assert.deepStrictEqual(commandsOf(removed.settings), user.entries.map((e) => e.command));
    assert.strictEqual(removed.settings.statusLine, undefined);
    // The plugin's copy among the user's entries is in another folder, so only these two places are asked.
    for (const where of ['PreToolUse', 'statusLine']) {
      assert.strictEqual(printed(removed.stdout, where, 'another folder').length, 0, removed.stdout);
    }
  });
});

describe('the install\'s scope comes from the installer, not from where its folder is (#7539)', () => {
  test('a path through $CLAUDE_CONFIG_DIR that names this folder is this install\'s', () => {
    assert.ok(!commandsOf(rounds().moved.left).some((c) => c.includes('$CLAUDE_CONFIG_DIR')));
  });

  for (const [runtime, scenario] of [['claude', local], ['qwen', qwenLocal]]) {
    test(`${runtime} --local with the project as the home folder: uninstall leaves no hook`, () => {
      const result = scenario();
      assert.ok(result.rows > 0);
      assert.deepStrictEqual([result.flagged.count, (result.plain ?? result.moved).count], [result.rows, result.rows]);
      assert.strictEqual(result.removed.count, 0);
    });
  }
});

describe('the shared settings.json of a local install (#7539)', () => {
  test('a local install says which entries of the shared file stand beside its own', () => {
    const { first, firstShared, beside } = local();
    assert.strictEqual(printed(first.stdout, 'settings.json', 'gsd-write-guard.js', 'in another folder', 'run twice').length, 1,
      first.stdout);
    assert.strictEqual(printed(first.stdout, 'settings.json', '1 hook calls a GSD script', 'there is no file').length, 1,
      first.stdout);
    assert.deepStrictEqual(firstShared, beside);
  });

  test('#338 move and a retired hook: only this install\'s calls leave, a missing one outside hooks/ stays', () => {
    const { left, stay, statusLine } = local().moved;
    assert.deepStrictEqual(commandsOf(left), stay);
    assert.deepStrictEqual(left.statusLine, statusLine);
  });

  test('#338 move: a call the local file already holds under another spelling is not added again', () => {
    const { own } = local().moved;
    for (const file of ['gsd-write-guard.js', 'gsd-check-update.js']) {
      assert.strictEqual(own.filter((c) => c.includes(`/.claude/hooks/${file}`)).length, 1, `${file}: ${own.join('\n')}`);
    }
  });

  test('a local uninstall: this install\'s calls leave; a missing script outside its folder stays', (t) => {
    const root = sandbox(t);
    // A home apart from the project, so that `$HOME/.claude` is not this install's folder.
    const home = sandbox(t);
    const configDir = path.join(root, '.claude');
    // The local install of the scenario above, moved: its own calls go through `$CLAUDE_PROJECT_DIR`.
    fs.cpSync(path.join(local().snapshot, '.claude'), configDir, { recursive: true });
    const kept = [
      'node "/Users/bob/proj/.claude/hooks/gsd-write-guard.js"',
      'node "$HOME/.claude/hooks/gsd-write-guard.js"',
    ];
    const own = `node "${slashed(configDir)}/hooks/gsd-write-guard.js"`;
    const shared = path.join(configDir, 'settings.json');
    writeJson(shared, { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [own, ...kept].map((c) => hookOf(c)) }] } });

    installAt(root, { scope: 'local', flags: ['--uninstall'], extraEnv: isolatedEnv({ home }) });

    assert.deepStrictEqual(commandsOf(readJson(shared)), kept);
  });
});

describe('a runtime whose two scopes share one settings.json, project = home folder (#7539)', () => {
  test('Qwen: a global uninstall takes the local and global calls with their scripts, and keeps a project\'s own', () => {
    const { installed, kept, removed, user } = qwenGlobal();
    assert.ok(hooksOf(installed).some(({ event }) => event === 'SubagentStart'), 'the fixture registers it');
    assert.deepStrictEqual(removed.commands.filter((c) => !user.entries.some((e) => e.command === c)), kept);
  });

  test('qwen: a global uninstall prints one line for the script', () => {
    const { stdout } = qwenGlobal().removed;
    assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'through the project folder', 'add it again').length, 1, stdout);
  });
});

describe('a gsd-* file of the user or of a plugin is not GSD\'s (#7539)', () => {
  for (const [name, scenario, when] of [
    ['claude global, the flag', portable, (r) => [r.flagged]],
    ['claude global, plain reinstalls of a portable install and after the flag', portable,
      (r) => [r.repaired, r.repairedAgain, r.older, r.flaggedAgain]],
    ['claude global, uninstall', portable, (r) => [r.removed]],
    ['claude local, the flag, a plain reinstall and uninstall', local, (r) => [r.flagged, r.moved, r.removed]],
    ['qwen local, the flag, a plain reinstall and uninstall', qwenLocal, (r) => [r.flagged, r.plain, r.removed]],
    ['qwen global, the flag, a plain reinstall and uninstall', qwenGlobal,
      (r) => [{ kept: r.flagged }, { kept: r.plain }, r.removed]],
  ]) {
    test(`${name}: entries and files stay byte for byte`, () => {
      const result = scenario();
      when(result).forEach((step, i) => assertUserFilesKept(result.user, step.kept, `${name}, step ${i}`));
    });
  }
});

describe('uninstall removes the hooks of every event install registers, and only this install\'s (#7539)', () => {
  test('the Antigravity settings.json prune (#6648): only this install\'s calls go', () => {
    const { all, left } = antigravity().pruned;
    assert.deepStrictEqual(left.filter((c) => all.includes(c)), all.slice(2));
  });

  test('the Codex config.toml strip takes this install\'s calls only', () => {
    assert.deepStrictEqual(codexCalls().stripped, [false, false, true, true]);
  });
});

describe('Codex install keeps a config.toml call of another folder\'s script (#7539)', () => {
  for (const [name, key, stays] of [['is there', 'otherThere', true], ['is gone', 'otherGone', false]]) {
    test(`the script ${name}: the section ${stays ? 'stays' : 'is removed'} on install and uninstall`, () => {
      const { reinstalled, uninstalled } = codexCalls();
      assert.deepStrictEqual([reinstalled[key], uninstalled[key]], [stays, stays]);
    });
  }

  // The old Codex update check below the config folder is GSD's.
  for (const [name, key, stays] of [
    ['there, below the config folder', 'oldThere', false],
    ['missing, below the config folder', 'oldGone', false],
    ['there, outside the config folder', 'oldOutside', true],
  ]) {
    test(`the old update check ${name}: the section ${stays ? 'stays' : 'is removed'} on install and uninstall`, () => {
      const { reinstalled, uninstalled } = codexCalls();
      assert.deepStrictEqual([reinstalled[key], uninstalled[key]], [stays, stays]);
    });
  }

  test('Codex config.toml with a quoted event name with a dot: uninstall names the hook', () => {
    const { stdout } = codexCalls();
    assert.strictEqual(printed(stdout, 'Session.Start', 'kept an entry', 'gsd-check-update.js').length, 1, stdout);
  });
});

// A folder installed elsewhere and then renamed: every old path in it is gone.
const renamed = (folder, runtime, installedAt) => once(() => {
  const source = installedAt();
  cleanup(source.root);
  const root = sharedRoot();
  fs.cpSync(path.join(source.snapshot, folder), path.join(root, folder), { recursive: true });
  const file = path.join(root, folder, 'settings.json');
  const before = readJson(file);
  const rows = commandsOf(before).length;
  const calling = (base) => commandsOf(readJson(file)).filter((c) => c.includes(`${slashed(base)}/${folder}/`)).length;
  const run = (flags = []) => installAt(root, { runtime, flags });
  const installs = [1, 2].map(() => {
    const { stdout } = run();
    const statusLine = readJson(file).statusLine?.command;
    return { stdout, counts: [calling(source.root), calling(root)], oldStatusLine: statusLine?.includes(`${slashed(source.root)}/`) ? 1 : 0 };
  });
  run(['--uninstall']);
  return { rows, installs, left: commandsOf(readJson(file)).length };
});

describe('a renamed config folder (#7539)', () => {
  for (const [runtime, scenario] of [
    ['claude', renamed('.claude', 'claude', rounds)], ['qwen', renamed('.qwen', 'qwen', qwenGlobal)],
  ]) {
    test(`${runtime}: both sets of entries stand, one line says so, and uninstall leaves none`, () => {
      const { rows, installs, left } = scenario();
      assert.ok(rows > 0);
      installs.forEach(({ stdout, counts, oldStatusLine }, i) => {
        assert.deepStrictEqual(counts, [rows, rows], `install ${i + 1}`);
        assert.strictEqual(printed(stdout, `${rows} hooks call GSD scripts`, 'there is no file').length, 1, stdout);
        assert.strictEqual(printed(stdout, 'the statusLine calls gsd-statusline.js', 'there is no file').length, oldStatusLine, stdout);
      });
      assert.strictEqual(left, 0);
    });
  }
});

describe('a --portable-hooks install reinstalled without the flag stays portable (#7539, #3662)', () => {
  const skip = { skip: process.platform === 'win32' };
  const KEPT = ['portable hook commands', 'uninstall, then install without the flag'];
  const assertPortable = ({ root, rows }, { commands }) => {
    assert.strictEqual(commands.length, rows);
    assert.deepStrictEqual(commands.filter((c) => c.includes(slashed(root)) && !c.includes('$HOME/')), []);
    for (const command of commands) assert.ok(command.includes('$HOME/.claude/hooks/'), command);
  };

  test('installed with GSD_PORTABLE_HOOKS: a plain reinstall changes nothing', skip, () => {
    const result = portable();
    assertPortable(result, result.installed);
    assertPortable(result, result.plain);
    assert.strictEqual(result.plain.bytes, result.installed.bytes);
  });

  test('a missing row, a narrowed matcher, mixed forms and an outdated form become today\'s portable form', skip, () => {
    const result = portable();
    const { repaired, repairedAgain, today, fullMatcher, guardOf, groupOf } = result;
    assertPortable(result, repaired);
    assert.strictEqual(guardOf(repaired.settings).command, today, 'the outdated guard');
    assert.strictEqual(groupOf(repaired.settings, 'gsd-prompt-guard.js').matcher, fullMatcher, 'the narrowed matcher');
    assert.strictEqual(printed(repaired.stdout, ...KEPT).length, 1, repaired.stdout);
    assert.strictEqual(repairedAgain.bytes, repaired.bytes, 'the next reinstall changes nothing');
  });

  test('an install an older version wrote, every call a $HOME path, stays portable', skip, () => {
    const result = portable();
    assertPortable(result, result.older);
  });

  test('the way back: uninstall, then install without the flag', skip, () => {
    const { back } = portable();
    assert.strictEqual(printed(back.stdout, ...KEPT).length, 0, back.stdout);
    assert.deepStrictEqual(commandsOf(back.settings).filter((c) => c.includes('$HOME/')), []);
  });

  test('an absolute install reinstalled with the flag becomes portable, every row of it', skip, () => {
    const result = portable();
    assertPortable(result, result.flagged);
    assertPortable(result, result.flaggedAgain);
    assert.strictEqual(result.flaggedAgain.bytes, result.flagged.bytes, 'installed with the flag: a plain reinstall changes nothing');
  });

  test('a call with no file on this machine is left as written: another runner and a 5 second budget', () => {
    const { gone, back, flagged } = portable();
    for (const { settings } of [back, flagged]) {
      const group = settings.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command === gone.command));
      assert.deepStrictEqual([group?.matcher, group?.hooks.find((h) => h.command === gone.command)], ['Write', gone]);
    }
  });
});

// Antigravity, --portable-hooks, then a plain reinstall over a settings.json with a call of every kind.
const antigravity = once(() => {
  const root = sharedRoot();
  const hooksJson = path.join(root, '.gemini', 'config', 'hooks.json');
  const homePaths = () => textOf(hooksJson).split('$HOME/').length - 1;
  const run = (flags = []) => installAt(root, { runtime: 'antigravity', flags });
  const { configDir } = run(['--portable-hooks']);
  const before = homePaths();
  const all = callsOfKinds(root, configDir, 'gsd-write-guard.js');
  const file = path.join(configDir, 'settings.json');
  write(file, JSON.stringify({ ...settingsOrEmpty(file), hooks: { PreToolUse: [{ matcher: 'Write', hooks: all.map((c) => hookOf(c)) }] } }));
  const { stdout } = run();
  return { before, after: homePaths(), stdout, pruned: { all, left: commandsOf(readJson(file)) } };
});

const kimi = once(() => {
  const root = sharedRoot();
  const config = path.join(root, '.kimi', 'config.toml');
  const homePaths = () => textOf(config).split('$HOME/').length - 1;
  const run = (flags = []) => installAt(root, { runtime: 'kimi', flags });
  run(['--portable-hooks']);
  const before = homePaths();
  const { stdout } = run();
  return { before, after: homePaths(), stdout };
});

describe('Kimi and Antigravity keep a portable install portable (#7539)', () => {
  for (const [runtime, scenario] of [['kimi', kimi], ['antigravity', antigravity]]) {
    test(`${runtime}: a plain reinstall keeps every $HOME path`, { skip: process.platform === 'win32' }, () => {
      const { before, after: left, stdout } = scenario();
      assert.ok(before > 0);
      assert.strictEqual(left, before);
      assert.strictEqual(printed(stdout, 'portable hook commands').length, 1, stdout);
    });
  }
});

// Whether an install is portable is read from the calls in the file. The win32 texts are built here on any platform: on
// Windows the runner rewrite gives a hand-written `$HOME` call the very form a portable install writes.
describe('one hand-written $HOME call among PowerShell calls does not make an install portable (#7539)', () => {
  const WIN32 = { platform: 'win32', runtime: 'claude', execPath: 'C:/node/node.exe' };
  const FILES = ['gsd-check-update.js', 'gsd-prompt-guard.js', 'gsd-read-guard.js', 'gsd-write-guard.js'];
  for (const name of ['a$b`c d', 'RUNNER~1', 'plain']) {
    // [case, how many of the four calls are `$HOME` calls, written by hand; portable]
    for (const [label, byHand, portableFile] of [['none', 0, false], ['one', 1, false], ['half', 2, false],
      ['all but one', 3, true], ['all', 4, true]]) {
      test(`under ${JSON.stringify(name)}: ${label} of the calls a $HOME path`, (t) => {
        const home = path.join(sandbox(t), name);
        const configDir = path.join(home, '.claude');
        homeAt(t, home);
        for (const file of FILES) write(path.join(configDir, 'hooks', file), '');
        const hooks = FILES.map((file, i) => (i < byHand
          ? { type: 'command', command: `node "$HOME/.claude/hooks/${file}"`, shell: 'powershell' }
          : { type: 'command', command: buildHookCommand(configDir, file, WIN32), shell: 'powershell' }));
        const settings = { hooks: { PreToolUse: [{ hooks }] } };

        assert.strictEqual(keepsPortableHooks(settings, configDir), byHand === FILES.length, 'as written');
        rewriteLegacyManagedNodeHookCommands(settings, 'runner', { ...WIN32, installDir: configDir, isGlobal: true });
        assert.strictEqual(keepsPortableHooks(settings, configDir), portableFile, 'after the runner rewrite');
      });
    }
  }
});

describe('PowerShell reads a `$` or `~` in single quotes as a plain character (#7539)', () => {
  const runs = (argument) => gsdHookWorks(call(`${PS_HEAD}${argument}${PS_TAIL}`), {});
  test('so a single-quoted $HOME, $env or ~ path does not run the script, and the expanding forms do', () => {
    for (const literal of ["'$HOME/.claude/hooks/gsd-check-update.js'", "'$env:CLAUDE_PROJECT_DIR/.claude/hooks/gsd-check-update.js'",
      "'~/.claude/hooks/gsd-check-update.js'"]) {
      assert.strictEqual(runs(literal), false, literal);
    }
    for (const argument of ['"$HOME/.claude/hooks/gsd-check-update.js"', "($HOME + '/.claude/hooks/gsd-check-update.js')",
      "'C:/Users/u/a$b`c d/.claude/hooks/gsd-check-update.js'"]) {
      assert.strictEqual(runs(argument), true, argument);
    }
  });
});

describe('PowerShell sets $HOME and $env:CLAUDE_PROJECT_DIR, not $env:HOME or $CLAUDE_PROJECT_DIR (#7539)', () => {
  const WIN32 = { platform: 'win32', runtime: 'claude', execPath: 'C:/node/node.exe' };
  const SCRIPT = '.claude/hooks/gsd-check-update.js';
  const hook = (argument) => ({ type: 'command', command: `${PS_HEAD}${argument}${PS_TAIL}`, shell: 'powershell' });
  // [argument, whether the variable is the project folder's]
  const RUNS = [[`"$HOME/${SCRIPT}"`, false], [`"$env:CLAUDE_PROJECT_DIR/${SCRIPT}"`, true], [`($HOME + '/${SCRIPT}')`, false],
    [`($env:CLAUDE_PROJECT_DIR + '/${SCRIPT}')`, true]];
  const DOES_NOT_RUN = [`"$env:HOME/${SCRIPT}"`, `"$CLAUDE_PROJECT_DIR/${SCRIPT}"`, `($env:HOME + '/${SCRIPT}')`,
    `($CLAUDE_PROJECT_DIR + '/${SCRIPT}')`];
  // GSD writes neither braces nor another letter case, so these are not read.
  const NOT_READ = [[`"\${HOME}/${SCRIPT}"`, false], [`"$home/${SCRIPT}"`, false], [`(\${Home} + '/${SCRIPT}')`, false],
    [`"\${env:HOME}/${SCRIPT}"`, false], [`"$ENV:Home/${SCRIPT}"`, false], [`"\${env:CLAUDE_PROJECT_DIR}/${SCRIPT}"`, true],
    [`"$Env:claude_project_dir/${SCRIPT}"`, true], [`"\${CLAUDE_PROJECT_DIR}/${SCRIPT}"`, true],
    [`"$claude_project_dir/${SCRIPT}"`, true], [`(\${env:CLAUDE_PROJECT_DIR} + '/${SCRIPT}')`, true],
    [`(\${CLAUDE_PROJECT_DIR} + '/${SCRIPT}')`, true]];

  test('the spellings GSD writes run the script, their mirror images are read and do not, others are not read', () => {
    for (const [argument] of RUNS) {
      assert.strictEqual(gsdHookCallFile(hook(argument), {}), 'gsd-check-update.js', argument);
      assert.strictEqual(gsdHookWorks(hook(argument), {}), true, argument);
    }
    for (const argument of DOES_NOT_RUN) {
      assert.strictEqual(gsdHookCallFile(hook(argument), {}), 'gsd-check-update.js', argument);
      assert.strictEqual(gsdHookWorks(hook(argument), {}), false, argument);
    }
    for (const [argument] of NOT_READ) assert.strictEqual(gsdHookCallFile(hook(argument), {}), null, argument);
  });

  /** A config folder with the update check, and the hook table and runner rewrite of one install over `settings`. */
  function installs(t, platform, isGlobal) {
    const root = sandbox(t);
    const configDir = path.join(root, '.claude');
    homeAt(t, root);
    write(path.join(configDir, 'hooks', 'gsd-check-update.js'), '');
    hush(t);
    const hookOpts = { platform, runtime: 'claude', execPath: 'C:/node/node.exe' };
    const own = buildHookCommand(configDir, 'gsd-check-update.js', hookOpts);
    const run = (settings) => {
      rewriteLegacyManagedNodeHookCommands(settings, CHAIN, { ...hookOpts, installDir: configDir, isGlobal });
      applySettingsJsonHooks(settings, {
        runtime: 'claude', isGlobal, targetDir: configDir, postToolEvent: 'PostToolUse', hookEvents: 'claude',
        extendedHookEvents: [], hooksSurface: 'settings-json', hookOpts, localCmd: () => null,
        localShellCmd: () => null, updateCheckCommand: own,
      });
    };
    return { own, run };
  }
  const updateChecks = (settings) => commandsOf(settings).filter((c) => c.includes('gsd-check-update.js'));
  const holding = (argument) => ({ hooks: { SessionStart: [{ hooks: [hook(argument)] }] } });

  for (const platform of ['win32', 'linux']) {
    test(`${platform}: the update check is added beside a brace or letter-case spelling, once`, (t) => {
      for (const [argument, project] of NOT_READ) {
        const { own, run } = installs(t, platform, !project);
        const settings = holding(argument);
        for (let round = 0; round < 3; round++) {
          run(settings);
          assert.deepStrictEqual(updateChecks(settings), [hook(argument).command, own], `${argument}, install ${round + 1}`);
        }
      }
    });
  }

  test('linux: every spelling that runs is one the runner rewrite converts', (t) => {
    for (const [argument, project] of RUNS) {
      const { run } = installs(t, 'linux', !project);
      const settings = holding(argument);
      run(settings);
      assert.strictEqual(updateChecks(settings).length, 1, argument);
      assert.ok(!updateChecks(settings)[0].startsWith('& '), argument);
    }
  });

  for (const isGlobal of [false, true]) {
    const spelled = isGlobal ? ['"$env:HOME', '"$HOME'] : ['"$CLAUDE_PROJECT_DIR', '"$env:CLAUDE_PROJECT_DIR'];
    test(`${isGlobal ? 'global' : 'local'} install: the update check is added beside a call that does not run`, (t) => {
      const root = sandbox(t);
      const configDir = path.join(root, '.claude');
      homeAt(t, root);
      write(path.join(configDir, 'hooks', 'gsd-check-update.js'), '');
      t.mock.method(console, 'log', () => {});
      t.mock.method(console, 'warn', () => {});
      const own = buildHookCommand(configDir, 'gsd-check-update.js', WIN32);
      for (const [start, added] of [[spelled[0], 1], [spelled[1], 0]]) {
        const settings = { hooks: { SessionStart: [{ hooks: [hook(`${start}/${SCRIPT}"`)] }] } };
        applySettingsJsonHooks(settings, {
          runtime: 'claude', isGlobal, targetDir: configDir, postToolEvent: 'PostToolUse', hookEvents: 'claude',
          extendedHookEvents: [], hooksSurface: 'settings-json', hookOpts: WIN32, localCmd: () => null,
          localShellCmd: () => null, updateCheckCommand: own,
        });
        const commands = hooksOf(settings).map(({ hook: h }) => h.command);
        assert.strictEqual(commands.filter((c) => c === own).length, added, start);
      }
    });
  }

  test('a call that does not run does not make an install portable', (t) => {
    const root = sandbox(t);
    const configDir = path.join(root, '.claude');
    homeAt(t, root);
    write(path.join(configDir, 'hooks', 'gsd-check-update.js'), '');
    for (const [start, portable] of [['"$env:HOME', false], ['"$HOME', true]]) {
      const settings = { hooks: { SessionStart: [{ hooks: [hook(`${start}/${SCRIPT}"`)] }] } };
      assert.strictEqual(keepsPortableHooks(settings, configDir), portable, start);
    }
  });
});

// Claude's statusLine on Windows has an absolute path, portable or not, so it says nothing about how the install was made.
describe('an absolute statusLine does not count against a portable install (#7539)', () => {
  const WIN32 = { platform: 'win32', runtime: 'claude', execPath: 'C:/node/node.exe' };
  const SH = ['gsd-session-state.sh', 'gsd-validate-commit.sh', 'gsd-phase-boundary.sh', 'gsd-graphify-update.sh'];
  const JS = ['gsd-check-update.js', 'gsd-prompt-guard.js', 'gsd-read-guard.js', 'gsd-write-guard.js'];
  // [case, portable `.sh` calls, portable `.js` calls, absolute `.js` calls, hand-written `$HOME` calls; portable]
  const ROWS = [['only the sh hooks', 4, 0, 0, 0, true], ['the sh hooks and one js hook', 4, 1, 0, 0, true],
    ['one js hook', 0, 1, 0, 0, true], ['the sh hooks and four js hooks', 4, 4, 0, 0, true],
    ['one hand-written $HOME call among absolute ones', 0, 0, 3, 1, false]];
  for (const [label, sh, portableJs, absoluteJs, byHand, portable] of ROWS) {
    test(`${label}: ${portable ? '' : 'not '}portable, with and without a statusLine`, (t) => {
      const root = sandbox(t);
      const configDir = path.join(root, '.claude');
      homeAt(t, root);
      for (const file of [...SH, ...JS, 'gsd-statusline.js']) write(path.join(configDir, 'hooks', file), '');
      const command = (text) => ({ type: 'command', command: text, shell: 'powershell' });
      const hooks = [
        ...SH.slice(0, sh).map((file) => ({ type: 'command', command: `bash "$HOME/.claude/hooks/${file}"` })),
        ...JS.slice(0, portableJs).map((file) => command(buildHookCommand(configDir, file, { ...WIN32, portableHooks: true }))),
        ...JS.slice(0, absoluteJs).map((file) => command(buildHookCommand(configDir, file, WIN32))),
        ...JS.slice(absoluteJs, absoluteJs + byHand).map((file) => command(`node "$HOME/.claude/hooks/${file}"`)),
      ];
      const statusLine = { type: 'command', command: buildHookCommand(configDir, 'gsd-statusline.js', { ...WIN32, statusLine: true }) };
      for (const settings of [{ hooks: { PreToolUse: [{ hooks }] } }, { hooks: { PreToolUse: [{ hooks }] }, statusLine }]) {
        const copy = structuredClone(settings);
        rewriteLegacyManagedNodeHookCommands(copy, 'runner', { ...WIN32, installDir: configDir, isGlobal: true });
        assert.strictEqual(keepsPortableHooks(copy, configDir), portable, `statusLine: ${Boolean(copy.statusLine)}`);
      }
    });
  }

  test('a portable Windows file that a POSIX host rewrote stays portable', (t) => {
    const root = sandbox(t);
    const configDir = path.join(root, '.claude');
    homeAt(t, root);
    for (const file of [...JS, 'gsd-statusline.js']) write(path.join(configDir, 'hooks', file), '');
    const settings = {
      hooks: { PreToolUse: [{ hooks: JS.map((file) => ({ type: 'command', shell: 'powershell',
        command: buildHookCommand(configDir, file, { ...WIN32, portableHooks: true }) })) }] },
      statusLine: { type: 'command', command: buildHookCommand(configDir, 'gsd-statusline.js', { ...WIN32, statusLine: true }) },
    };
    rewriteLegacyManagedNodeHookCommands(settings, CHAIN, { platform: 'linux', runtime: 'claude', installDir: configDir, isGlobal: true });
    assert.strictEqual(keepsPortableHooks(settings, configDir), true);
  });
});

// A call counts as there only when the shell this install writes for can run it: a PowerShell call that stays on a
// POSIX host (GSD's own, under a folder parsePowerShellScript cannot spell for bash) does not keep GSD's call out.
describe('a call counts only in the shell this install writes for (#7539)', () => {
  // The command's text, and the `shell` key, which overrides it.
  const inHostShell = ({ command, shell }, platform) => command.startsWith('& ') === (platform === 'win32')
    && (shell === undefined || shell === (platform === 'win32' ? 'powershell' : 'bash'));
  const hostOf = (platform) => ({ platform, runtime: 'claude', execPath: 'C:/node/node.exe' });

  /** A config folder under `name` with every row's script, and what one install on `platform` does to `settings`. */
  function shared(t, name, { portableHooks = false, isGlobal = true } = {}) {
    const home = portableHooks ? sandbox(t) : path.join(sandbox(t), name);
    const configDir = portableHooks ? path.join(home, name, '.claude') : path.join(home, '.claude');
    homeAt(t, home);
    hush(t);
    for (const { file } of SETTINGS_JSON_HOOK_ROWS) write(path.join(configDir, 'hooks', file), '');
    const install = (settings, platform, execPath = 'C:/node/node.exe') => {
      const hookOpts = { ...hostOf(platform), portableHooks, execPath };
      const chain = execPath === 'C:/node/node.exe' ? CHAIN : buildNodeRunnerChainToken({ execPath });
      const localPrefix = '"$CLAUDE_PROJECT_DIR"/.claude';
      const own = (file) => {
        if (isGlobal) return buildHookCommand(configDir, file, hookOpts);
        return platform === 'win32' ? buildPowerShellLocalHookCommand({ ...hookOpts, localPrefix, hookFile: file })
          : `${chain} ${localPrefix}/hooks/${file}`;
      };
      rewriteLegacyManagedNodeHookCommands(settings, chain, { ...hookOpts, installDir: configDir, isGlobal });
      applySettingsJsonHooks(settings, {
        runtime: 'claude', isGlobal, targetDir: configDir, postToolEvent: 'PostToolUse', hookEvents: 'claude',
        extendedHookEvents: [], hooksSurface: 'settings-json', hookOpts, localCmd: own,
        localShellCmd: (file) => `bash "$HOME/.claude/hooks/${file}"`, updateCheckCommand: own('gsd-check-update.js'),
        contextMonitorCommand: own('gsd-context-monitor.js'), promptGuardCommand: own('gsd-prompt-guard.js'),
        readGuardCommand: own('gsd-read-guard.js'), readInjectionScannerCommand: own('gsd-read-injection-scanner.js'),
        configReloadCommand: own('gsd-config-reload.js'),
      });
      projectPowerShellHookShell(settings, configDir);
      return settings;
    };
    return { configDir, install };
  }

  /** The JavaScript rows: how many calls each has, and how many of them are in the shell of `platform`. */
  function rowCalls(settings, platform) {
    const hooks = hooksOf(settings).map(({ hook }) => hook);
    return SETTINGS_JSON_HOOK_ROWS.filter(({ file }) => file.endsWith('.js')).map(({ file }) => {
      const calls = hooks.filter(({ command }) => command.includes(file));
      return [file, calls.length, calls.filter((hook) => inHostShell(hook, platform)).length];
    }).filter(([, calls]) => calls > 0);
  }

  // Windows cannot create a `"`.
  const UNSPELLABLE = ['a$b', 'a$(touch x)b', 'a`id`b', ...(process.platform === 'win32' ? [] : ['a"b'])];

  for (const name of UNSPELLABLE) {
    test(`linux under ${JSON.stringify(name)}: every row gets a call of GSD's beside the PowerShell one`, (t) => {
      const { install } = shared(t, name);
      const settings = install({}, 'win32');
      // The rows nothing repairs: a guard row's call of the very file is rewritten to the command written today.
      const windows = commandsOf(settings).filter((command) => command.startsWith('& ')
        && /gsd-(check-update|context-monitor)\.js/.test(command));
      assert.strictEqual(windows.length, 2);
      install(settings, 'linux');
      for (const [file, , inShell] of rowCalls(settings, 'linux')) assert.strictEqual(inShell, 1, file);
      for (const command of windows) assert.ok(commandsOf(settings).includes(command), command);
    });
  }

  for (const [name, perRow, first, second] of [['plain', 1, 'win32', 'linux'], ['plain', 1, 'linux', 'win32'],
    ['a$b', 2, 'win32', 'linux'], ['a$b', 2, 'linux', 'win32']]) {
    test(`${JSON.stringify(name)}, ${first} first, then in turn: each host has one call per row, and nothing piles up`, (t) => {
      const { configDir, install } = shared(t, name);
      const settings = install({}, first);
      const sizes = [];
      for (let round = 0; round < 3; round++) {
        for (const platform of [second, first]) {
          install(settings, platform);
          for (const [file, calls, inShell] of rowCalls(settings, platform)) {
            assert.strictEqual(inShell, 1, `${platform}, ${file}`);
            assert.ok(calls <= perRow, `${platform}, ${file}: ${calls} calls`);
          }
          sizes.push(commandsOf(settings).length);
        }
      }
      assert.deepStrictEqual(sizes.slice(2), [...sizes.slice(0, 2), ...sizes.slice(0, 2)]);
      // Uninstall asks each call whether it is this install's.
      for (const { hook } of hooksOf(settings)) assert.ok(isThisInstallsHook(hook, configDir, true), hook.command);
    });
  }

  for (const [name, platform] of [['plain', 'linux'], ['a$b', 'win32']]) {
    test(`a portable ${platform} file under ${JSON.stringify(name)} is portable on whichever host reads it`, (t) => {
      const { configDir, install } = shared(t, name, { portableHooks: true });
      const settings = install({}, platform);
      for (const command of commandsOf(settings)) assert.ok(command.includes('$HOME'), command);
      assert.strictEqual(keepsPortableHooks(settings, configDir), true);
    });
  }

  test('linux: an entry of the user marked for PowerShell stays, and GSD\'s call is added beside it', (t) => {
    const { install } = shared(t, 'plain');
    const theirs = 'bash "$HOME/.claude/hooks/gsd-node-runner.sh" "node" "$HOME/.claude/hooks/gsd-check-update.js"';
    for (const [extra, count] of [[{ shell: 'powershell' }, 2], [{}, 1]]) {
      const settings = install({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: theirs, ...extra }] }] } }, 'linux');
      const calls = commandsOf(settings).filter((command) => command.includes('gsd-check-update.js'));
      assert.ok(calls.includes(theirs), 'the entry stays');
      assert.strictEqual(calls.length, count, JSON.stringify(extra));
    }
  });

  /** A file standing for Git Bash, which a win32 builder asks for by GSD_BASH_PATH; returns the runner it writes. */
  function stubBash(t) {
    const bash = path.join(sandbox(t), 'Git', 'bin', 'bash.exe').replace(/\\/g, '/');
    write(bash, '');
    const before = process.env.GSD_BASH_PATH;
    process.env.GSD_BASH_PATH = bash;
    t.after(() => {
      if (before === undefined) delete process.env.GSD_BASH_PATH;
      else process.env.GSD_BASH_PATH = before;
    });
    return JSON.stringify(bash);
  }

  // [host, scope, script, the builder's command for it with a node path of the test's choice, runtime]
  function todays(configDir, execPath, gitBash) {
    const local = '"$CLAUDE_PROJECT_DIR"/.claude';
    const out = [];
    for (const [platform, runtime] of [['linux', 'claude'], ['win32', 'claude'], ['win32', 'qwen']]) {
      const opts = { ...hostOf(platform), runtime, execPath };
      for (const file of ['gsd-check-update.js', 'gsd-session-state.sh']) {
        const sh = file.endsWith('.sh');
        const bashRunner = platform === 'win32' ? gitBash : 'bash';
        out.push([platform, true, file, buildHookCommand(configDir, file, opts), runtime]);
        out.push([platform, true, file, buildHookCommand(configDir, file, { ...opts, portableHooks: true }), runtime]);
        out.push([platform, false, file, buildHookCommand(configDir, file, opts), runtime]);
        out.push([platform, false, file, sh
          ? buildLocalShellHookCommand({ localPrefix: local, hookFile: file, bashRunner, runtime, platform })
          : buildLocalJsHookCommand({ ...opts, localPrefix: local, hookFile: file, runnerToken: buildNodeRunnerChainToken(opts) }), runtime]);
      }
    }
    out.push(['win32', true, 'gsd-statusline.js',
      buildHookCommand(configDir, 'gsd-statusline.js', { ...hostOf('win32'), execPath, statusLine: true }), 'claude']);
    return out.filter(([, , , command]) => command !== null);
  }

  test('a call stands in when it is today\'s command, whatever node path is baked into it, and only then', (t) => {
    const { configDir } = shared(t, 'plain');
    const asked = todays(configDir, '/opt/node-old/bin/node', stubBash(t));
    assert.ok(asked.length > 12);
    for (const [platform, isGlobal, file, command, runtime] of asked) {
      const stands = standsInFor(configDir, isGlobal, { ...hostOf(platform), runtime, execPath: '/opt/node-new/bin/node' });
      const where = `${runtime} ${platform}, ${isGlobal ? 'global' : 'local'}: ${command}`;
      const shell = command.startsWith('& ') ? 'powershell' : undefined;
      assert.strictEqual(stands({ command, ...(shell && { shell }) }), true, where);
      assert.strictEqual(stands({ command }), true, `${where}, no key`);
      assert.strictEqual(stands({ command, shell: shell ? 'bash' : 'powershell' }), false, `${where}, the other shell`);
      // One character more or less anywhere outside the node path.
      for (const changed of [` ${command}`, `${command} `, `${command};`, command.slice(0, -1), command.slice(1),
        command.replace(file, `x${file}`), command.replace('/hooks/', '/hooks/./')]) {
        if (changed !== command) assert.strictEqual(stands({ command: changed }), false, `${where} as ${changed}`);
      }
      if (!command.includes('/opt/node-old/bin/node')) continue;
      for (const node of ['a"; touch x; "', "a'; touch x; '", '$(touch x)', '`touch x`', 'a\\', 'a\ntouch x']) {
        const broken = command.split('/opt/node-old/bin/node').join(node);
        const quote = command[command.indexOf('/opt/node-old/bin/node') - 1];
        // In double quotes a single quote is a letter, and in single quotes `$` and a backtick are.
        const letter = quote === '"' ? node.startsWith("a'")
          : !command.startsWith('powershell ') && !node.startsWith("a'") && !node.includes('\n');
        assert.strictEqual(stands({ command: broken }), letter, `${where} with ${JSON.stringify(node)}`);
      }
    }
  });

  for (const [platform, scope, portableHooks] of [['linux', 'global', false], ['linux', 'global', true], ['linux', 'local', false],
    ['win32', 'global', false], ['win32', 'global', true], ['win32', 'local', false]]) {
    test(`${platform}, ${scope}${portableHooks ? ', portable' : ''}: node upgrades add no call`, (t) => {
      const { install } = shared(t, 'plain', { isGlobal: scope === 'global', portableHooks });
      const settings = install({}, platform, '/opt/node1/bin/node');
      const size = commandsOf(settings).length;
      for (let i = 2; i <= 6; i++) {
        install(settings, platform, `/opt/node${i}/bin/node`);
        assert.strictEqual(commandsOf(settings).length, size, `upgrade ${i - 1}: ${commandsOf(settings).join('\n')}`);
      }
    });
  }

  const session = (command, extra) => ({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command, ...extra }] }] } });
  const callsOf = (settings, file) => hooksOf(settings).map(({ hook }) => hook).filter(({ command }) => command.includes(file));
  /** `count` calls of `file` after three installs on `platform`, one of them in its shell; `dead` is not asked. */
  function assertCalls(install, settings, platform, file, count, dead) {
    for (let i = 0; i < 3; i++) install(settings, platform);
    const calls = callsOf(settings, file);
    assert.strictEqual(calls.length, count, JSON.stringify(calls));
    const shellHook = file.endsWith('.sh');
    assert.strictEqual(calls.filter((hook) => hook.command !== dead).filter((hook) => (shellHook ? !hook.command.startsWith('&') && hook.shell === undefined
      : inHostShell(hook, platform))).length, 1, JSON.stringify(calls));
  }

  test('linux: a hand-written $HOME call ends as this install\'s command, not joined by a second one', (t) => {
    const { configDir, install } = shared(t, 'plain');
    const file = 'gsd-check-update.js';
    for (const command of [`node "$HOME/.claude/hooks/${file}"`, `${CHAIN} "$HOME/.claude/hooks/${file}"`]) {
      const settings = install(session(command), 'linux');
      assert.deepStrictEqual(callsOf(settings, file).map((hook) => hook.command),
        [buildHookCommand(configDir, file, hostOf('linux'))], command);
    }
  });

  test('linux: a call with the `& ` GSD once wrote is rewritten, not joined by a second one', (t) => {
    const { configDir, install } = shared(t, 'plain');
    const dir = configDir.replace(/\\/g, '/');
    for (const [command, file] of [[`& node "${dir}/hooks/gsd-check-update.js"`, 'gsd-check-update.js'],
      [`& "/usr/bin/node" "${dir}/hooks/gsd-check-update.js"`, 'gsd-check-update.js'],
      [`& bash "${dir}/hooks/gsd-session-state.sh"`, 'gsd-session-state.sh']]) {
      assertCalls(install, session(command), 'linux', file, 1);
    }
  });

  test('a call of the #1693 form is rewritten by a local install and joined by GSD\'s own by a global one', (t) => {
    const command = '"/usr/bin/node" "\\"$CLAUDE_PROJECT_DIR\\"/.claude/hooks/gsd-check-update.js"';
    for (const platform of ['linux', 'win32']) {
      const local = shared(t, `local-${platform}`, { isGlobal: false });
      assertCalls(local.install, session(command), platform, 'gsd-check-update.js', 1);
      const global = shared(t, `global-${platform}`);
      assertCalls(global.install, session(command), platform, 'gsd-check-update.js', 2, command);
    }
  });

  test('a relative call of an older local install is anchored to the project folder', (t) => {
    for (const platform of ['linux', 'win32']) {
      const { install } = shared(t, platform, { isGlobal: false });
      assertCalls(install, session('node .claude/hooks/gsd-check-update.js'), platform, 'gsd-check-update.js', 1);
      assertCalls(install, session('bash .claude/hooks/gsd-session-state.sh'), platform, 'gsd-session-state.sh', 1);
    }
  });

  test('linux: today\'s command marked for PowerShell does not keep GSD\'s call out', (t) => {
    const { configDir, install } = shared(t, 'plain');
    const command = buildHookCommand(configDir, 'gsd-check-update.js', hostOf('linux'));
    assertCalls(install, session(command, { shell: 'powershell' }), 'linux', 'gsd-check-update.js', 2);
    // The runner rewrite takes the key off the command it writes.
    const node = `node "${configDir.replace(/\\/g, '/')}/hooks/gsd-check-update.js"`;
    assertCalls(install, session(node, { shell: 'powershell' }), 'linux', 'gsd-check-update.js', 1);
  });

  test('win32: a `.sh` call marked for PowerShell loses the key with its rewrite', (t) => {
    const { install } = shared(t, 'plain');
    const command = 'bash "$HOME/.claude/hooks/gsd-session-state.sh"';
    const settings = install(session(command, { shell: 'powershell' }), 'win32');
    for (const hook of callsOf(settings, 'gsd-session-state.sh')) assert.strictEqual(hook.shell, undefined, hook.command);
    assertCalls(install, settings, 'win32', 'gsd-session-state.sh', 1);
  });

  test('win32: a quoted `$CLAUDE_PROJECT_DIR` call marked for PowerShell becomes a local install\'s command', (t) => {
    const file = 'gsd-check-update.js';
    const command = `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${file}"`;
    // A global install does not own a project's call: it stays, and GSD's own is added beside it.
    assertCalls(shared(t, 'global').install, session(command, { shell: 'powershell' }), 'win32', file, 2);
    const { install } = shared(t, 'local', { isGlobal: false });
    const settings = session(command, { shell: 'powershell' });
    assertCalls(install, settings, 'win32', file, 1);
    const today = buildPowerShellLocalHookCommand({ ...hostOf('win32'), localPrefix: '"$CLAUDE_PROJECT_DIR"/.claude',
      hookFile: file });
    assert.deepStrictEqual(callsOf(settings, file), [{ type: 'command', command: today, shell: 'powershell' }]);
  });

  for (const runtime of ['qwen', 'augment', 'codebuddy', 'hermes']) {
    test(`win32, ${runtime}: a \`.sh\` call of this install gets the bash runner written today`, (t) => {
      const { configDir } = shared(t, 'plain');
      stubBash(t);
      const dir = configDir.replace(/\\/g, '/');
      const host = { ...hostOf('win32'), runtime };
      for (const [isGlobal, script] of [[true, `"${dir}/hooks/gsd-session-state.sh"`],
        [false, '"$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-session-state.sh']]) {
        const stands = standsInFor(configDir, isGlobal, host);
        for (const runner of ['bash', '"C:/Moved/Git/bin/bash.exe"']) {
          const settings = session(`${runner} ${script}`);
          rewriteLegacyManagedNodeHookCommands(settings, CHAIN, { ...host, installDir: configDir, isGlobal });
          const [hook] = callsOf(settings, 'gsd-session-state.sh');
          assert.strictEqual(stands(hook), true, hook.command);
        }
        for (const runner of ['sh', 'zsh']) {
          const settings = session(`${runner} ${script}`);
          rewriteLegacyManagedNodeHookCommands(settings, CHAIN, { ...host, installDir: configDir, isGlobal });
          assert.ok(commandsOf(settings)[0].startsWith(`${runner} `), commandsOf(settings)[0]);
        }
      }
    });
  }

  // The reading of an unquoted path with spaces must stay linear: this many spaces never finished when it was not.
  test('a `.sh` call with a very long run of spaces is read and written with one', (t) => {
    const { configDir } = shared(t, 'plain');
    const dir = configDir.replace(/\\/g, '/');
    const settings = session(`bash${' '.repeat(50000)}"${dir}/hooks/gsd-session-state.sh"`);
    rewriteLegacyManagedNodeHookCommands(settings, CHAIN, { ...hostOf('linux'), installDir: configDir, isGlobal: true });
    assert.strictEqual(commandsOf(settings)[0], `bash "${dir}/hooks/gsd-session-state.sh"`);
  });

  test('a chain of the user\'s own, and a script of the user\'s behind GSD\'s chain, stay byte for byte', (t) => {
    const script = '"$HOME/.claude/hooks/gsd-check-update.js"';
    const theirs = [
      `"$(for n in "$HOME/.nvm/node" /usr/bin/node; do [ -x "$n" ] && echo "$n" && break; done)" ${script}`,
      `"$(for n in a b; do team-audit "$n"; break; done)" ${script}`,
      '"$(for n in a; do break; done)"; team-audit "$(for m in b; do break; done)" "$HOME/.claude/hooks/my-hook.js"',
      `${CHAIN} "$HOME/.claude/hooks/my-hook.js"`,
      `${CHAIN} "$HOME/.claude/hooks/gsd-mine.js"`,
    ];
    theirs.forEach((command, i) => {
      const { configDir, install } = shared(t, `theirs${i}`);
      for (const file of ['my-hook.js', 'gsd-mine.js']) write(path.join(configDir, 'hooks', file), '');
      const entry = { type: 'command', command, shell: 'bash' };
      const settings = install({ hooks: { Stop: [{ hooks: [{ ...entry }] }] }, statusLine: { ...entry } }, 'linux');
      assert.deepStrictEqual(settings.hooks.Stop[0].hooks[0], entry);
      assert.deepStrictEqual(settings.statusLine, entry);
    });
  });

  // A token out of its quotes is shell syntax: a rewrite takes only plain path characters out of them.
  test('a rewrite takes no shell syntax out of the quotes of a path', (t) => {
    const { configDir } = shared(t, 'plain', { isGlobal: false });
    const ps = buildPowerShellLocalHookCommand({ ...hostOf('win32'), localPrefix: '"$CLAUDE_PROJECT_DIR"/.claude',
      hookFile: 'gsd-check-update.js' });
    const odd = '/;echo;MARK;/../.claude';
    fs.mkdirSync(path.join(path.dirname(configDir), ';echo;MARK;'));
    const js = `"node" "\\"$CLAUDE_PROJECT_DIR\\"${odd}/hooks/gsd-check-update.js"`;
    const psOdd = ps.replace('/.claude/hooks/', `${odd}/hooks/`);
    // A `.sh` call's path is read and written as the builders spell it, so the folder text is gone. A node call's and a
    // PowerShell call's token is taken as it stands, is no managed file name or plain path, and stays.
    for (const [command, written] of [
      [js, js],
      [`bash "\\"$CLAUDE_PROJECT_DIR\\"${odd}/hooks/gsd-session-state.sh"`,
        'bash "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-session-state.sh'],
      [psOdd, psOdd],
    ]) {
      const settings = session(command);
      rewriteLegacyManagedNodeHookCommands(settings, CHAIN, { ...hostOf('linux'), installDir: configDir, isGlobal: false });
      assert.strictEqual(commandsOf(settings)[0], written);
    }
  });

  test('a rewrite writes an unquoted variable path quoted', (t) => {
    const { configDir } = shared(t, 'plain', { isGlobal: false });
    const settings = session('node $CLAUDE_PROJECT_DIR/.claude/hooks/gsd-check-update.js');
    rewriteLegacyManagedNodeHookCommands(settings, CHAIN, { ...hostOf('linux'), installDir: configDir, isGlobal: false });
    assert.strictEqual(commandsOf(settings)[0], `${CHAIN} "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-check-update.js`);
  });

  test('a `.sh` call in a form GSD once wrote ends as one call', (t) => {
    const bash = '"C:/Program Files/Git/bin/bash.exe" "$HOME/.claude/hooks/gsd-session-state.sh"';
    for (const command of [bash, `& ${bash}`]) {
      assertCalls(shared(t, `p${command.length}`).install, session(command), 'linux', 'gsd-session-state.sh', 1);
    }
    const encoded = '"C:/Program Files/Git/bin/bash.exe" "\\"$CLAUDE_PROJECT_DIR\\"/.claude/hooks/gsd-session-state.sh"';
    assertCalls(shared(t, 'local', { isGlobal: false }).install, session(encoded), 'win32', 'gsd-session-state.sh', 1);
    for (const platform of ['linux', 'win32']) {
      const { configDir, install } = shared(t, `a b ${platform}`);
      const command = `bash ${configDir.replace(/\\/g, '/')}/hooks/gsd-session-state.sh`;
      const settings = install(session(command), platform);
      assert.strictEqual(callsOf(settings, 'gsd-session-state.sh').length, 1, JSON.stringify(commandsOf(settings)));
      assert.ok(!commandsOf(settings).includes(command));
    }
  });
});

describe('the installer migration\'s list of bundled hook files (#7539, #3628)', () => {
  test('is the list of shipped hooks without the Windows shims the installer generates', () => {
    const { BUNDLED_GSD_HOOK_FILES } = require('../gsd-core/bin/lib/installer-migration-report.cjs');
    assert.deepStrictEqual([...BUNDLED_GSD_HOOK_FILES].sort(),
      SHIPPED_HOOK_FILES.filter((file) => !file.endsWith('.cmd')).map((file) => `hooks/${file}`).sort());
  });
});

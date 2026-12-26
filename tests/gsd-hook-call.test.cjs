/**
 * #7539 / #7540: a user hook that only names a GSD hook script is the user's. Uninstall removes, and an install counts
 * as registered, only what calls the script (or the url and args forms of #1004 and #976).
 *
 * The commands are literals, never built with the code under test.
 */
'use strict';

const { describe, test } = require('node:test');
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
  applySettingsJsonHooks, buildHookCommand, reconcileManagedShellHookCommands, registersHook,
  rewriteLegacyManagedNodeHookCommands,
} = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
const {
  gsdHookCallFile, gsdHookCallPath, gsdHookWorks, gsdScriptPlace, installHookFile, isGsdHookName, SHIPPED_HOOK_FILES,
} = require('../gsd-core/bin/lib/gsd-hook-call.cjs');
const { cleanupOrphanedHooks } = require('../bin/install.js');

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
  ]) {
    test(name, (t) => {
      const at = tree(t);
      const dir = at(...installDir);
      const hook = { command: '/opt/launcher', args: [at(...script)] };
      assert.strictEqual(installHookFile(at(...script), dir, { isGlobal: true }), expected, name);
      assert.strictEqual(registersHook(hook, 'gsd-check-update', dir, true), expected !== null, name);
    });
  }

  test('a second install keeps an args entry spelled through a link as the only one (#976)', (t) => {
    const root = createTempDir('gsd-7539-link-');
    t.after(() => cleanup(root));
    const real = fs.realpathSync(root);
    const link = path.join(real, 'link');
    fs.symlinkSync(real, link, 'junction');
    const run = () => runMinimalInstall({ runtime: 'claude', scope: 'global', root: real, extraArgs: ['--no-sdk'] });
    run();
    const file = path.join(real, '.claude', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entry = { type: 'command', command: '/opt/launcher', args: [path.join(link, '.claude', 'hooks', FILE)] };
    settings.hooks.SessionStart = [{ hooks: [entry] }];
    fs.writeFileSync(file, JSON.stringify(settings, null, 2));

    run();

    const found = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.SessionStart.flatMap((g) => g.hooks)
      .filter((h) => [h.command, ...(h.args || [])].some((text) => text.includes(FILE)));
    assert.deepStrictEqual(found, [entry]);
  });
});

// Real installs and uninstalls, as a user runs them.
const SECRET = 'SECRET-7539';
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2));
const hooksOf = (settings) => Object.entries(settings.hooks || {})
  .flatMap(([event, groups]) => groups.flatMap((g) => g.hooks.map((h) => ({ event, hook: h }))));
const commandsOf = (settings) => hooksOf(settings).map(({ hook }) => hook.command);

function sandbox(t) {
  const root = createTempDir('gsd-7539-');
  t.after(() => cleanup(root));
  return root;
}
const install = (root, runtime, extraArgs = []) => runMinimalInstall({
  runtime, scope: 'global', root, extraArgs: ['--no-sdk', ...extraArgs],
});
const claudeSettings = (root) => path.join(root, '.claude', 'settings.json');

const userHooks = () => ({
  PreToolUse: [{ matcher: 'Write', hooks: [
    { type: 'command', command: `echo ${SECRET} checked gsd-write-guard.js >> /dev/null`, timeout: FIXTURE_HOOK_TIMEOUT_SECONDS },
  ] }],
  PostToolUse: [{ hooks: [{ type: 'command', command: `sha256sum hooks/gsd-context-monitor.js # ${SECRET}` }] }],
});

describe('a user hook that names a GSD script survives install and uninstall (#7539, #7540)', () => {
  test('Claude: every row registers beside it, a second install changes nothing, uninstall keeps it', (t) => {
    const clean = sandbox(t);
    install(clean, 'claude');
    const expected = commandsOf(readJson(claudeSettings(clean))).length;

    const root = sandbox(t);
    fs.mkdirSync(path.dirname(claudeSettings(root)), { recursive: true });
    const user = userHooks();
    writeJson(claudeSettings(root), { hooks: user });
    const first = install(root, 'claude');

    const installed = readJson(claudeSettings(root));
    const own = commandsOf(installed).filter((c) => c.includes(SECRET));
    assert.deepStrictEqual(own, commandsOf({ hooks: user }));
    assert.strictEqual(commandsOf(installed).length, expected + own.length, 'every row must register beside them');
    assert.strictEqual(hooksOf(installed).find(({ hook }) => hook.command === own[0]).hook.timeout, FIXTURE_HOOK_TIMEOUT_SECONDS);
    const noted = splitLines(first.stdout).filter((line) => line.includes('is not a plain call'));
    assert.ok(noted.some((line) => line.includes('PreToolUse') && line.includes('gsd-write-guard.js')), first.stdout);
    assert.ok(noted.some((line) => line.includes('PostToolUse') && line.includes('gsd-context-monitor.js')), first.stdout);
    assert.ok(!first.stdout.includes(SECRET), 'no command text may be printed');

    const bytes = fs.readFileSync(claudeSettings(root), 'utf8');
    install(root, 'claude');
    assert.strictEqual(fs.readFileSync(claudeSettings(root), 'utf8'), bytes);

    const removed = install(root, 'claude', ['--uninstall']);
    const after = readJson(claudeSettings(root));
    assert.deepStrictEqual(commandsOf(after), commandsOf({ hooks: user }));
    const kept = splitLines(removed.stdout).filter((line) => line.includes('kept an entry'));
    assert.ok(kept.some((line) => line.includes('PreToolUse') && line.includes('gsd-write-guard.js')), removed.stdout);
    assert.ok(kept.some((line) => line.includes('PostToolUse') && line.includes('gsd-context-monitor.js')), removed.stdout);
    assert.ok(!removed.stdout.includes(SECRET), 'no command text may be printed');
  });

  test('Claude: a statusLine that only names the statusline script stays through uninstall', (t) => {
    const root = sandbox(t);
    install(root, 'claude');
    const settings = readJson(claudeSettings(root));
    const statusLine = { type: 'command', command: `cat hooks/gsd-statusline.js | wc -l # ${SECRET}` };
    writeJson(claudeSettings(root), { ...settings, statusLine });

    const removed = install(root, 'claude', ['--uninstall']);

    assert.deepStrictEqual(readJson(claudeSettings(root)).statusLine, statusLine);
    assert.ok(splitLines(removed.stdout).some((line) => line.includes('statusLine') && line.includes('gsd-statusline.js')),
      removed.stdout);
    assert.ok(!removed.stdout.includes(SECRET), 'no command text may be printed');
  });

  test('Claude: a blocking guard on the old 5 s timeout is raised again (#3981)', (t) => {
    const root = sandbox(t);
    install(root, 'claude');
    const settings = readJson(claudeSettings(root));
    const guards = hooksOf(settings).filter(({ hook }) => hook.timeout === 120);
    assert.ok(guards.length > 0);
    for (const { hook } of guards) hook.timeout = 5;
    writeJson(claudeSettings(root), settings);

    install(root, 'claude');

    assert.strictEqual(hooksOf(readJson(claudeSettings(root))).filter(({ hook }) => hook.timeout === 120).length,
      guards.length);
  });

  test('Codex: config.toml and hooks.json keep the hooks that only name a script', (t) => {
    const root = sandbox(t);
    const codex = path.join(root, '.codex');
    fs.mkdirSync(codex, { recursive: true });
    const named = `sha256sum hooks/gsd-check-update.js # ${SECRET}`;
    const userGroup = { hooks: [{ type: 'command', command: named }] };
    writeJson(path.join(codex, 'hooks.json'), { hooks: { SessionStart: [userGroup] } });
    fs.writeFileSync(path.join(codex, 'config.toml'),
      `[[hooks.SessionStart]]\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "${named}"\n`);
    const tomlCount = () => splitLines(fs.readFileSync(path.join(codex, 'config.toml'), 'utf8'))
      .filter((line) => line === `command = "${named}"`).length;
    const jsonCount = () => commandsOf(readJson(path.join(codex, 'hooks.json'))).filter((c) => c === named).length;

    install(root, 'codex');
    assert.deepStrictEqual([tomlCount(), jsonCount()], [1, 1]);

    install(root, 'codex', ['--uninstall']);
    assert.deepStrictEqual([tomlCount(), jsonCount()], [1, 1]);
  });
});

// Folder names a shell reads specially. GSD's builders write them as they are, or JSON-escaped, or as PowerShell
// literals; its own commands there must still be its own.
describe('a config path with `$`, a backtick, a quote or a space (#7539)', () => {
  for (const [runtime, file] of [['claude', 'settings.json'], ['codex', 'hooks.json']]) {
    for (const name of ['a$b', 'a`b', 'a"b', 'a b']) {
      test(`${runtime} under ${JSON.stringify(name)}: three installs add nothing, uninstall leaves nothing`, (t) => {
        const root = path.join(sandbox(t), name);
        try {
          fs.mkdirSync(root);
        } catch (error) {
          t.skip(`this platform cannot create the folder: ${error.code}`);
          return;
        }
        const settings = path.join(root, `.${runtime}`, file);
        const counts = [1, 2, 3].map(() => {
          install(root, runtime);
          return commandsOf(readJson(settings)).length;
        });
        assert.ok(counts[0] > 0);
        assert.deepStrictEqual(counts, [counts[0], counts[0], counts[0]]);

        install(root, runtime, ['--uninstall']);
        const after = fs.existsSync(settings) ? readJson(settings) : {};
        assert.deepStrictEqual(commandsOf(after), []);
        assert.strictEqual(after.statusLine, undefined);
      });
    }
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

describe('what install and uninstall say about hooks they leave (#7539, #7540)', () => {
  const settingsWith = (root, hooks) => {
    fs.mkdirSync(path.dirname(claudeSettings(root)), { recursive: true });
    writeJson(claudeSettings(root), { hooks });
  };
  const linesWith = (output, ...words) => splitLines(output).filter((line) => words.every((word) => line.includes(word)));
  const RELIED = 'relies on that entry and registered none of its own';

  for (const [name, hook] of [
    ['args', (root) => ({ type: 'command', command: '/opt/launcher',
      args: [path.join(root, '.claude', 'hooks', 'gsd-check-update.js')] })],
    ['url', () => ({ type: 'http', url: 'http://127.0.0.1:1/hooks/gsd-check-update' })],
  ]) {
    test(`a row left to the user's ${name} entry is named, without its text`, (t) => {
      const root = sandbox(t);
      settingsWith(root, { SessionStart: [{ hooks: [hook(root)] }] });
      const first = install(root, 'claude');
      assert.strictEqual(linesWith(first.stdout, 'SessionStart', 'gsd-check-update.js', RELIED).length, 1, first.stdout);
      assert.ok(!first.stdout.includes('/opt/launcher') && !first.stdout.includes('127.0.0.1'));
    });
  }

  for (const [name, entry] of [
    ['another path', () => ({ matcher: 'Write', hooks: [{ type: 'command', command: 'node "/nowhere/hooks/gsd-write-guard.js"' }] })],
    ['`async`', (own) => ({ matcher: 'Write', hooks: [{ type: 'command', command: own, async: true }] })],
    ['`if`', (own) => ({ matcher: 'Write', hooks: [{ type: 'command', command: own, if: 'Write(*.md)' }] })],
    ['a narrower matcher', (own) => ({ matcher: 'Read', hooks: [{ type: 'command', command: own }] })],
  ]) {
    test(`the write guard is registered beside a call with ${name}`, (t) => {
      const root = sandbox(t);
      install(root, 'claude');
      const guard = commandsOf(readJson(claudeSettings(root))).find((c) => c.includes('gsd-write-guard.js'));
      settingsWith(root, { PreToolUse: [entry(guard)] });

      install(root, 'claude');

      const full = readJson(claudeSettings(root)).hooks.PreToolUse
        .filter((g) => g.matcher === 'Write')
        .flatMap((g) => g.hooks)
        .filter((h) => h.command === guard && !h.if && !h.async);
      assert.strictEqual(full.length, 1);
    });
  }

  test('an event name from the file is printed with its control characters escaped', (t) => {
    const root = sandbox(t);
    install(root, 'claude');
    const settings = readJson(claudeSettings(root));
    settings.hooks['Evil\u001b[31m\u202e'] = [{ hooks: [{ type: 'command', command: 'cat gsd-write-guard.js' }] }];
    writeJson(claudeSettings(root), settings);

    const removed = install(root, 'claude', ['--uninstall']);

    assert.strictEqual(linesWith(removed.stdout, String.raw`Evil\x1b[31m\u202e`, 'kept an entry').length, 1, removed.stdout);
    assert.ok(!removed.stdout.includes('\u001b[31m\u202e'));
  });

  for (const [file, write] of [
    ['hooks.json', (p, command) => writeJson(p, { hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } })],
    ['config.toml', (p, command) => fs.writeFileSync(p,
      `[[hooks.SessionStart]]\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "${command}"\n`)],
  ]) {
    test(`Codex ${file}: install and uninstall name a hook that only names the script`, (t) => {
      const root = sandbox(t);
      fs.mkdirSync(path.join(root, '.codex'), { recursive: true });
      write(path.join(root, '.codex', file), `sha256sum hooks/gsd-check-update.js # ${SECRET}`);

      const installed = install(root, 'codex');
      assert.strictEqual(linesWith(installed.stdout, 'SessionStart', 'gsd-check-update.js', 'is not a plain call').length, 1,
        installed.stdout);
      const removed = install(root, 'codex', ['--uninstall']);
      assert.strictEqual(linesWith(removed.stdout, 'SessionStart', 'gsd-check-update.js', 'kept an entry').length, 1,
        removed.stdout);
      assert.ok(!`${installed.stdout}${removed.stdout}`.includes(SECRET), 'no command text may be printed');
    });
  }
});

describe('a reinstall restores the full coverage of the six guard rows (#7539)', () => {
  // [script, event, matcher as installed, a part of it (null where the matcher names one tool)]
  const ROWS = [
    ['gsd-prompt-guard.js', 'PreToolUse', 'Write|Edit', 'Edit'],
    ['gsd-read-guard.js', 'PreToolUse', 'Write|Edit', 'Write'],
    ['gsd-worktree-path-guard.js', 'PreToolUse', 'Write|Edit|MultiEdit', 'Edit'],
    ['gsd-agent-isolation-guard.js', 'PreToolUse', 'Agent|Task', 'Agent'],
    ['gsd-write-guard.js', 'PreToolUse', 'Write', null],
    ['gsd-read-injection-scanner.js', 'PostToolUse', 'Read', null],
  ];
  const OWN_TIMEOUT = FIXTURE_HOOK_TIMEOUT_SECONDS + 600;

  // The groups of `event` that call `file`, as `{ matcher, hooks }` of that script only.
  const groupsOf = (root, event, file) => readJson(claudeSettings(root)).hooks[event]
    .map((g) => ({ matcher: g.matcher, hooks: g.hooks.filter((h) => h.command.includes(file)) }))
    .filter((g) => g.hooks.length > 0);

  // Install, replace the row's registration by `change(matcher, hook)`, then install again.
  function reinstallOver(t, event, file, change) {
    const root = sandbox(t);
    install(root, 'claude');
    const [group] = groupsOf(root, event, file);
    const settings = readJson(claudeSettings(root));
    settings.hooks = { [event]: [change(group.matcher, group.hooks[0])] };
    writeJson(claudeSettings(root), settings);
    const { stdout } = install(root, 'claude');
    const after = groupsOf(root, event, file);
    install(root, 'claude');
    assert.deepStrictEqual(groupsOf(root, event, file), after, 'a third install changes nothing');
    return { after, stdout, installed: group.hooks[0] };
  }

  for (const [file, event, matcher, part] of ROWS) {
    test(`${file}: installed under ${matcher}; a condition of the user keeps his entry and adds GSD's`, (t) => {
      const { after, installed } = reinstallOver(t, event, file, (m, hook) => {
        assert.strictEqual(m, matcher);
        return { matcher: m, hooks: [{ ...hook, if: 'Write(*.md)' }] };
      });
      const hooks = after.filter((g) => g.matcher === matcher).flatMap((g) => g.hooks);
      assert.deepStrictEqual(hooks.map((h) => h.if), ['Write(*.md)', undefined]);
      assert.strictEqual(hooks[1].command, installed.command);
    });

    test(`${file}: a wider matcher and a timeout of the user stay`, (t) => {
      const { after } = reinstallOver(t, event, file,
        (m, hook) => ({ matcher: `${m}|NotebookEdit`, hooks: [{ ...hook, timeout: OWN_TIMEOUT }] }));
      assert.deepStrictEqual(after.map((g) => [g.matcher, g.hooks.map((h) => h.timeout)]),
        [[`${matcher}|NotebookEdit`, [OWN_TIMEOUT]]]);
    });

    test(`${file}: under a matcher that names another tool, GSD's own is added`, (t) => {
      const { after, installed } = reinstallOver(t, event, file, (_m, hook) => ({ matcher: 'Nothing', hooks: [hook] }));
      assert.deepStrictEqual(after.map((g) => g.matcher), ['Nothing', matcher]);
      assert.strictEqual(after[1].hooks[0].command, installed.command);
    });

    if (part === null) continue;
    test(`${file}: a narrowed matcher is widened back, with a line`, (t) => {
      const { after, stdout } = reinstallOver(t, event, file,
        (_m, hook) => ({ matcher: part, hooks: [{ ...hook, timeout: OWN_TIMEOUT }] }));
      assert.deepStrictEqual(after.map((g) => [g.matcher, g.hooks.map((h) => h.timeout)]), [[matcher, [OWN_TIMEOUT]]]);
      assert.ok(splitLines(stdout).some((line) => /Updated .+ registration \(#7539\)/.test(line)), stdout);
    });
  }
});

describe('uninstall and a call of another folder (#7539)', () => {
  const guardAt = (script) => ({ PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: `node "${script}"` }] }] });
  for (const [name, exists] of [['is there', true], ['is gone', false]]) {
    test(`the script ${name}: the entry ${exists ? 'stays, with a line' : 'is removed'}`, (t) => {
      const root = sandbox(t);
      install(root, 'claude');
      const other = path.join(root, 'other', 'hooks', 'gsd-write-guard.js');
      if (exists) {
        fs.mkdirSync(path.dirname(other), { recursive: true });
        fs.writeFileSync(other, '// another install\n');
      }
      const settings = readJson(claudeSettings(root));
      settings.hooks = guardAt(other.split(path.sep).join('/'));
      settings.statusLine = { type: 'command', command: `node "${other.split(path.sep).join('/').replace('write-guard', 'statusline')}"` };
      if (exists) fs.writeFileSync(other.replace('write-guard', 'statusline'), '// another install\n');
      writeJson(claudeSettings(root), settings);

      const { stdout } = install(root, 'claude', ['--uninstall']);

      const left = readJson(claudeSettings(root));
      assert.strictEqual(commandsOf(left).length, exists ? 1 : 0);
      assert.strictEqual(left.statusLine !== undefined, exists);
      assert.strictEqual(splitLines(stdout).some((line) => line.includes('another folder')), exists, stdout);
    });
  }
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
  test('an args entry does not keep a guard row', (t) => {
    const root = sandbox(t);
    install(root, 'claude');
    const own = path.join(root, '.claude', 'hooks', 'gsd-write-guard.js');
    const settings = readJson(claudeSettings(root));
    settings.hooks = { PreToolUse: [{ matcher: 'Write', hooks: [
      { type: 'command', command: 'sha256sum', args: [own] },
      { type: 'command', command: 'node "/nowhere/hooks/gsd-write-guard.js"' },
    ] }] };
    writeJson(claudeSettings(root), settings);

    install(root, 'claude');

    const hooks = readJson(claudeSettings(root)).hooks.PreToolUse.flatMap((g) => g.hooks)
      .filter((h) => !h.args && h.command.includes('gsd-write-guard.js') && !h.command.includes('/nowhere/'));
    assert.strictEqual(hooks.length, 1);
  });
  // Root keys stay above the first table; tables go below the last one.
  for (const [name, above, below] of [
    ['a quoted event name with a dot', '',
      '\n[["hooks"."Session.Start"]]\n[["hooks"."Session.Start".hooks]]\ncommand = "sha256sum hooks/gsd-check-update.js"\n'],
    ['an inline table', 'hooks = { SessionStart = [ { hooks = [ { type = "command", command = "sha256sum hooks/gsd-check-update.js" } ] } ] }\n', ''],
  ]) {
    test(`Codex config.toml with ${name}: uninstall names the hook`, (t) => {
      const root = sandbox(t);
      install(root, 'codex');
      const config = path.join(root, '.codex', 'config.toml');
      fs.writeFileSync(config, above + fs.readFileSync(config, 'utf8') + below);
      const { stdout } = install(root, 'codex', ['--uninstall']);
      assert.ok(splitLines(stdout).some((line) => line.includes('kept an entry') && line.includes('gsd-check-update.js')), stdout);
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
});

describe('uninstall removes the hooks of every event install registers (#7539)', () => {
  test('Qwen: none is left, SubagentStart among them', (t) => {
    const root = sandbox(t);
    install(root, 'qwen');
    const settings = path.join(root, '.qwen', 'settings.json');
    assert.ok(hooksOf(readJson(settings)).some(({ event }) => event === 'SubagentStart'), 'the fixture registers it');

    install(root, 'qwen', ['--uninstall']);

    assert.deepStrictEqual(commandsOf(fs.existsSync(settings) ? readJson(settings) : {}), []);
  });
});

const printed = (stdout, ...words) => splitLines(stdout).filter((line) => words.every((word) => line.includes(word)));
const slashed = (file) => file.split(path.sep).join('/');
const otherScript = (root, file) => {
  const script = path.join(root, 'other', 'hooks', file);
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '// another install\n');
  return slashed(script);
};

describe('the install\'s scope comes from the installer, not from where its folder is (#7539)', () => {
  // The sandbox is both the home folder and the project.
  for (const runtime of ['claude', 'qwen']) {
    test(`${runtime} --local with the project as the home folder: uninstall leaves no hook`, (t) => {
      const root = sandbox(t);
      const local = (extra = []) => runMinimalInstall({ runtime, scope: 'local', root, extraArgs: ['--no-sdk', ...extra] });
      const { configDir } = local();
      const count = () => ['settings.json', 'settings.local.json'].map((f) => path.join(configDir, f))
        .filter((f) => fs.existsSync(f)).reduce((n, f) => n + commandsOf(readJson(f)).length, 0);
      const first = count();
      assert.ok(first > 0);
      local();
      assert.strictEqual(count(), first);
      local(['--uninstall']);
      assert.strictEqual(count(), 0);
    });
  }

  test('a global install outside the home folder keeps a project\'s guard entry and registers its own', (t) => {
    const root = sandbox(t);
    const home = sandbox(t);
    const global = (extra = []) => runMinimalInstall({
      runtime: 'claude', scope: 'global', root, extraArgs: ['--no-sdk', ...extra], extraEnv: isolatedEnv({ home }),
    });
    global();
    const settings = readJson(claudeSettings(root));
    const command = 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-write-guard.js';
    settings.hooks = { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command }] }] };
    writeJson(claudeSettings(root), settings);

    const installed = global();
    const guards = () => commandsOf(readJson(claudeSettings(root))).filter((c) => c.includes('gsd-write-guard.js'));
    assert.strictEqual(guards().length, 2);
    assert.strictEqual(printed(installed.stdout, 'gsd-write-guard.js', 'cannot resolve here', 'run twice').length, 1,
      installed.stdout);

    const removed = global(['--uninstall']);
    assert.strictEqual(commandsOf(readJson(claudeSettings(root))).length, 1);
    assert.strictEqual(printed(removed.stdout, 'gsd-write-guard.js', 'cannot resolve here').length, 1, removed.stdout);
  });

  test('a path through $CLAUDE_CONFIG_DIR that names this folder is this install\'s', (t) => {
    const root = sandbox(t);
    const { configDir } = install(root, 'claude');
    const settings = readJson(claudeSettings(root));
    settings.hooks = { PreToolUse: [{ matcher: 'Write', hooks: [
      { type: 'command', command: 'node "$CLAUDE_CONFIG_DIR/hooks/gsd-write-guard.js"' },
    ] }] };
    writeJson(claudeSettings(root), settings);

    runMinimalInstall({
      runtime: 'claude', scope: 'global', root, extraArgs: ['--no-sdk', '--uninstall'], extraEnv: { CLAUDE_CONFIG_DIR: configDir },
    });

    assert.deepStrictEqual(commandsOf(readJson(claudeSettings(root))), []);
  });

  test('every row\'s call of another folder stays through uninstall', (t) => {
    const root = sandbox(t);
    install(root, 'claude');
    const settings = readJson(claudeSettings(root));
    const move = (hook) => {
      const file = /gsd-[\w-]+\.(?:js|sh)(?=[^/]*$)/.exec(hook.command)[0];
      hook.command = `${file.endsWith('.sh') ? 'bash' : 'node'} "${otherScript(root, file)}"`;
    };
    hooksOf(settings).forEach(({ hook }) => move(hook));
    move(settings.statusLine);
    writeJson(claudeSettings(root), settings);

    install(root, 'claude', ['--uninstall']);

    const left = readJson(claudeSettings(root));
    assert.deepStrictEqual(commandsOf(left), commandsOf(settings));
    assert.deepStrictEqual(left.statusLine, settings.statusLine);
  });
});

describe('a call of another path is not this install\'s registration (#7539)', () => {
  const withHooks = (t, hooks) => {
    const root = sandbox(t);
    const { configDir } = install(root, 'claude');
    const settings = readJson(claudeSettings(root));
    settings.hooks = hooks((file) => path.join(configDir, 'hooks', file), root);
    writeJson(claudeSettings(root), settings);
    return { root, again: () => install(root, 'claude') };
  };

  test('a dead context monitor path: GSD registers its own and leaves that entry\'s group as it was, with one line', (t) => {
    const dead = 'node "/nowhere/hooks/gsd-context-monitor.js"';
    const { root, again } = withHooks(t, () => ({ PostToolUse: [{ hooks: [{ type: 'command', command: dead }] }] }));
    const first = again();
    const post = readJson(claudeSettings(root)).hooks.PostToolUse;
    assert.strictEqual(post.flatMap((g) => g.hooks).filter((h) => h.command.includes('gsd-context-monitor.js')).length, 2);
    assert.deepStrictEqual([post[0].matcher, post[0].hooks[0].timeout], [undefined, undefined]);
    const bytes = fs.readFileSync(claudeSettings(root), 'utf8');
    const second = again();
    assert.strictEqual(fs.readFileSync(claudeSettings(root), 'utf8'), bytes);
    for (const { stdout } of [first, second]) {
      assert.strictEqual(printed(stdout, 'settings.json', '1 hook calls a GSD script', 'there is no file').length, 1, stdout);
      assert.strictEqual(printed(stdout, 'gsd-context-monitor.js', 'run twice').length, 0, stdout);
      assert.ok(!stdout.includes('/nowhere/'));
    }
  });

  test('a guard added beside an args entry and beside an existing other path says each may run twice', (t) => {
    const { again } = withHooks(t, (own, root) => ({ PreToolUse: [{ matcher: 'Write', hooks: [
      { type: 'command', command: 'node', args: [own('gsd-write-guard.js')] },
      { type: 'command', command: `node "${otherScript(root, 'gsd-write-guard.js')}"` },
    ] }] }));
    const { stdout } = again();
    assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'in args or url', 'run twice').length, 1, stdout);
    assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'in another folder', 'run twice').length, 1, stdout);
  });

  test('a row left to an args entry says so also beside a call of a dead path', (t) => {
    const { again } = withHooks(t, (own) => ({ SessionStart: [{ hooks: [
      { type: 'command', command: '/opt/launcher', args: [own('gsd-check-update.js')] },
      { type: 'command', command: 'node "/nowhere/hooks/gsd-check-update.js"' },
    ] }] }));
    const { stdout } = again();
    assert.strictEqual(printed(stdout, 'gsd-check-update.js', 'relies on that entry').length, 1, stdout);
    assert.ok(!stdout.includes('/opt/launcher') && !stdout.includes('/nowhere/'));
  });

  test('GSD\'s own guard under a shorter timeout keeps it, with a line that names both', (t) => {
    const root = sandbox(t);
    install(root, 'claude');
    const settings = readJson(claudeSettings(root));
    const guard = (value) => hooksOf(value).find(({ hook }) => hook.command.includes('gsd-write-guard.js')).hook;
    const own = guard(settings).timeout;
    guard(settings).timeout = 0.001;
    writeJson(claudeSettings(root), settings);

    const { stdout } = install(root, 'claude');

    assert.strictEqual(guard(readJson(claudeSettings(root))).timeout, 0.001);
    assert.strictEqual(printed(stdout, 'gsd-write-guard.js', '0.001 s', `${own} s`).length, 1, stdout);
  });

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

describe('Codex install keeps a config.toml call of another folder\'s script (#7539)', () => {
  for (const [name, exists] of [['is there', true], ['is gone', false]]) {
    test(`the script ${name}: the section ${exists ? 'stays' : 'is removed'} on install and uninstall`, (t) => {
      const root = sandbox(t);
      install(root, 'codex');
      const other = slashed(path.join(root, 'other', 'hooks', 'gsd-check-update.js'));
      if (exists) otherScript(root, 'gsd-check-update.js');
      const config = path.join(root, '.codex', 'config.toml');
      fs.appendFileSync(config, `\n[[hooks.SessionStart]]\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = 'node "${other}"'\n`);
      const held = () => (fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '').includes(other);

      install(root, 'codex');
      assert.strictEqual(held(), exists);
      install(root, 'codex', ['--uninstall']);
      assert.strictEqual(held(), exists);
    });
  }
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

  // The installer's own places, each over one settings.json or config.toml that holds a call of every kind.
  const calls = (root, configDir, file) => KINDS.map(({ kind }) => `node "${pathOfKind(root, configDir, kind, file)}"`);

  test('#338 move: only this install\'s calls leave the shared settings.json, a missing one outside hooks/ stays', (t) => {
    const root = sandbox(t);
    const local = () => runMinimalInstall({ runtime: 'claude', scope: 'local', root, extraArgs: ['--no-sdk'] });
    const { configDir } = local();
    const [own, deadOutside, other, unresolved] = calls(root, configDir, 'gsd-write-guard.js');
    const deadInside = `node "${slashed(configDir)}/old/hooks/gsd-write-guard.js"`;
    const statusLine = hookOf(`node "${pathOfKind(root, configDir, 'another folder', 'gsd-statusline.js')}"`);
    const shared = path.join(configDir, 'settings.json');
    writeJson(shared, { statusLine, hooks: { PreToolUse: [{ matcher: 'Write',
      hooks: [own, deadInside, deadOutside, other, unresolved].map((command) => hookOf(command)) }] } });

    local();

    const left = readJson(shared);
    assert.deepStrictEqual(commandsOf(left), [deadInside, deadOutside, other, unresolved]);
    assert.deepStrictEqual(left.statusLine, statusLine);
  });

  test('a retired hook leaves the shared settings.json only when it is this install\'s', (t) => {
    const root = sandbox(t);
    const local = () => runMinimalInstall({ runtime: 'claude', scope: 'local', root, extraArgs: ['--no-sdk'] });
    const { configDir } = local();
    const commands = calls(root, configDir, 'gsd-notify.sh').map((c) => c.replace(/^node/, 'bash'));
    const deadInside = `bash "${slashed(configDir)}/hooks/gsd-notify.sh"`;
    const shared = path.join(configDir, 'settings.json');
    writeJson(shared, { hooks: { Stop: [{ hooks: [deadInside, ...commands.slice(1)].map((c) => hookOf(c)) }] } });

    local();

    assert.deepStrictEqual(commandsOf(readJson(shared)), commands.slice(1));
  });

  for (const [name, args] of [['uninstall', ['--uninstall']], ['the Antigravity settings.json prune (#6648)', []]]) {
    test(`${name}: only this install's calls go`, (t) => {
      const root = sandbox(t);
      const runtime = args.length ? 'claude' : 'antigravity';
      const global = (extraArgs) => runMinimalInstall({ runtime, scope: 'global', root, extraArgs: ['--no-sdk', ...extraArgs] });
      const { configDir } = global([]);
      const all = calls(root, configDir, 'gsd-write-guard.js');
      const file = path.join(configDir, 'settings.json');
      const settings = fs.existsSync(file) ? readJson(file) : {};
      writeJson(file, { ...settings, hooks: { PreToolUse: [{ matcher: 'Write', hooks: all.map((c) => hookOf(c)) }] } });

      global(args);

      assert.deepStrictEqual(commandsOf(readJson(file)).filter((c) => all.includes(c)), all.slice(2));
    });
  }

  test('the Codex config.toml strip takes this install\'s calls only', (t) => {
    const root = sandbox(t);
    const { configDir } = install(root, 'codex');
    const all = calls(root, configDir, 'gsd-check-update.js');
    const config = path.join(configDir, 'config.toml');
    fs.appendFileSync(config, all.map((c) => `\n[[hooks.SessionStart]]\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = '${c}'\n`).join(''));

    install(root, 'codex', ['--uninstall']);

    const left = fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '';
    assert.deepStrictEqual(all.map((c) => left.includes(`'${c}'`)), [false, false, true, true]);
  });
});

describe('a runtime whose two scopes share one settings.json, project = home folder (#7539)', () => {
  test('a global uninstall takes the local install\'s calls with their scripts, and keeps a project\'s own', (t) => {
    const root = sandbox(t);
    const run = (scope, extra = []) => runMinimalInstall({ runtime: 'qwen', scope, root, extraArgs: ['--no-sdk', ...extra] });
    run('local');
    const { configDir } = run('global');
    const file = path.join(configDir, 'settings.json');
    const settings = readJson(file);
    const kept = [
      'node "$CLAUDE_PROJECT_DIR"/tools/hooks/gsd-write-guard.js',
      `node "${slashed(otherScript(root, 'gsd-write-guard.js'))}"`,
    ];
    settings.hooks.PreToolUse.push({ matcher: 'Bash', hooks: kept.map((c) => hookOf(c)) });
    writeJson(file, settings);

    run('global', ['--uninstall']);

    assert.deepStrictEqual(commandsOf(readJson(file)), kept);
  });
});

describe('what the last review asked (#7539)', () => {
  for (const [name, extra] of [['with an `if`', { if: 'Write(x)' }], ['that is async', { async: true }]]) {
    test(`an own guard entry ${name}: GSD adds its own and says the script may run twice`, (t) => {
      const root = sandbox(t);
      install(root, 'claude');
      const settings = readJson(claudeSettings(root));
      const own = hooksOf(settings).find(({ hook }) => hook.command.includes('gsd-write-guard.js')).hook;
      settings.hooks = { PreToolUse: [{ matcher: 'Write', hooks: [{ ...own, ...extra }] }] };
      writeJson(claudeSettings(root), settings);

      const { stdout } = install(root, 'claude');

      assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'under a condition or in the background', 'run twice').length, 1,
        stdout);
    });
  }

  for (const [name, value] of [['a string', '1'], ['null', null]]) {
    test(`a guard timeout that is ${name} stays, with a line`, (t) => {
      const root = sandbox(t);
      install(root, 'claude');
      const settings = readJson(claudeSettings(root));
      const guard = (from) => hooksOf(from).find(({ hook }) => hook.command.includes('gsd-write-guard.js')).hook;
      guard(settings).timeout = value;
      writeJson(claudeSettings(root), settings);

      const { stdout } = install(root, 'claude');

      assert.strictEqual(guard(readJson(claudeSettings(root))).timeout, value);
      assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'not a number').length, 1, stdout);
    });
  }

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

describe('the shared settings.json on a local uninstall (#7539)', () => {
  test('this install\'s calls leave; a missing script outside its folder stays', (t) => {
    const root = sandbox(t);
    // A home apart from the project, so that `$HOME/.claude` is not this install's folder.
    const home = sandbox(t);
    const local = (extra = []) => runMinimalInstall({
      runtime: 'claude', scope: 'local', root, extraArgs: ['--no-sdk', ...extra], extraEnv: isolatedEnv({ home }),
    });
    const { configDir } = local();
    const kept = [
      'node "/Users/bob/proj/.claude/hooks/gsd-write-guard.js"',
      'node "$HOME/.claude/hooks/gsd-write-guard.js"',
    ];
    const own = `node "${slashed(configDir)}/hooks/gsd-write-guard.js"`;
    const shared = path.join(configDir, 'settings.json');
    writeJson(shared, { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [own, ...kept].map((c) => hookOf(c)) }] } });

    local(['--uninstall']);

    assert.deepStrictEqual(commandsOf(readJson(shared)), kept);
  });

  test('a local install says which entries of the shared file stand beside its own', (t) => {
    const root = sandbox(t);
    const local = () => runMinimalInstall({ runtime: 'claude', scope: 'local', root, extraArgs: ['--no-sdk'] });
    const configDir = path.join(root, '.claude');
    fs.mkdirSync(configDir, { recursive: true });
    const commands = [
      `node "${slashed(otherScript(root, 'gsd-write-guard.js'))}"`,
      'node "/nowhere/.claude/hooks/gsd-prompt-guard.js"',
    ];
    const shared = path.join(configDir, 'settings.json');
    writeJson(shared, { hooks: { PreToolUse: [{ matcher: 'Write', hooks: commands.map((c) => hookOf(c)) }] } });

    const { stdout } = local();

    assert.strictEqual(printed(stdout, 'settings.json', 'gsd-write-guard.js', 'in another folder', 'run twice').length, 1, stdout);
    assert.strictEqual(printed(stdout, 'settings.json', '1 hook calls a GSD script', 'there is no file').length, 1, stdout);
    assert.deepStrictEqual(commandsOf(readJson(shared)), commands);
  });
});

describe('a renamed config folder (#7539)', () => {
  // Two homes: the folder installed under `a` is moved to the other one, so every old path in it is gone.
  for (const [runtime, folder] of [['claude', '.claude'], ['qwen', '.qwen']]) {
    test(`${runtime}: both sets of entries stand, one line says so, and uninstall leaves none`, (t) => {
      const root = sandbox(t);
      const at = (name) => path.join(root, name);
      const run = (name, extra = []) => {
        fs.mkdirSync(at(name), { recursive: true });
        return runMinimalInstall({ runtime, scope: 'global', root: at(name), extraArgs: ['--no-sdk', ...extra] });
      };
      const settingsIn = (name) => readJson(path.join(at(name), folder, 'settings.json'));
      const calling = (name) => commandsOf(settingsIn('b')).filter((c) => c.includes(`/${name}/${folder}/`)).length;
      run('a');
      const rows = commandsOf(settingsIn('a')).length;
      fs.mkdirSync(at('b'));
      fs.renameSync(path.join(at('a'), folder), path.join(at('b'), folder));

      for (const round of [1, 2]) {
        const { stdout } = run('b');
        assert.deepStrictEqual([calling('a'), calling('b')], [rows, rows], `install ${round}`);
        assert.strictEqual(printed(stdout, `${rows} hooks call GSD scripts`, 'there is no file').length, 1, stdout);
        assert.strictEqual(printed(stdout, 'the statusLine calls gsd-statusline.js', 'there is no file').length,
          settingsIn('b').statusLine?.command.includes(`/a/${folder}/`) ? 1 : 0, stdout);
      }
      run('b', ['--uninstall']);
      assert.strictEqual(commandsOf(settingsIn('b')).length, 0);
    });
  }
});

describe('a --portable-hooks install reinstalled without the flag stays portable (#7539, #3662)', () => {
  // The sandbox is the home folder, so the portable form of its `.claude` is `$HOME/.claude`.
  const run = (root, extraArgs = [], extraEnv = {}) => runMinimalInstall({
    runtime: 'claude', scope: 'global', root, extraArgs: ['--no-sdk', ...extraArgs], extraEnv,
  });
  const jsAndSh = (settings) => commandsOf(settings).filter((c) => /gsd-[\w-]+\.(?:js|sh)/.test(c));
  const assertPortable = (root, rows) => {
    const commands = jsAndSh(readJson(claudeSettings(root)));
    assert.strictEqual(commands.length, rows);
    assert.deepStrictEqual(commands.filter((c) => c.includes(slashed(root)) && !c.includes('$HOME/')), []);
    for (const command of commands) assert.ok(command.includes('$HOME/.claude/hooks/'), command);
  };
  const portable = (t, args = ['--portable-hooks'], env = {}) => {
    const root = sandbox(t);
    run(root, args, env);
    const rows = jsAndSh(readJson(claudeSettings(root))).length;
    assertPortable(root, rows);
    return { root, rows };
  };
  const edit = (root, change) => {
    const settings = readJson(claudeSettings(root));
    change(settings);
    writeJson(claudeSettings(root), settings);
  };
  const guardOf = (settings) => hooksOf(settings).find(({ hook }) => hook.command.includes('gsd-write-guard.js')).hook;

  for (const [name, args, env] of [['the flag', ['--portable-hooks'], {}], ['GSD_PORTABLE_HOOKS', [], { GSD_PORTABLE_HOOKS: '1' }]]) {
    test(`installed with ${name}: a plain reinstall changes nothing`, { skip: process.platform === 'win32' }, (t) => {
      const { root, rows } = portable(t, args, env);
      const bytes = fs.readFileSync(claudeSettings(root), 'utf8');
      run(root);
      assertPortable(root, rows);
      assert.strictEqual(fs.readFileSync(claudeSettings(root), 'utf8'), bytes);
    });
  }

  test('an outdated portable form becomes today\'s portable form', { skip: process.platform === 'win32' }, (t) => {
    const { root, rows } = portable(t);
    const today = guardOf(readJson(claudeSettings(root))).command;
    edit(root, (settings) => { guardOf(settings).command = 'node "$HOME/.claude/hooks/gsd-write-guard.js"'; });
    run(root);
    assertPortable(root, rows);
    assert.strictEqual(guardOf(readJson(claudeSettings(root))).command, today);
  });

  test('a missing row is added in portable form', { skip: process.platform === 'win32' }, (t) => {
    const { root, rows } = portable(t);
    edit(root, (settings) => {
      settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter((g) => !JSON.stringify(g).includes('gsd-write-guard.js'));
    });
    run(root);
    assertPortable(root, rows);
  });

  test('a narrowed matcher on a portable guard is widened', { skip: process.platform === 'win32' }, (t) => {
    const { root, rows } = portable(t);
    const group = (settings) => settings.hooks.PreToolUse.find((g) => JSON.stringify(g).includes('gsd-prompt-guard.js'));
    const full = group(readJson(claudeSettings(root))).matcher;
    edit(root, (settings) => { group(settings).matcher = 'Edit'; });
    run(root);
    assertPortable(root, rows);
    assert.strictEqual(group(readJson(claudeSettings(root))).matcher, full);
  });

  const KEPT = ['portable hook commands', 'uninstall, then install without the flag'];
  const absolute = (t) => {
    const root = sandbox(t);
    run(root);
    return { root, rows: jsAndSh(readJson(claudeSettings(root))).length };
  };

  test('an absolute install reinstalled with the flag becomes portable, every row of it', { skip: process.platform === 'win32' }, (t) => {
    const { root, rows } = absolute(t);
    run(root, ['--portable-hooks']);
    assertPortable(root, rows);
  });

  test('a file that mixes both forms becomes portable, and the next reinstall changes nothing', { skip: process.platform === 'win32' }, (t) => {
    const { root, rows } = portable(t);
    edit(root, (settings) => {
      for (const { hook } of hooksOf(settings).filter((_, i) => i % 2 === 0)) {
        // The script is the last file the command names: the portable form names the node runner first.
        const script = /gsd-[\w-]+\.(?:js|sh)/.exec(hook.command.split('/hooks/').pop())?.[0];
        if (script) hook.command = `${script.endsWith('.sh') ? 'bash' : 'node'} "${slashed(root)}/.claude/hooks/${script}"`;
      }
    });
    const { stdout } = run(root);
    assertPortable(root, rows);
    assert.strictEqual(printed(stdout, ...KEPT).length, 1, stdout);
    const bytes = fs.readFileSync(claudeSettings(root), 'utf8');
    run(root);
    assert.strictEqual(fs.readFileSync(claudeSettings(root), 'utf8'), bytes);
  });

  test('one hand-written $HOME call among absolute ones changes nothing and prints nothing', (t) => {
    const { root } = absolute(t);
    edit(root, (settings) => {
      hooksOf(settings).find(({ hook }) => hook.command.includes('gsd-check-update.js')).hook.command =
        'node "$HOME/.claude/hooks/gsd-check-update.js"';
    });
    const { stdout } = run(root);
    assert.strictEqual(printed(stdout, ...KEPT).length, 0, stdout);
    assert.deepStrictEqual(commandsOf(readJson(claudeSettings(root))).filter((c) => c.includes('gsd-node-runner')), []);
  });

  test('an install an older version wrote, every call a $HOME path, stays portable', { skip: process.platform === 'win32' }, (t) => {
    const { root, rows } = portable(t);
    edit(root, (settings) => {
      for (const hook of [...hooksOf(settings).map((found) => found.hook), settings.statusLine]) {
        const script = /gsd-[\w-]+\.(?:js|sh)/g.exec(hook.command.split('/hooks/').pop())?.[0];
        if (script) hook.command = `${script.endsWith('.sh') ? 'bash' : 'node'} "$HOME/.claude/hooks/${script}"`;
      }
    });
    run(root);
    assertPortable(root, rows);
  });

  test('the way back: uninstall, then install without the flag', { skip: process.platform === 'win32' }, (t) => {
    const { root } = portable(t);
    run(root, ['--uninstall']);
    const { stdout } = run(root);
    assert.strictEqual(printed(stdout, ...KEPT).length, 0, stdout);
    assert.deepStrictEqual(commandsOf(readJson(claudeSettings(root))).filter((c) => c.includes('$HOME/')), []);
  });
});

describe('Kimi and Antigravity keep a portable install portable (#7539)', () => {
  for (const [runtime, file] of [['kimi', ['.kimi', 'config.toml']], ['antigravity', ['.gemini', 'config', 'hooks.json']]]) {
    test(`${runtime}: a plain reinstall keeps every $HOME path`, { skip: process.platform === 'win32' }, (t) => {
      const root = sandbox(t);
      const run = (extra = []) => runMinimalInstall({ runtime, scope: 'global', root, extraArgs: ['--no-sdk', ...extra] });
      const homePaths = () => fs.readFileSync(path.join(root, ...file), 'utf8').split('$HOME/').length - 1;
      run(['--portable-hooks']);
      const before = homePaths();
      assert.ok(before > 0);
      const { stdout } = run();
      assert.strictEqual(homePaths(), before);
      assert.strictEqual(printed(stdout, 'portable hook commands').length, 1, stdout);
    });
  }
});

describe('a call with no file on this machine is left as written (#7539)', () => {
  test('another runner and a 5 second budget stay, byte for byte', (t) => {
    const root = sandbox(t);
    const gone = { type: 'command', command: '/usr/local/bin/node "/nowhere/hooks/gsd-write-guard.js"', timeout: LEGACY_GUARD_BUDGET_S };
    fs.mkdirSync(path.dirname(claudeSettings(root)), { recursive: true });
    writeJson(claudeSettings(root), { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [gone] }] } });
    for (const extra of [[], ['--portable-hooks']]) {
      install(root, 'claude', extra);
      const group = readJson(claudeSettings(root)).hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command === gone.command));
      assert.deepStrictEqual([group?.matcher, group?.hooks.find((h) => h.command === gone.command)], ['Write', gone]);
    }
  });
});

describe('the home-folder shared file says which project calls it removed (#7539)', () => {
  test('qwen: a global uninstall prints one line for the script', (t) => {
    const root = sandbox(t);
    const global = (extra = []) => runMinimalInstall({ runtime: 'qwen', scope: 'global', root, extraArgs: ['--no-sdk', ...extra] });
    const { configDir } = global();
    const file = path.join(configDir, 'settings.json');
    const settings = readJson(file);
    settings.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [hookOf('node "$CLAUDE_PROJECT_DIR"/.qwen/hooks/gsd-write-guard.js')] });
    writeJson(file, settings);

    const { stdout } = global(['--uninstall']);

    assert.strictEqual(printed(stdout, 'gsd-write-guard.js', 'through the project folder', 'add it again').length, 1, stdout);
  });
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

  test('a guard spelled through a link to this install is rewritten, not doubled', { skip: process.platform === 'win32' }, (t) => {
    const root = sandbox(t);
    const { configDir } = install(root, 'claude');
    const link = path.join(root, 'link');
    fs.symlinkSync(configDir, link);
    const settings = readJson(claudeSettings(root));
    settings.hooks = { PreToolUse: [{ matcher: 'Write', hooks: [hookOf(`node "${link}/hooks/gsd-write-guard.js"`)] }] };
    writeJson(claudeSettings(root), settings);

    install(root, 'claude');

    const guards = commandsOf(readJson(claudeSettings(root))).filter((c) => c.includes('gsd-write-guard.js'));
    assert.strictEqual(guards.length, 1);
    assert.ok(!guards[0].includes('/link/'));
  });
});

describe('a gsd-* file of the user or of a plugin is not GSD\'s (#7539)', () => {
  // [name, file under the config folder]: the user's own file in hooks/, and a plugin's copy of a shipped name.
  const FILES = [['mine', 'hooks/gsd-mine.js'], ['plugin', 'plugins/x/hooks/gsd-write-guard.js']];
  const userEntries = (configDir) => FILES.flatMap(([, file]) => ['node', 'bun'].map((runner) => ({
    type: 'command', command: `${runner} "${slashed(configDir)}/${file}"`, timeout: FIXTURE_HOOK_TIMEOUT_SECONDS,
  })));
  for (const [runtime, folder] of [['claude', '.claude'], ['qwen', '.qwen']]) {
    for (const scope of ['global', 'local']) {
      for (const [name, installs] of [
        ['a plain reinstall', [[], []]],
        ['the flag', [['--portable-hooks']]],
        ['the flag, then plain', [['--portable-hooks'], []]],
      ]) {
        test(`${runtime} ${scope}, ${name} and uninstall: entries and files stay byte for byte`, (t) => {
          const root = sandbox(t);
          const configDir = path.join(root, folder);
          const settingsFile = path.join(configDir,
            runtime === 'claude' && scope === 'local' ? 'settings.local.json' : 'settings.json');
          const run = (extra) => runMinimalInstall({ runtime, scope, root, extraArgs: ['--no-sdk', ...extra] });
          const entries = userEntries(configDir);
          // Added after a first install: the files arrive on a machine that already runs GSD.
          run([]);
          for (const [label, file] of FILES) {
            fs.mkdirSync(path.dirname(path.join(configDir, file)), { recursive: true });
            fs.writeFileSync(path.join(configDir, file), `// ${label}\n`);
          }
          const seeded = readJson(settingsFile);
          (seeded.hooks.Stop ??= []).push({ hooks: entries });
          writeJson(settingsFile, seeded);
          const assertKept = (when) => {
            const found = hooksOf(readJson(settingsFile)).map(({ hook }) => hook)
              .filter((hook) => entries.some((entry) => entry.command === hook.command));
            assert.deepStrictEqual(found, entries, when);
            for (const [label, file] of FILES) {
              assert.strictEqual(fs.readFileSync(path.join(configDir, file), 'utf8'), `// ${label}\n`, when);
            }
          };
          for (const extra of installs) {
            run(extra);
            assertKept(`install ${extra}`);
          }
          run(['--uninstall']);
          assertKept('uninstall');
        });
      }
    }
  }

  test('a registration of a removed GSD hook is still taken out', (t) => {
    const root = sandbox(t);
    const dead = `node "${slashed(root)}/.claude/hooks/gsd-intel-index.js"`;
    // Installed first: an unknown file in hooks/ of a folder with no manifest stops the installer's migration.
    install(root, 'claude');
    fs.writeFileSync(path.join(root, '.claude', 'hooks', 'gsd-intel-index.js'), '// removed\n');
    const settings = readJson(claudeSettings(root));
    (settings.hooks.Stop ??= []).push({ hooks: [{ type: 'command', command: dead }] });
    writeJson(claudeSettings(root), settings);
    install(root, 'claude');
    assert.ok(!commandsOf(readJson(claudeSettings(root))).includes(dead));
  });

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

describe('the retired shell update check is taken out of a settings file (#7539)', () => {
  for (const [name, exists] of [['is there', true], ['is missing', false]]) {
    test(`gsd-check-update.sh, the script ${name}: a reinstall removes the entry`, (t) => {
      const root = sandbox(t);
      install(root, 'claude');
      const file = path.join(root, '.claude', 'hooks', 'gsd-check-update.sh');
      if (exists) fs.writeFileSync(file, '# retired\n');
      const command = `bash "${slashed(file)}"`;
      const settings = readJson(claudeSettings(root));
      (settings.hooks.SessionStart ??= []).push({ hooks: [{ type: 'command', command }] });
      writeJson(claudeSettings(root), settings);
      install(root, 'claude');
      assert.ok(!commandsOf(readJson(claudeSettings(root))).includes(command));
    });
  }
});

// An old installer wrote `<config>/get-shit-done/hooks/gsd-update-check.js` into Codex's config.toml. // gsd-allow-legacy-name
describe('the old Codex update check below the config folder is GSD\'s (#7539)', () => {
  for (const [action, args] of [['reinstall', []], ['uninstall', ['--uninstall']]]) {
    for (const [name, inside, exists] of [
      ['there, below the config folder', true, true],
      ['missing, below the config folder', true, false],
      ['there, outside the config folder', false, true],
    ]) {
      test(`${action}, the script ${name}: the section ${inside ? 'is removed' : 'stays'}`, (t) => {
        const root = sandbox(t);
        install(root, 'codex');
        const base = inside ? path.join(root, '.codex') : path.join(root, 'else');
        const script = path.join(base, 'get-shit-done', 'hooks', 'gsd-update-check.js'); // gsd-allow-legacy-name
        if (exists) {
          fs.mkdirSync(path.dirname(script), { recursive: true });
          fs.writeFileSync(script, '//\n');
        }
        const config = path.join(root, '.codex', 'config.toml');
        fs.appendFileSync(config, `\n[[hooks.SessionStart]]\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = 'node "${slashed(script)}"'\n`);
        install(root, 'codex', args);
        const left = fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '';
        assert.strictEqual(left.includes(slashed(script)), !inside);
      });
    }
  }
});

describe('the installer migration\'s list of bundled hook files (#7539, #3628)', () => {
  test('is the list of shipped hooks without the Windows shims the installer generates', () => {
    const { BUNDLED_GSD_HOOK_FILES } = require('../gsd-core/bin/lib/installer-migration-report.cjs');
    assert.deepStrictEqual([...BUNDLED_GSD_HOOK_FILES].sort(),
      SHIPPED_HOOK_FILES.filter((file) => !file.endsWith('.cmd')).map((file) => `hooks/${file}`).sort());
  });
});

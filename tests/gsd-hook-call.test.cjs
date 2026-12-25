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
const path = require('node:path');
const fc = require('fast-check');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runMinimalInstall } = require('./helpers/install-shared.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { FIXTURE_HOOK_TIMEOUT_SECONDS } = require('./helpers/timeouts.cjs');
const { isManagedHookCommand } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { registersHook } = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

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
];

const CODEX_JSON_SHAPES = [
  call('"/usr/local/bin/node" "/u/.codex/hooks/gsd-context-monitor.js"'),
  call('"C:/u/.codex/hooks/gsd-check-update.cmd"'),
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
  call('cat /Users/John Doe/.claude/hooks/gsd-write-guard.js', { installDir: '/Users/John Doe/.claude' }),
  call('node audit.js /u/.claude/hooks/gsd-write-guard.js', { installDir: '/u/.claude' }),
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
  for (const [name, hook, expected] of [
    ['a call', { command: 'node /u/.claude/hooks/gsd-check-update.js' }, true],
    ['the url form (#1004)', { type: 'http', url: 'https://host/hooks/gsd-check-update' }, true],
    ['the args form of any launcher (#976)',
      { command: 'C:/launcher.exe', args: ['C:/u/.claude/hooks/gsd-check-update.js'] }, true],
    ['a command that only names it', { command: 'sha256sum /u/.claude/hooks/gsd-check-update.js' }, false],
    ['a command that only echoes the name', { command: 'echo gsd-check-update' }, false],
    ['an argument that only holds the name', { command: 'team-audit', args: ['--skip=gsd-check-update'] }, false],
    ['nothing', null, false],
  ]) {
    test(name, () => {
      assert.strictEqual(registersHook(hook, stem), expected);
    });
  }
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
    const noted = splitLines(first.stdout).filter((line) => line.includes('does not call it'));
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

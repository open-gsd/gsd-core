// #6648: Antigravity never loads settings.json hooks; GSD must register them in the native hooks.json
// (global ~/.gemini/config/hooks.json, local <project>/.agents/hooks.json) behind a protocol adapter.
// Real installer and adapter run as child processes in an isolated HOME; stdin is closed or written once.
// Rows follow .gsd/bug/fix-6648-antigravity-hooks-json/50-test-matrix.md.
'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');

const { runNode, runSeamAsync } = require('./helpers/process-seam.cjs');
const { cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

const ROOT = path.resolve(__dirname, '..');
const INSTALL_JS = path.join(ROOT, 'bin', 'install.js');
const ADAPTER_SRC = path.join(ROOT, 'hooks', 'gsd-antigravity-adapter.js');
const capabilityValidator = require('../gsd-core/bin/lib/capability-validator.cjs');
const hooksSurface = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
const { resolveInstallPlan } = require('../gsd-core/bin/lib/runtime-config-adapter-registry.cjs');

const AG_TOOLS = ['read_file', 'write_file', 'edit_file', 'run_command', 'invoke_subagent'];
const CLAUDE_TOKENS = ['Read', 'Write', 'Edit', 'MultiEdit', 'Bash', 'Agent', 'Task', 'Grep', 'SHELL'];
// The scripts antigravity registered under settings-json on origin/next (context-monitor is excluded for it).
const EXPECTED_KEYS = [
  'gsd-agent-isolation-guard', 'gsd-check-update', 'gsd-graphify-update', 'gsd-path-export', 'gsd-phase-boundary',
  'gsd-prompt-guard', 'gsd-read-guard', 'gsd-read-injection-scanner', 'gsd-secret-read-guard', 'gsd-session-state',
  'gsd-validate-commit', 'gsd-workflow-guard', 'gsd-worktree-path-guard', 'gsd-write-guard',
];

const tmpDirs = [];
function mkTmp(label) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `gsd-6648-${label}-`)));
  tmpDirs.push(dir);
  return dir;
}
after(() => { for (const dir of tmpDirs) cleanup(dir); });

function runInstall(home, cwd, args, override = {}) {
  return runNode([INSTALL_JS, ...args], { cwd, env: isolatedEnv({ home, override }) });
}

const globalHooksJson = (home) => path.join(home, '.gemini', 'config', 'hooks.json');
const agDir = (home) => path.join(home, '.gemini', 'antigravity');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

function toolGroups(hook) {
  return ['PreToolUse', 'PostToolUse'].flatMap((event) => (hook[event] || []));
}

describe('#6648 antigravity hooks.json install', () => {
  let home; let work; let hooks;
  before(() => {
    home = mkTmp('home');
    work = mkTmp('cwd');
    const r = runInstall(home, work, ['--antigravity', '--global']);
    assert.equal(r.exitCode, 0, r.stderr);
    hooks = readJson(globalHooksJson(home));
  });

  test('row 1: global install writes ~/.gemini/config/hooks.json as a gsd- named-hook map', () => {
    assert.ok(hooks && typeof hooks === 'object' && !Array.isArray(hooks));
    assert.ok(Object.keys(hooks).length > 0);
    for (const key of Object.keys(hooks)) assert.ok(key.startsWith('gsd-'), key);
  });

  test('row 2: events and handler shapes', () => {
    for (const [key, hook] of Object.entries(hooks)) {
      for (const event of Object.keys(hook)) assert.ok(['SessionStart', 'PreToolUse', 'PostToolUse'].includes(event), `${key}: ${event}`);
      for (const handler of hook.SessionStart || []) {
        assert.equal(handler.type, 'command');
        assert.equal(typeof handler.command, 'string');
        assert.ok(handler.hooks === undefined && handler.matcher === undefined, 'SessionStart is a flat handler array');
        if (handler.timeout !== undefined) assert.ok(Number.isInteger(handler.timeout) && handler.timeout > 0);
      }
      for (const group of toolGroups(hook)) {
        assert.equal(typeof group.matcher, 'string');
        assert.ok(Array.isArray(group.hooks) && group.hooks.length === 1);
        const [handler] = group.hooks;
        assert.equal(handler.type, 'command');
        assert.equal(typeof handler.command, 'string');
        if (handler.timeout !== undefined) assert.ok(Number.isInteger(handler.timeout) && handler.timeout > 0);
      }
    }
    assert.ok(hooks['gsd-check-update'].SessionStart);
    assert.ok(hooks['gsd-secret-read-guard'].PreToolUse);
    assert.ok(hooks['gsd-read-injection-scanner'].PostToolUse);
  });

  test('row 3: matchers are anchored alternations of Antigravity tool names only', () => {
    let groups = 0;
    for (const hook of Object.values(hooks)) {
      for (const { matcher } of toolGroups(hook)) {
        groups += 1;
        const m = /^\^\(\?:([a-z_|]+)\)\$$/.exec(matcher);
        assert.ok(m, `anchored alternation: ${matcher}`);
        for (const name of m[1].split('|')) assert.ok(AG_TOOLS.includes(name), `${name} in ${matcher}`);
        assert.ok(!/\b(Read|Write|Edit|MultiEdit|Bash|Agent|Task|Grep|SHELL)\b/.test(matcher), matcher);
      }
    }
    assert.ok(groups > 0);
  });

  test('row 4: registered scripts equal what antigravity got under settings-json; context monitor absent', () => {
    assert.deepEqual(Object.keys(hooks).sort(), EXPECTED_KEYS);
    assert.ok(!('gsd-context-monitor' in hooks));
    for (const [key, hook] of Object.entries(hooks)) {
      const commands = JSON.stringify(hook);
      assert.ok(commands.includes('gsd-antigravity-adapter.js'), key);
      assert.ok(commands.includes(`${key}.`), `${key} names its script`);
      assert.ok(fs.existsSync(path.join(agDir(home), 'hooks', 'gsd-antigravity-adapter.js')));
    }
  });

  test('row 6: settings.json carries no GSD-managed hooks after a fresh install', () => {
    const settings = readJson(path.join(agDir(home), 'settings.json'));
    assert.ok(!('hooks' in settings), JSON.stringify(settings.hooks));
  });

  test('row 5: local install writes <project>/.agents/hooks.json and nothing global', () => {
    const localHome = mkTmp('localhome');
    const project = mkTmp('project');
    const r = runInstall(localHome, project, ['--antigravity', '--local']);
    assert.equal(r.exitCode, 0, r.stderr);
    const local = readJson(path.join(project, '.agents', 'hooks.json'));
    assert.deepEqual(Object.keys(local).sort(), EXPECTED_KEYS);
    assert.ok(!fs.existsSync(globalHooksJson(localHome)));
    const settings = readJson(path.join(project, '.agents', 'settings.json'));
    assert.ok(!('hooks' in settings));
  });
});

describe('#6648 antigravity hooks.json reconcile', () => {
  const userHooks = {
    'user-lint': { PreToolUse: [{ matcher: '^run_command$', hooks: [{ type: 'command', command: 'echo hi' }] }] },
    'off-hook': { enabled: false, SessionStart: [{ type: 'command', command: 'echo off' }] },
  };

  test('row 8: user named hooks are kept unchanged and in order, GSD keys follow', () => {
    const home = mkTmp('r8');
    fs.mkdirSync(path.dirname(globalHooksJson(home)), { recursive: true });
    fs.writeFileSync(globalHooksJson(home), `${JSON.stringify(userHooks, null, 2)}\n`);
    const r = runInstall(home, mkTmp('r8cwd'), ['--antigravity', '--global']);
    assert.equal(r.exitCode, 0, r.stderr);
    const after8 = readJson(globalHooksJson(home));
    assert.deepEqual(Object.keys(after8).slice(0, 2), ['user-lint', 'off-hook']);
    assert.deepEqual(after8['user-lint'], userHooks['user-lint']);
    assert.deepEqual(after8['off-hook'], userHooks['off-hook']);
    assert.deepEqual(Object.keys(after8).slice(2).sort(), EXPECTED_KEYS);
  });

  test('row 9: a second install leaves hooks.json byte-identical', () => {
    const home = mkTmp('r9');
    const cwd = mkTmp('r9cwd');
    assert.equal(runInstall(home, cwd, ['--antigravity', '--global']).exitCode, 0);
    const first = fs.readFileSync(globalHooksJson(home));
    assert.equal(runInstall(home, cwd, ['--antigravity', '--global']).exitCode, 0);
    assert.ok(first.equals(fs.readFileSync(globalHooksJson(home))));
  });

  test('row 10: uninstall removes gsd- hooks, keeps user hooks, removes the adapter and staged scripts', () => {
    const home = mkTmp('r10');
    const cwd = mkTmp('r10cwd');
    fs.mkdirSync(path.dirname(globalHooksJson(home)), { recursive: true });
    fs.writeFileSync(globalHooksJson(home), `${JSON.stringify(userHooks, null, 2)}\n`);
    assert.equal(runInstall(home, cwd, ['--antigravity', '--global']).exitCode, 0);
    assert.ok(fs.existsSync(path.join(agDir(home), 'hooks', 'gsd-antigravity-adapter.js')));
    const r = runInstall(home, cwd, ['--antigravity', '--global', '--uninstall']);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepEqual(readJson(globalHooksJson(home)), userHooks);
    assert.ok(!fs.existsSync(path.join(agDir(home), 'hooks', 'gsd-antigravity-adapter.js')));
    assert.ok(!fs.existsSync(path.join(agDir(home), 'hooks', 'gsd-secret-read-guard.js')));

    const home2 = mkTmp('r10b');
    assert.equal(runInstall(home2, cwd, ['--antigravity', '--global']).exitCode, 0);
    assert.equal(runInstall(home2, cwd, ['--antigravity', '--global', '--uninstall']).exitCode, 0);
    assert.ok(!fs.existsSync(globalHooksJson(home2)), 'a file holding nothing else is removed');
  });

  test('row 11: a symlinked hooks.json is refused on install and uninstall, naming the opt-in', () => {
    const home = mkTmp('r11');
    const cwd = mkTmp('r11cwd');
    const targetDir = mkTmp('r11target');
    const target = path.join(targetDir, 'real.json');
    const seed = `${JSON.stringify(userHooks, null, 2)}\n`;
    fs.writeFileSync(target, seed);
    fs.mkdirSync(path.dirname(globalHooksJson(home)), { recursive: true });
    fs.symlinkSync(target, globalHooksJson(home));

    const install = runInstall(home, cwd, ['--antigravity', '--global']);
    assert.notEqual(install.exitCode, 0);
    assert.match(install.stderr + install.stdout, /GSD_ALLOW_SYMLINKED_DEST/);
    assert.ok(fs.lstatSync(globalHooksJson(home)).isSymbolicLink());
    assert.equal(fs.readFileSync(target, 'utf8'), seed);
    assert.ok(!fs.existsSync(path.join(agDir(home), 'hooks')), 'nothing was written before the refusal');

    assert.equal(runInstall(home, cwd, ['--antigravity', '--global'], { GSD_ALLOW_SYMLINKED_DEST: '1' }).exitCode, 0);
    const installed = fs.readFileSync(target, 'utf8');
    const un = runInstall(home, cwd, ['--antigravity', '--global', '--uninstall']);
    assert.notEqual(un.exitCode, 0);
    assert.match(un.stderr + un.stdout, /GSD_ALLOW_SYMLINKED_DEST/);
    assert.ok(fs.lstatSync(globalHooksJson(home)).isSymbolicLink());
    assert.equal(fs.readFileSync(target, 'utf8'), installed);
    assert.ok(fs.existsSync(path.join(agDir(home), 'hooks', 'gsd-antigravity-adapter.js')), 'uninstall left the install whole');
  });

  test('row 12: with the opt-in the link is kept and the target is written through', () => {
    const home = mkTmp('r12');
    const targetDir = mkTmp('r12target');
    const target = path.join(targetDir, 'real.json');
    fs.writeFileSync(target, `${JSON.stringify(userHooks, null, 2)}\n`);
    fs.mkdirSync(path.dirname(globalHooksJson(home)), { recursive: true });
    fs.symlinkSync(target, globalHooksJson(home));
    const r = runInstall(home, mkTmp('r12cwd'), ['--antigravity', '--global'], { GSD_ALLOW_SYMLINKED_DEST: '1' });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(fs.lstatSync(globalHooksJson(home)).isSymbolicLink());
    assert.deepEqual(Object.keys(readJson(target)).slice(0, 2), ['user-lint', 'off-hook']);
    assert.equal(Object.keys(readJson(target)).length, 2 + EXPECTED_KEYS.length);
  });
});

describe('#6648 antigravity adapter', () => {
  let hooksDir; let project;
  before(() => {
    const home = mkTmp('adapter-home');
    assert.equal(runInstall(home, mkTmp('adapter-cwd'), ['--antigravity', '--global']).exitCode, 0);
    hooksDir = path.join(agDir(home), 'hooks');
    project = mkTmp('adapter-project');
    fs.writeFileSync(path.join(project, '.env'), 'TOKEN=1\n');
    fs.writeFileSync(path.join(project, 'README.md'), 'hello\n');
  });

  function adapter(dir, event, script, { blocking = false, input, cwd } = {}) {
    const args = [path.join(dir, 'gsd-antigravity-adapter.js'), event, script];
    if (blocking) args.push('--blocking');
    const r = runNode(args, { input: input === undefined ? '' : input, cwd: cwd || project });
    let out;
    try { out = JSON.parse(r.stdout); } catch { out = undefined; }
    return { exitCode: r.exitCode, out, stdout: r.stdout, stderr: r.stderr };
  }

  const pre = (name, args) => JSON.stringify({ hookEventName: 'PreToolUse', cwd: project, conversationId: 'c1', toolCall: { id: 't1', name, args } });

  test('row 13: a secret read_file is denied as exit 0 + deny JSON by the real guard', () => {
    const r = adapter(hooksDir, 'PreToolUse', 'gsd-secret-read-guard.js', { blocking: true, input: pre('read_file', { Path: path.join(project, '.env') }) });
    assert.equal(r.exitCode, 0);
    assert.equal(r.out.decision, 'deny');
    assert.match(r.out.reason, /secret/i);
  });

  test('row 14: a normal read_file is allowed', () => {
    const r = adapter(hooksDir, 'PreToolUse', 'gsd-secret-read-guard.js', { blocking: true, input: pre('read_file', { Path: path.join(project, 'README.md') }) });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.out, {});
  });

  test('row 15: run_command CommandLine is mapped to the Bash command and denied', () => {
    const r = adapter(hooksDir, 'PreToolUse', 'gsd-secret-read-guard.js', { blocking: true, input: pre('run_command', { CommandLine: 'cat .env' }) });
    assert.equal(r.exitCode, 0);
    assert.equal(r.out.decision, 'deny');
  });

  test('row 16: PostToolUse answers {} with exit 0', () => {
    const input = JSON.stringify({ hookEventName: 'PostToolUse', cwd: project, toolCall: { name: 'read_file', args: { Path: path.join(project, 'README.md') } }, result: 'hello' });
    const r = adapter(hooksDir, 'PostToolUse', 'gsd-read-injection-scanner.js', { input });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.out, {});
  });

  describe('fixture scripts', () => {
    let dir;
    before(() => {
      dir = mkTmp('fixture');
      fs.copyFileSync(ADAPTER_SRC, path.join(dir, 'gsd-antigravity-adapter.js'));
      const script = (name, body) => fs.writeFileSync(path.join(dir, name), `${body}\n`);
      script('ctx.js', 'process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: "orient me" } }));');
      script('plain.js', 'process.stdout.write("plain text\\n");');
      script('silent.js', '');
      script('exit2.js', 'process.stderr.write("nope, blocked\\n"); process.exit(2);');
      script('ask.js', 'process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "sure?" } }));');
      script('block.js', 'process.stdout.write(JSON.stringify({ decision: "block", reason: "because" }));');
      script('crash.js', 'throw new Error("boom");');
      script('echo.js', 'let d=""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ decision: "block", reason: d })));');
    });
    const session = JSON.stringify({ hookEventName: 'SessionStart', cwd: os.tmpdir(), conversationId: 'c9' });

    test('row 17: SessionStart context becomes injectSteps; no output becomes {}', () => {
      const expected = (text) => ({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
      assert.deepEqual(adapter(dir, 'SessionStart', 'ctx.js', { input: session }).out, expected('orient me'));
      assert.deepEqual(adapter(dir, 'SessionStart', 'plain.js', { input: session }).out, expected('plain text'));
      assert.deepEqual(adapter(dir, 'SessionStart', 'silent.js', { input: session }).out, {});
    });

    const malformed = [
      ['empty stdin', ''],
      ['one non-JSON byte', 'x'],
      ['valid JSON without toolCall', JSON.stringify({ hookEventName: 'PreToolUse', cwd: '/' })],
    ];

    test('row 18: a blocking row fails closed (deny JSON, exit 0) on malformed stdin, a missing script and a crash', () => {
      for (const [label, input] of malformed) {
        const r = adapter(dir, 'PreToolUse', 'silent.js', { blocking: true, input });
        assert.equal(r.exitCode, 0, label);
        assert.equal(r.out && r.out.decision, 'deny', label);
      }
      const call = pre('read_file', { Path: '/x' });
      const missing = adapter(dir, 'PreToolUse', 'absent.js', { blocking: true, input: call });
      assert.equal(missing.exitCode, 0);
      assert.equal(missing.out.decision, 'deny');
      const crash = adapter(dir, 'PreToolUse', 'crash.js', { blocking: true, input: call });
      assert.equal(crash.exitCode, 0);
      assert.equal(crash.out.decision, 'deny');
    });

    test('row 19: a non-blocking row fails open with {} on the same failures', () => {
      for (const [label, input] of malformed) {
        const r = adapter(dir, 'PreToolUse', 'silent.js', { input });
        assert.equal(r.exitCode, 0, label);
        assert.deepEqual(r.out, {}, label);
      }
      const call = pre('read_file', { Path: '/x' });
      assert.deepEqual(adapter(dir, 'PreToolUse', 'absent.js', { input: call }).out, {});
      assert.deepEqual(adapter(dir, 'PreToolUse', 'crash.js', { input: call }).out, {});
    });

    test('row 20: exit 2 denies with the stderr reason; ask and block verdicts translate', () => {
      const call = pre('run_command', { CommandLine: 'ls' });
      const denied = adapter(dir, 'PreToolUse', 'exit2.js', { input: call });
      assert.equal(denied.exitCode, 0);
      assert.equal(denied.out.decision, 'deny');
      assert.match(denied.out.reason, /nope, blocked/);
      assert.equal(adapter(dir, 'PreToolUse', 'ask.js', { input: call }).out.decision, 'ask');
      const blocked = adapter(dir, 'PreToolUse', 'block.js', { input: call });
      assert.deepEqual(blocked.out, { decision: 'deny', reason: 'because' });
    });

    test('the script receives the Claude-shaped payload', () => {
      const r = adapter(dir, 'PreToolUse', 'echo.js', { input: pre('write_file', { Path: '/a/b', Content: 'hi', Extra: 1 }) });
      assert.equal(r.out.decision, 'deny');
      const seen = JSON.parse(r.out.reason);
      assert.equal(seen.hook_event_name, 'PreToolUse');
      assert.equal(seen.tool_name, 'Write');
      assert.deepEqual(seen.tool_input, { file_path: '/a/b', content: 'hi', Extra: 1 });
      assert.equal(seen.session_id, 'c1');
      assert.equal(seen.cwd, project);
    });
  });
});

describe('#6648 antigravity descriptor and matcher map', () => {
  test('row 22: the surface is accepted for antigravity and an unknown one is rejected', () => {
    const cap = readJson(path.join(ROOT, 'capabilities', 'antigravity', 'capability.json'));
    assert.equal(cap.runtime.hooksSurface, 'antigravity-hooks-json');
    assert.deepEqual(capabilityValidator.validateCapability(cap, 'antigravity'), []);
    assert.equal(resolveInstallPlan('antigravity').hooksSurface, 'antigravity-hooks-json');
    assert.ok(capabilityValidator.VALID_HOOKS_SURFACES.has('antigravity-hooks-json'));
    const bogus = { ...cap, runtime: { ...cap.runtime, hooksSurface: 'antigravity-hooks-yaml' } };
    assert.ok(capabilityValidator.validateCapability(bogus, 'antigravity').some((e) => /hooksSurface/.test(e)));
  });

  test('row 23 (property): any subset of Claude tool tokens maps to an anchored Antigravity-only matcher, null iff none maps', () => {
    const mappable = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'Bash', 'SHELL', 'Agent', 'Task']);
    fc.assert(fc.property(fc.shuffledSubarray(CLAUDE_TOKENS), (tokens) => {
      const matcher = hooksSurface.mapClaudeMatcherToAntigravity(tokens.join('|'));
      if (!tokens.some((t) => mappable.has(t))) return matcher === null;
      const m = /^\^\(\?:([a-z_|]+)\)\$$/.exec(matcher);
      return Boolean(m) && m[1].split('|').every((n) => AG_TOOLS.includes(n)) && new Set(m[1].split('|')).size === m[1].split('|').length;
    }));
  });

  test('row 24 (property): PascalCase Path/CommandLine/Content land in file_path/command/content, unknown keys pass through', () => {
    const { toClaudePayload } = require('../hooks/gsd-antigravity-adapter.js');
    const mapped = { Path: 'file_path', CommandLine: 'command', Content: 'content' };
    // The edit_file and invoke_subagent keys (row 25) are tool-scoped; keep the generated extras clear of them.
    const reserved = new Set([
      ...Object.keys(mapped), ...Object.values(mapped), '__proto__', 'constructor', 'prototype',
      'Target', 'Replacement', 'Subagents', 'Append','old_string', 'new_string', 'prompt', 'subagent_type',
    ]);
    const extraKey = fc.stringMatching(/^[a-zA-Z_]{1,8}$/).filter((k) => !reserved.has(k));
    fc.assert(fc.property(
      fc.record({ Path: fc.string(), CommandLine: fc.string(), Content: fc.string() }, { requiredKeys: [] }),
      fc.dictionary(extraKey, fc.oneof(fc.string(), fc.integer(), fc.boolean())),
      fc.constantFrom('read_file', 'write_file', 'edit_file', 'run_command', 'invoke_subagent', 'search_web'),
      (known, extra, name) => {
        const payload = toClaudePayload('PreToolUse', { cwd: '/p', conversationId: 'c', toolCall: { name, args: { ...extra, ...known } } });
        const input = payload.tool_input;
        for (const [from, to] of Object.entries(mapped)) {
          if (from in known ? (input[to] !== known[from] || from in input) : to in input) return false;
        }
        return Object.keys(extra).every((k) => input[k] === extra[k]);
      },
    ));
  });

  test('row 25: edit_file Target/Replacement become old_string/new_string and invoke_subagent Prompt/TypeName become prompt/subagent_type', () => {
    const { toClaudePayload } = require('../hooks/gsd-antigravity-adapter.js');
    const call = (name, args) => toClaudePayload('PreToolUse', { cwd: '/p', conversationId: 'c', toolCall: { name, args } });
    const edit = call('edit_file', { Path: '/a/b', Target: 'old', Replacement: 'new' });
    assert.equal(edit.tool_name, 'Edit');
    assert.deepEqual({ ...edit.tool_input }, { file_path: '/a/b', old_string: 'old', new_string: 'new' });
    const write = call('write_file', { Path: '/a/b', Content: 'body' });
    assert.deepEqual({ ...write.tool_input }, { file_path: '/a/b', content: 'body' });
    const sub = call('invoke_subagent', { Subagents: [{ Prompt: 'do it', Role: 'r', TypeName: 'gsd-executor', Workspace: '/w' }, { Prompt: 'second', TypeName: 'other' }] });
    assert.equal(sub.tool_name, 'Agent');
    assert.equal(sub.tool_input.prompt, 'do it');
    assert.equal(sub.tool_input.subagent_type, 'gsd-executor');
    assert.equal(sub.tool_input.Subagents.length, 2, 'the host args stay alongside the mapped keys');
  });

  test('row 25b: Target and Replacement of another tool are not renamed; a subagent call without a first object maps nothing', () => {
    const { toClaudePayload } = require('../hooks/gsd-antigravity-adapter.js');
    const call = (name, args) => toClaudePayload('PreToolUse', { cwd: '/p', toolCall: { name, args } }).tool_input;
    assert.deepEqual({ ...call('run_command', { CommandLine: 'ls', Target: 't' }) }, { command: 'ls', Target: 't' });
    assert.deepEqual({ ...call('invoke_subagent', { Subagents: [] }) }, { Subagents: [] });
    assert.deepEqual({ ...call('invoke_subagent', { Subagents: ['x'] }) }, { Subagents: ['x'] });
    assert.deepEqual({ ...call('invoke_subagent', { Subagents: [{ Prompt: 7, TypeName: null }] }) }, { Subagents: [{ Prompt: 7, TypeName: null }] });
  });

  test('row 25c: the shared script receives the mapped edit and subagent keys on stdin', () => {
    const dir = mkTmp('r25c');
    fs.copyFileSync(ADAPTER_SRC, path.join(dir, 'gsd-antigravity-adapter.js'));
    fs.writeFileSync(path.join(dir, 'echo.js'), 'let d=""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ decision: "block", reason: d })));\n');
    const run = (name, args) => {
      const input = JSON.stringify({ hookEventName: 'PreToolUse', cwd: dir, conversationId: 'c', toolCall: { name, args } });
      const r = runNode([path.join(dir, 'gsd-antigravity-adapter.js'), 'PreToolUse', 'echo.js'], { input, cwd: dir });
      return JSON.parse(JSON.parse(r.stdout).reason);
    };
    const edit = run('edit_file', { Path: '/a/b', Target: 'old', Replacement: 'new' });
    assert.equal(edit.tool_name, 'Edit');
    assert.equal(edit.tool_input.old_string, 'old');
    assert.equal(edit.tool_input.new_string, 'new');
    const sub = run('invoke_subagent', { Subagents: [{ Prompt: 'p', TypeName: 'gsd-executor' }] });
    assert.equal(sub.tool_name, 'Agent');
    assert.equal(sub.tool_input.subagent_type, 'gsd-executor');
    assert.equal(sub.tool_input.prompt, 'p');
  });
});

describe('#6648 antigravity settings.json migration (row 7)', () => {
  const settingsPathOf = (home) => path.join(agDir(home), 'settings.json');
  const gsdCmd = (home, script) => `node "${path.join(agDir(home), 'hooks', script)}"`;
  const userEntry = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pre' }] };
  const userSession = { hooks: [{ type: 'command', command: 'echo user-session' }] };

  // The block a pre-fix install wrote: gemini events, Claude matchers, the GSD hooks beside user hooks.
  function oldSettings(home, { withForeign = true } = {}) {
    const mixed = { matcher: 'Bash', hooks: [{ type: 'command', command: gsdCmd(home, 'gsd-validate-commit.sh') }, { type: 'command', command: 'echo shared-user' }] };
    const hooks = {
      BeforeTool: [
        { matcher: 'Read', hooks: [{ type: 'command', command: gsdCmd(home, 'gsd-read-guard.js') }] },
        ...(withForeign ? [userEntry, mixed] : []),
      ],
      AfterTool: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: gsdCmd(home, 'gsd-read-injection-scanner.js') }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: gsdCmd(home, 'gsd-check-update.js') }] }, ...(withForeign ? [userSession] : [])],
    };
    return { theme: 'dark', hooks, zeta: { nested: [1, 2, { deep: true }] } };
  }
  const seed = (p, obj) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`);
  };

  test('upgrade over an old install: GSD entries are gone, foreign hooks and every other key are kept, hooks.json is written', () => {
    const home = mkTmp('r7');
    seed(settingsPathOf(home), oldSettings(home));
    const r = runInstall(home, mkTmp('r7cwd'), ['--antigravity', '--global']);
    assert.equal(r.exitCode, 0, r.stderr);
    const after7 = readJson(settingsPathOf(home));
    assert.ok(!JSON.stringify(after7.hooks).includes('gsd-'), JSON.stringify(after7.hooks));
    assert.deepEqual(after7.hooks, {
      BeforeTool: [userEntry, { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo shared-user' }] }],
      SessionStart: [userSession],
    });
    assert.deepEqual(Object.keys(after7).slice(0, 3), ['theme', 'hooks', 'zeta']);
    assert.equal(after7.theme, 'dark');
    assert.deepEqual(after7.zeta, { nested: [1, 2, { deep: true }] });
    assert.deepEqual(Object.keys(readJson(globalHooksJson(home))).sort(), EXPECTED_KEYS);
  });

  test('the hooks key is dropped when only GSD entries were in it', () => {
    const home = mkTmp('r7b');
    seed(settingsPathOf(home), oldSettings(home, { withForeign: false }));
    assert.equal(runInstall(home, mkTmp('r7bcwd'), ['--antigravity', '--global']).exitCode, 0);
    const after7 = readJson(settingsPathOf(home));
    assert.ok(!('hooks' in after7), JSON.stringify(after7.hooks));
    assert.equal(after7.theme, 'dark');
    assert.deepEqual(Object.keys(after7).slice(0, 2), ['theme', 'zeta']);
  });

  test('a second install changes neither settings.json nor hooks.json', () => {
    const home = mkTmp('r7c');
    const cwd = mkTmp('r7ccwd');
    seed(settingsPathOf(home), oldSettings(home));
    assert.equal(runInstall(home, cwd, ['--antigravity', '--global']).exitCode, 0);
    const settingsFirst = fs.readFileSync(settingsPathOf(home));
    const hooksFirst = fs.readFileSync(globalHooksJson(home));
    assert.equal(runInstall(home, cwd, ['--antigravity', '--global']).exitCode, 0);
    assert.ok(settingsFirst.equals(fs.readFileSync(settingsPathOf(home))));
    assert.ok(hooksFirst.equals(fs.readFileSync(globalHooksJson(home))));
  });

  test('a local install migrates <project>/.agents/settings.json the same way', () => {
    const home = mkTmp('r7d');
    const project = mkTmp('r7dproject');
    const localDir = path.join(project, '.agents');
    const old = oldSettings(home);
    for (const event of Object.keys(old.hooks)) {
      for (const entry of old.hooks[event]) {
        for (const h of entry.hooks) h.command = h.command.replace(agDir(home), localDir);
      }
    }
    seed(path.join(localDir, 'settings.json'), old);
    assert.equal(runInstall(home, project, ['--antigravity', '--local']).exitCode, 0);
    const after7 = readJson(path.join(localDir, 'settings.json'));
    assert.ok(!JSON.stringify(after7.hooks).includes('gsd-'), JSON.stringify(after7.hooks));
    assert.deepEqual(after7.hooks.SessionStart, [userSession]);
    assert.deepEqual(Object.keys(readJson(path.join(localDir, 'hooks.json'))).sort(), EXPECTED_KEYS);
  });

  test('uninstall removes the retired GSD entries from settings.json and keeps the user ones', () => {
    const home = mkTmp('r7e');
    seed(settingsPathOf(home), oldSettings(home));
    const r = runInstall(home, mkTmp('r7ecwd'), ['--antigravity', '--global', '--uninstall']);
    assert.equal(r.exitCode, 0, r.stderr);
    const after7 = readJson(settingsPathOf(home));
    assert.ok(!JSON.stringify(after7.hooks).includes('gsd-'), JSON.stringify(after7.hooks));
    assert.deepEqual(after7.hooks.SessionStart, [userSession]);
    assert.equal(after7.theme, 'dark');
  });

  test('a symlinked settings.json carrying the old block is refused on install and uninstall without GSD_ALLOW_SYMLINKED_DEST', () => {
    const home = mkTmp('r7f');
    const cwd = mkTmp('r7fcwd');
    const targetDir = mkTmp('r7ftarget');
    const target = path.join(targetDir, 'real-settings.json');
    seed(target, oldSettings(home));
    const before = fs.readFileSync(target, 'utf8');
    fs.mkdirSync(agDir(home), { recursive: true });
    fs.symlinkSync(target, settingsPathOf(home));

    const install = runInstall(home, cwd, ['--antigravity', '--global']);
    assert.notEqual(install.exitCode, 0);
    assert.match(install.stderr + install.stdout, /GSD_ALLOW_SYMLINKED_DEST/);
    assert.ok(fs.lstatSync(settingsPathOf(home)).isSymbolicLink());
    assert.equal(fs.readFileSync(target, 'utf8'), before);
    assert.ok(!fs.existsSync(path.join(agDir(home), 'hooks')), 'nothing was written before the refusal');
    assert.ok(!fs.existsSync(globalHooksJson(home)));

    const un = runInstall(home, cwd, ['--antigravity', '--global', '--uninstall']);
    assert.notEqual(un.exitCode, 0);
    assert.match(un.stderr + un.stdout, /GSD_ALLOW_SYMLINKED_DEST/);
    assert.ok(fs.lstatSync(settingsPathOf(home)).isSymbolicLink());
    assert.equal(fs.readFileSync(target, 'utf8'), before);
  });

  test('with the opt-in the symlink is kept and its target is migrated', () => {
    const home = mkTmp('r7g');
    const targetDir = mkTmp('r7gtarget');
    const target = path.join(targetDir, 'real-settings.json');
    seed(target, oldSettings(home));
    fs.mkdirSync(agDir(home), { recursive: true });
    fs.symlinkSync(target, settingsPathOf(home));
    const r = runInstall(home, mkTmp('r7gcwd'), ['--antigravity', '--global'], { GSD_ALLOW_SYMLINKED_DEST: '1' });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(fs.lstatSync(settingsPathOf(home)).isSymbolicLink(), 'the link survived');
    const migrated = readJson(target);
    assert.ok(!JSON.stringify(migrated.hooks).includes('gsd-'), JSON.stringify(migrated.hooks));
    assert.deepEqual(migrated.hooks.SessionStart, [userSession]);
  });

  test('a symlinked settings.json with nothing to migrate is refused too, before any file is written', () => {
    const home = mkTmp('r7h');
    const targetDir = mkTmp('r7htarget');
    const target = path.join(targetDir, 'real-settings.json');
    seed(target, { theme: 'dark' });
    const before = fs.readFileSync(target, 'utf8');
    fs.mkdirSync(agDir(home), { recursive: true });
    fs.symlinkSync(target, settingsPathOf(home));
    const r = runInstall(home, mkTmp('r7hcwd'), ['--antigravity', '--global']);
    assert.equal(r.exitCode, 1, r.stderr);
    assert.match(r.stderr, /GSD_ALLOW_SYMLINKED_DEST/);
    assert.ok(!/^\s+at /m.test(r.stderr), r.stderr);
    assert.ok(fs.lstatSync(settingsPathOf(home)).isSymbolicLink());
    assert.equal(fs.readFileSync(target, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(agDir(home)), ['settings.json']);
    assert.ok(!fs.existsSync(globalHooksJson(home)));
  });

  test('with the opt-in a symlinked settings.json with nothing to migrate installs and keeps the link', () => {
    const home = mkTmp('r7i');
    const targetDir = mkTmp('r7itarget');
    const target = path.join(targetDir, 'real-settings.json');
    seed(target, { theme: 'dark' });
    fs.mkdirSync(agDir(home), { recursive: true });
    fs.symlinkSync(target, settingsPathOf(home));
    const r = runInstall(home, mkTmp('r7icwd'), ['--antigravity', '--global'], { GSD_ALLOW_SYMLINKED_DEST: '1' });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(fs.lstatSync(settingsPathOf(home)).isSymbolicLink(), 'the link survived');
    assert.equal(readJson(target).theme, 'dark');
    assert.ok(fs.existsSync(globalHooksJson(home)));
  });
});

describe('#6648 hook registration parity for the other runtimes (row 21)', () => {
  const scenarios = require('./fixtures/hook-registration/run-scenarios.cjs');
  const golden = require('./fixtures/hook-registration/golden.json');
  const PINNED = ['augment', 'claude', 'codebuddy', 'hermes', 'qwen'];

  test('settings.json registration of every settings-json runtime equals the golden; antigravity is not one of them', () => {
    const runtimes = scenarios.settingsJsonRuntimes();
    assert.deepEqual(runtimes.map((r) => r.id).sort(), PINNED);
    assert.deepEqual(Object.keys(golden).sort(), PINNED);
    assert.ok(!('antigravity' in golden));
    for (const rt of runtimes) {
      const specs = scenarios.scenarioSpecs(rt);
      for (const name of ['local/all-present', 'global/all-present', 'local/all-present-twice', 'local/seed-legacy-shapes', 'global/portable-all-present', 'local/win32-all-present']) {
        assert.deepEqual(scenarios.runOne(rt, specs[name]), golden[rt.id][name], `${rt.id} ${name}`);
      }
    }
  });

  test('the settings-json engine registers nothing for antigravity, whatever its hookEvents dialect', () => {
    const rt = { id: 'antigravity', hookEvents: 'gemini', extendedHookEvents: [] };
    const spec = { isGlobal: true, present: scenarios.ALL_HOOKS, hooksSurface: 'antigravity-hooks-json', seed: { keep: 1 } };
    const out = scenarios.runOne(rt, spec);
    assert.deepEqual(out.settings, { keep: 1 });
    assert.equal(out.stdout, '');
  });
});

describe('#6648 antigravity adapter verdicts and Windows registration', () => {
  let dir;
  before(() => {
    dir = mkTmp('verdicts');
    fs.copyFileSync(ADAPTER_SRC, path.join(dir, 'gsd-antigravity-adapter.js'));
    const script = (name, body) => fs.writeFileSync(path.join(dir, name), `${body}\n`);
    const read = 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>';
    script('unread0.js', 'process.exit(0);');
    script('unread2.js', 'process.exit(2);');
    script('echo.js', `${read}process.stdout.write(JSON.stringify({decision:"block",reason:d})));`);
    script('stdin-kind.js', 'const fs=require("fs");const file=fs.fstatSync(0).isFile();const content=JSON.parse(fs.readFileSync(0).toString("utf8")).tool_input.content.length;'
      + 'process.stdout.write(JSON.stringify({decision:"block",reason:JSON.stringify({file,content})}));');
    script('notes.js', 'process.stdout.write(JSON.stringify({systemMessage:"sys",hookSpecificOutput:{additionalContext:"ctx"}}));');
    script('json2err.js', 'process.stderr.write(JSON.stringify({decision:"block",reason:"why"}));process.exit(2);');
    script('json2out.js', 'process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecisionReason:"because"}}));process.exit(2);');
    script('sub.js', `${read}{if(JSON.parse(d).tool_input.subagent_type==="bad")process.stdout.write(JSON.stringify({decision:"block",reason:"bad one"}));});`);
    script('deny.sh', 'exit 2');
    script('count.sh', 'printf \'{"decision":"block","reason":"%s"}\' "$(cat | wc -c | tr -d " ")"');
  });

  function verdict(script, name, args, extra = []) {
    const input = JSON.stringify({ hookEventName: 'PreToolUse', cwd: dir, toolCall: { name, args } });
    const r = runNode([path.join(dir, 'gsd-antigravity-adapter.js'), 'PreToolUse', script, '--blocking', ...extra], { input, cwd: dir });
    assert.equal(r.exitCode, 0, r.stderr);
    return JSON.parse(r.stdout);
  }

  // Large payloads go in through the async runner: spawnSync can lose the end of a large stdin pipe on macOS.
  const writeCall = (size) => ({ hookEventName: 'PreToolUse', cwd: dir, toolCall: { name: 'write_file', args: { Path: '/a', Content: 'x'.repeat(size) } } });
  const payloadBytes = (size) => Buffer.byteLength(JSON.stringify(require('../hooks/gsd-antigravity-adapter.js').toClaudePayload('PreToolUse', writeCall(size))));
  async function verdictOfLarge(script, size, env, extra = ['--blocking']) {
    const input = JSON.stringify(writeCall(size));
    const r = await runSeamAsync(process.execPath, [path.join(dir, 'gsd-antigravity-adapter.js'), 'PreToolUse', script, ...extra], { input, cwd: dir, env });
    assert.equal(r.exitCode, 0, r.stderr);
    return JSON.parse(r.stdout);
  }

  test('a script that never reads stdin is judged by its exit status, at 60,000 and 200,000 characters', async () => {
    for (const size of [60000, 200000]) {
      assert.deepEqual(await verdictOfLarge('unread0.js', size), {}, `exit 0 at ${size}`);
      assert.equal((await verdictOfLarge('unread2.js', size)).decision, 'deny', `exit 2 at ${size}`);
    }
  });

  test('a script reads its payload from a file that is gone afterwards, not from a pipe that can lose its end', async () => {
    const tmp = mkTmp('payload');
    const env = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
    assert.deepEqual(JSON.parse((await verdictOfLarge('stdin-kind.js', 200000, env)).reason), { file: true, content: 200000 });
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  test('a shell hook reads a large payload to its end', async () => {
    const got = await verdictOfLarge('count.sh', 200000, process.env, ['--blocking', `--bash=${hooksSurface.resolveBashExecutable() || 'bash'}`]);
    assert.equal(got.reason, String(payloadBytes(200000)));
  });

  test('without a usable temp directory a payload up to 60,000 bytes is piped and a larger one is denied', async () => {
    const gone = path.join(dir, 'no-such-temp');
    const env = { ...process.env, TMPDIR: gone, TEMP: gone, TMP: gone };
    const atLimit = 60000 - payloadBytes(0);
    for (const content of [atLimit - 1, atLimit]) {
      assert.deepEqual(JSON.parse((await verdictOfLarge('stdin-kind.js', content, env)).reason), { file: false, content });
    }
    const over = await verdictOfLarge('unread0.js', atLimit + 1, env);
    assert.equal(over.decision, 'deny');
    assert.ok(over.reason.includes(gone), over.reason);
    assert.deepEqual(await verdictOfLarge('unread2.js', atLimit + 1, env, []), {}, 'a row that may not block lets the call through');
  });

  test('an unread pipe (EPIPE on POSIX, EOF on Windows) is judged by the exit status', () => {
    const { toHostOutput } = require('../hooks/gsd-antigravity-adapter.js');
    for (const code of ['EPIPE', 'EOF']) {
      const judged = (status) => toHostOutput('PreToolUse', true, {
        status, signal: null, stdout: '', stderr: '', error: Object.assign(new Error(`write ${code}`), { code }),
      });
      assert.deepEqual(judged(0), {}, `${code} exit 0`);
      assert.equal(judged(1).decision, 'deny', `${code} exit 1`);
      assert.equal(judged(2).decision, 'deny', `${code} exit 2`);
      assert.equal(judged(null).decision, 'deny', `${code} no exit status`);
    }
  });

  test('write_file with Append and Overwrite both true stays a Write', () => {
    const args = { Path: '/a', Content: 'c', Append: true, Overwrite: true };
    const seen = JSON.parse(verdict('echo.js', 'write_file', args).reason);
    assert.equal(seen.tool_name, 'Write');
    assert.equal(seen.tool_input.content, 'c');
  });

  test('write_file with Append true is an Edit; with Append false it stays a Write', () => {
    const seen = (Append) => JSON.parse(verdict('echo.js', 'write_file', { Path: '/a', Content: 'c', Append }).reason);
    assert.equal(seen(true).tool_name, 'Edit');
    assert.deepEqual(seen(true).tool_input, { file_path: '/a', old_string: '', new_string: 'c', Append: true });
    assert.equal(seen(false).tool_name, 'Write');
    assert.equal(seen(false).tool_input.content, 'c');
  });

  test('a bash that does not exist denies on a blocking row and names it; a non-blocking row answers {}', () => {
    const bash = `--bash=${path.join(dir, 'no-such-bash')}`;
    const denied = verdict('deny.sh', 'run_command', { CommandLine: 'ls' }, [bash]);
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /no-such-bash/);
    const input = JSON.stringify({ hookEventName: 'PreToolUse', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } });
    const open = runNode([path.join(dir, 'gsd-antigravity-adapter.js'), 'PreToolUse', 'deny.sh', bash], { input, cwd: dir });
    assert.equal(open.exitCode, 0, open.stderr);
    assert.deepEqual(JSON.parse(open.stdout), {});
  });

  test('advisory text reaches PreToolUse through reason without blocking', () => {
    assert.deepEqual(verdict('notes.js', 'read_file', { Path: '/a' }), { decision: 'allow', reason: 'ctx\nsys' });
  });

  test('every subagent of one invoke_subagent call is judged', () => {
    const call = (...types) => verdict('sub.js', 'invoke_subagent', { Subagents: types.map((TypeName) => ({ TypeName })) });
    assert.deepEqual(call('ok', 'ok'), {});
    assert.deepEqual(call('ok', 'bad'), { decision: 'deny', reason: 'bad one' });
  });

  test('100 subagents are all judged; 101 are denied before any script runs', () => {
    const call = (count) => verdict('sub.js', 'invoke_subagent', {
      Subagents: Array.from({ length: count }, (_, i) => ({ TypeName: i === count - 1 ? 'bad' : 'ok' })),
    });
    assert.deepEqual(call(100), { decision: 'deny', reason: 'bad one' });
    const over = call(101);
    assert.equal(over.decision, 'deny');
    assert.match(over.reason, /101 subagents .* limit of 100/);
  });

  test('an exit 2 JSON verdict gives its reason field, from stderr or stdout', () => {
    assert.deepEqual(verdict('json2err.js', 'read_file', {}), { decision: 'deny', reason: 'why' });
    assert.deepEqual(verdict('json2out.js', 'read_file', {}), { decision: 'deny', reason: 'because' });
  });

  describe('win32 registration', () => {
    let target; let bash;
    before(() => {
      const home = mkTmp('win');
      assert.equal(runInstall(home, mkTmp('wincwd'), ['--antigravity', '--global']).exitCode, 0);
      target = agDir(home);
      bash = path.join(mkTmp('winbash'), 'bash.exe');
      fs.writeFileSync(bash, '');
    });
    const write = (jsonDir, opts) => hooksSurface.writeAntigravityHooksJson(jsonDir, target, ROOT, { platform: 'win32', ...opts });
    const commandOf = (hooks, key) => {
      const hook = hooks[key];
      return (hook.SessionStart ? hook.SessionStart[0] : toolGroups(hook)[0].hooks[0]).command;
    };

    test('commands start with bare node, name the absolute adapter, pass the resolved bash, and are recognized again', () => {
      for (const portableHooks of [false, true]) {
        const jsonDir = mkTmp('winjson');
        const opts = { portableHooks, env: { GSD_BASH_PATH: bash } };
        const result = write(jsonDir, opts);
        const hooks = readJson(result.hooksJsonPath);
        const adapterPath = `${target.replace(/\\/g, '/')}/hooks/gsd-antigravity-adapter.js`;
        assert.equal(commandOf(hooks, 'gsd-secret-read-guard'), `node "${adapterPath}" PreToolUse gsd-secret-read-guard.js --blocking`);
        assert.equal(commandOf(hooks, 'gsd-validate-commit'), `node "${adapterPath}" PreToolUse gsd-validate-commit.sh --blocking "--bash=${bash.replace(/\\/g, '/')}"`);
        assert.deepEqual(result.configuredEntrypoints.map((e) => e.interpreterCandidates), [['node']]);
        assert.deepEqual(hooksSurface.validateConfiguredEntrypoints(result.configuredEntrypoints, { resolveExecutableBinary: (c) => c }), { ok: true });
        assert.equal(write(jsonDir, opts).changed, false, 'reinstall');
        assert.equal(hooksSurface.removeAntigravityHooksJson(jsonDir, target).changed, true);
        assert.ok(!fs.existsSync(result.hooksJsonPath), 'uninstall removed every GSD hook');
      }
    });

    test('without Git Bash the .sh rows are skipped and reported', () => {
      const result = write(mkTmp('winnobash'), { env: {} });
      assert.deepEqual(result.registered.filter((key) => ['gsd-validate-commit', 'gsd-phase-boundary', 'gsd-session-state', 'gsd-graphify-update'].includes(key)), []);
      assert.ok(result.skipped.some((s) => s.file === 'gsd-validate-commit.sh' && /Bash/.test(s.reason)));
      assert.ok(result.registered.includes('gsd-secret-read-guard'));
    });
  });
});

describe('#6648 antigravity refusals and reinstall', () => {
  const refuses = (label, seed) => {
    const home = mkTmp('refuse');
    const hooksJson = globalHooksJson(home);
    fs.mkdirSync(path.dirname(hooksJson), { recursive: true });
    seed(hooksJson, home);
    try {
      const r = runInstall(home, mkTmp('refusecwd'), ['--antigravity', '--global']);
      assert.equal(r.exitCode, 1, `${label}: ${r.stderr}`);
      assert.ok(r.stderr.includes(hooksJson), `${label}: ${r.stderr}`);
      assert.equal(r.stderr.trim().split('\n').length, 1, `${label}: ${r.stderr}`);
      assert.ok(!r.stderr.includes('SECRETVALUE'), label);
      assert.ok(!fs.existsSync(path.join(agDir(home), 'hooks')), `${label}: nothing was written`);
    } finally {
      fs.chmodSync(path.dirname(hooksJson), 0o755);
    }
  };

  test('a symlinked, dangling, malformed or non-object hooks.json is one message naming the file', () => {
    refuses('symlinked', (p, home) => { fs.writeFileSync(path.join(home, 't.json'), '{}\n'); fs.symlinkSync(path.join(home, 't.json'), p); });
    refuses('dangling', (p, home) => fs.symlinkSync(path.join(home, 'none.json'), p));
    refuses('malformed', (p) => fs.writeFileSync(p, 'SECRETVALUE{'));
    refuses('non-object', (p) => fs.writeFileSync(p, '[1]'));
  });

  test('an unwritable hooks.json directory is refused the same way', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
    refuses('unwritable', (p) => fs.chmodSync(path.dirname(p), 0o555));
  });

  test('a clean refusal still shows the rollbacks that failed', () => {
    const { refusalMessage } = require('../bin/install.js');
    const error = Object.assign(new Error('refused'), { installerMigrationRollbackFailures: [{ runtime: 'claude', error: 'EACCES' }] });
    assert.deepEqual(refusalMessage(error).split('\n'), ['refused', '  Rollback failed for claude: EACCES']);
    assert.equal(refusalMessage(new Error('refused')), 'refused');
  });

  test('a refused Antigravity settings.json stops a multi-runtime install before any runtime writes', () => {
    const home = mkTmp('multi');
    const settings = path.join(agDir(home), 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(path.join(home, 't.json'), '{}\n');
    fs.symlinkSync(path.join(home, 't.json'), settings);
    const before = fs.readdirSync(home, { recursive: true }).sort();
    const r = runInstall(home, mkTmp('multicwd'), ['--claude', '--antigravity', '--qwen', '--global']);
    assert.equal(r.exitCode, 1, r.stderr);
    assert.deepEqual(fs.readdirSync(home, { recursive: true }).sort(), before);
  });

  test('a reinstall keeps enabled on a GSD hook and an own __proto__ key', () => {
    const home = mkTmp('keep');
    const cwd = mkTmp('keepcwd');
    assert.equal(runInstall(home, cwd, ['--antigravity', '--global']).exitCode, 0);
    const seeded = readJson(globalHooksJson(home));
    seeded['gsd-prompt-guard'].enabled = false;
    fs.writeFileSync(globalHooksJson(home), `{"__proto__":{"SessionStart":[]},${JSON.stringify(seeded).slice(1)}`);
    assert.equal(runInstall(home, cwd, ['--antigravity', '--global']).exitCode, 0);
    const kept = readJson(globalHooksJson(home));
    assert.equal(kept['gsd-prompt-guard'].enabled, false);
    assert.ok(Object.keys(kept).includes('__proto__'));
  });
});

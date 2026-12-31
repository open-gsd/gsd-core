/**
 * GSD Tools Tests - Hook Field Validation
 *
 * Tests for validateHookFields() which prevents silent settings.json
 * rejection by removing hook entries that fail Claude Code's Zod schema.
 */

'use strict';

process.env.GSD_TEST_MODE = '1';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup } = require('./helpers.cjs');
const { copyRuntimeFixture, runMinimalInstall } = require('./helpers/install-shared.cjs');
const { isDeepStrictEqual } = require('node:util');
const fc = require('./helpers/fast-check-setup.cjs');
const {
  gsdHookCallFile, buildNodeRunnerChainToken, buildPowerShellHookCommand,
} = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
const {
  validateHookFields, mergeSharedGsdHooks, pruneManagedSettingsHooks, cleanupOrphanedHooks,
} = require('../bin/install.js');

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Deep-clone to avoid cross-test mutation. */
function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/** Build a valid command hook entry. */
function commandEntry(command, matcher = 'gsd-test') {
  return {
    matcher,
    hooks: [{ type: 'command', command }],
  };
}

/** Build a valid agent hook entry. */
function agentEntry(prompt, matcher = 'gsd-test') {
  return {
    matcher,
    hooks: [{ type: 'agent', prompt }],
  };
}

// ─── No-op / passthrough cases ──────────────────────────────────────────────

describe('validateHookFields — passthrough', () => {
  test('returns settings unchanged when no hooks key exists', () => {
    const settings = { theme: 'dark' };
    const result = validateHookFields(clone(settings));
    assert.deepStrictEqual(result, settings);
  });

  test('returns settings unchanged when hooks is null', () => {
    const settings = { hooks: null };
    const result = validateHookFields(clone(settings));
    assert.deepStrictEqual(result, settings);
  });

  test('returns settings unchanged when hooks is a non-object primitive', () => {
    const settings = { hooks: 42 };
    const result = validateHookFields(clone(settings));
    assert.deepStrictEqual(result, settings);
  });

  test('preserves valid command hooks', () => {
    const settings = {
      hooks: {
        PostToolUse: [commandEntry('echo hello')],
      },
    };
    const input = clone(settings);
    const result = validateHookFields(input);
    assert.deepStrictEqual(result.hooks.PostToolUse, [commandEntry('echo hello')]);
  });

  test('preserves valid agent hooks', () => {
    const settings = {
      hooks: {
        SessionStart: [agentEntry('do something')],
      },
    };
    const input = clone(settings);
    const result = validateHookFields(input);
    assert.deepStrictEqual(result.hooks.SessionStart, [agentEntry('do something')]);
  });

  test('preserves mixed valid hooks across event types', () => {
    const settings = {
      hooks: {
        PostToolUse: [commandEntry('echo a')],
        Stop: [agentEntry('summarize')],
      },
    };
    const input = clone(settings);
    const result = validateHookFields(input);
    assert.strictEqual(Object.keys(result.hooks).length, 2);
    assert.strictEqual(result.hooks.PostToolUse.length, 1);
    assert.strictEqual(result.hooks.Stop.length, 1);
  });

  test('skips non-array event type values', () => {
    const settings = {
      hooks: {
        PostToolUse: 'not-an-array',
        Stop: [commandEntry('echo ok')],
      },
    };
    const input = clone(settings);
    const result = validateHookFields(input);
    // Non-array value left untouched
    assert.strictEqual(result.hooks.PostToolUse, 'not-an-array');
    assert.strictEqual(result.hooks.Stop.length, 1);
  });
});

// ─── Removal of invalid hooks ───────────────────────────────────────────────

describe('validateHookFields — removes invalid hooks', () => {
  test('removes agent hook missing prompt field', () => {
    const settings = {
      hooks: {
        Stop: [{
          matcher: 'test',
          hooks: [{ type: 'agent' }],  // missing prompt
        }],
      },
    };
    const result = validateHookFields(clone(settings));
    // Entry had only one hook and it was invalid, so entry is dropped
    // Event array is now empty, so the key is removed
    assert.strictEqual(result.hooks.Stop, undefined);
  });

  test('removes command hook missing command field', () => {
    const settings = {
      hooks: {
        PostToolUse: [{
          matcher: 'test',
          hooks: [{ type: 'command' }],  // missing command
        }],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.PostToolUse, undefined);
  });

  test('keeps valid hooks and removes invalid ones within same entry', () => {
    const settings = {
      hooks: {
        Stop: [{
          matcher: 'test',
          hooks: [
            { type: 'command', command: 'echo valid' },
            { type: 'agent' },  // invalid — no prompt
            { type: 'command' },  // invalid — no command
          ],
        }],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.Stop.length, 1);
    assert.strictEqual(result.hooks.Stop[0].hooks.length, 1);
    assert.strictEqual(result.hooks.Stop[0].hooks[0].command, 'echo valid');
  });

  test('removes entry when all its hooks are invalid', () => {
    const settings = {
      hooks: {
        SessionStart: [
          {
            matcher: 'bad',
            hooks: [
              { type: 'agent' },   // no prompt
              { type: 'command' },  // no command
            ],
          },
          commandEntry('echo keeper'),
        ],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.SessionStart.length, 1);
    assert.strictEqual(result.hooks.SessionStart[0].hooks[0].command, 'echo keeper');
  });
});

// ─── Entries without hooks sub-array (issue #2 from review) ─────────────────

describe('validateHookFields — entries without hooks sub-array', () => {
  test('removes entry with missing hooks property', () => {
    const settings = {
      hooks: {
        Stop: [{ matcher: 'orphan' }],  // no hooks sub-array
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.Stop, undefined);
  });

  test('removes entry with null hooks property', () => {
    const settings = {
      hooks: {
        Stop: [{ matcher: 'orphan', hooks: null }],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.Stop, undefined);
  });

  test('removes entry with non-array hooks property', () => {
    const settings = {
      hooks: {
        Stop: [{ matcher: 'orphan', hooks: 'not-an-array' }],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.Stop, undefined);
  });

  test('removes structurally invalid entry but keeps valid sibling', () => {
    const settings = {
      hooks: {
        PostToolUse: [
          { matcher: 'bad' },  // no hooks sub-array
          commandEntry('echo good'),
        ],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.PostToolUse.length, 1);
    assert.strictEqual(result.hooks.PostToolUse[0].hooks[0].command, 'echo good');
  });
});

// ─── Empty event array cleanup ──────────────────────────────────────────────

describe('validateHookFields — empty event array cleanup', () => {
  test('removes event type key when all entries are invalid', () => {
    const settings = {
      hooks: {
        Stop: [{ matcher: 'a', hooks: [{ type: 'agent' }] }],
        PostToolUse: [commandEntry('echo keep')],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.Stop, undefined);
    assert.strictEqual(result.hooks.PostToolUse.length, 1);
  });

  test('removes event type key when array was already empty', () => {
    const settings = {
      hooks: {
        Stop: [],
        PostToolUse: [commandEntry('echo keep')],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.Stop, undefined);
    assert.ok(result.hooks.PostToolUse);
  });

  test('removes all event types when all are invalid', () => {
    const settings = {
      hooks: {
        Stop: [{ matcher: 'a', hooks: [{ type: 'agent' }] }],
        SessionStart: [{ matcher: 'b', hooks: [{ type: 'command' }] }],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.deepStrictEqual(result.hooks, {});
  });
});

// ─── No mutation of original entries (issue #3 from review) ─────────────────

describe('validateHookFields — no input mutation', () => {
  test('does not mutate the original entry objects', () => {
    const original = {
      matcher: 'test',
      hooks: [
        { type: 'command', command: 'echo valid' },
        { type: 'agent' },  // invalid
      ],
    };
    const settings = {
      hooks: {
        Stop: [original],
      },
    };
    // Capture original hooks array length before validation
    const origHooksLength = original.hooks.length;
    validateHookFields(settings);
    // Original entry's hooks array must not be modified
    assert.strictEqual(original.hooks.length, origHooksLength);
  });

  test('result entry is a copy, not the same object reference', () => {
    const entry = commandEntry('echo test');
    const settings = {
      hooks: {
        Stop: [entry],
      },
    };
    const result = validateHookFields(settings);
    assert.notStrictEqual(result.hooks.Stop[0], entry);
    assert.deepStrictEqual(result.hooks.Stop[0], entry);
  });
});

// ─── Unknown hook types pass through (issue #4 — scope) ─────────────────────

describe('validateHookFields — unknown hook types', () => {
  test('preserves hooks with unrecognized type (future-proof)', () => {
    const settings = {
      hooks: {
        Stop: [{
          matcher: 'test',
          hooks: [{ type: 'webhook', url: 'https://example.com' }],
        }],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.Stop.length, 1);
    assert.strictEqual(result.hooks.Stop[0].hooks[0].type, 'webhook');
  });

  test('preserves hooks with no type field', () => {
    const settings = {
      hooks: {
        Stop: [{
          matcher: 'test',
          hooks: [{ command: 'echo untyped' }],
        }],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.Stop.length, 1);
  });
});

// ─── Iteration safety (issue #5 — no delete during Object.keys iteration) ──

describe('validateHookFields — iteration safety', () => {
  test('handles multiple event types with mixed validity without corruption', () => {
    const settings = {
      hooks: {
        A: [{ matcher: 'a', hooks: [{ type: 'agent' }] }],          // invalid
        B: [commandEntry('echo b')],                                   // valid
        C: [{ matcher: 'c', hooks: [{ type: 'command' }] }],          // invalid
        D: [agentEntry('do d')],                                       // valid
        E: [{ matcher: 'e', hooks: [{ type: 'agent' }] }],            // invalid
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.hooks.A, undefined);
    assert.strictEqual(result.hooks.B.length, 1);
    assert.strictEqual(result.hooks.C, undefined);
    assert.strictEqual(result.hooks.D.length, 1);
    assert.strictEqual(result.hooks.E, undefined);
  });
});

// ─── Preserves non-hook settings ────────────────────────────────────────────

describe('validateHookFields — does not touch non-hook settings', () => {
  test('preserves all other settings keys', () => {
    const settings = {
      theme: 'dark',
      plugins: ['a', 'b'],
      statusLine: { command: 'echo hi' },
      hooks: {
        Stop: [commandEntry('echo keep')],
      },
    };
    const result = validateHookFields(clone(settings));
    assert.strictEqual(result.theme, 'dark');
    assert.deepStrictEqual(result.plugins, ['a', 'b']);
    assert.deepStrictEqual(result.statusLine, { command: 'echo hi' });
  });
});

// ─── Null and non-object entries (#7329) ────────────────────────────────────

describe('validateHookFields — null and non-object entries (#7329)', () => {
  const NOT_OBJECTS = [null, 'echo bare', 7, true];

  for (const bad of NOT_OBJECTS) {
    test(`removes a ${JSON.stringify(bad)} group and keeps the group beside it`, () => {
      const result = validateHookFields({ hooks: { Stop: [bad, commandEntry('echo keep')] } });
      assert.deepStrictEqual(result.hooks.Stop, [commandEntry('echo keep')]);
    });

    test(`removes a ${JSON.stringify(bad)} hook and keeps the hook beside it`, () => {
      const entry = { matcher: 'm', hooks: [bad, { type: 'command', command: 'echo keep' }] };
      const result = validateHookFields({ hooks: { Stop: [entry] } });
      assert.deepStrictEqual(result.hooks.Stop, [commandEntry('echo keep', 'm')]);
    });
  }

  test('a real install over a settings.local.json with null entries ends normally', (t) => {
    const fixture = copyRuntimeFixture({ runtime: 'claude', scope: 'local' });
    t.after(() => cleanup(fixture.root));
    const localPath = path.join(fixture.root, '.claude', 'settings.local.json');
    const user = { type: 'command', command: 'team-audit' };
    fs.writeFileSync(localPath, JSON.stringify({
      hooks: {
        SessionStart: [null, { note: 'team', hooks: [null, user] }],
        UserPromptSubmit: [{ hooks: [null] }],
      },
    }));

    // Asserts exit 0.
    runMinimalInstall({ runtime: 'claude', scope: 'local', root: fixture.root, extraArgs: ['--no-sdk'] });

    const { hooks } = JSON.parse(fs.readFileSync(localPath, 'utf8'));
    const groups = Object.values(hooks).flat();
    assert.ok(groups.every((g) => g && g.hooks.every(Boolean)), 'no null group or hook may remain');
    assert.deepStrictEqual(groups.filter((g) => g.note === 'team'), [{ note: 'team', hooks: [user] }]);
    assert.strictEqual(hooks.UserPromptSubmit, undefined);
  });
});

// ─── The #338 move loses no hook (#7329) ────────────────────────────────────

describe('#338 move: every hook that leaves settings.json is in settings.local.json (#7329)', () => {
  const RETIRED = 'bash "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-notify.sh';
  const FILES = ['gsd-write-guard.js', 'gsd-read-guard.js'];
  const EVENTS = ['PreToolUse', 'PostToolUse'];
  /** The tools each generated matcher runs on; null is all of them. */
  const TOOLS = new Map([[undefined, null], ['*', null], ['Write', ['Write']], ['Write|Edit', ['Write', 'Edit']]]);

  const text = fc.oneof(
    fc.record({
      file: fc.constantFrom(...FILES),
      root: fc.constantFrom('"$CLAUDE_PROJECT_DIR"', '/srv/other'),
    }).map(({ file, root }) => `node ${root}/.claude/hooks/${file}`),
    fc.constantFrom(...FILES).map((file) => `sha256sum .claude/hooks/${file} >> audit.log`),
    fc.constantFrom('team-audit', RETIRED),
  );
  const hook = fc.record({
    command: text,
    args: fc.constantFrom(undefined, ['--strict']),
    if: fc.constantFrom(undefined, 'Write(*.ts)'),
    timeout: fc.constantFrom(undefined, 5, 60),
  });
  const group = fc.record({
    matcher: fc.constantFrom(...TOOLS.keys()),
    hooks: fc.array(hook, { minLength: 1, maxLength: 3 }),
  });
  const file = fc.record(Object.fromEntries(EVENTS.map((event) => [event, fc.array(group, { maxLength: 3 })])));

  /** The settings object a file holds: absent fields are absent, not undefined. */
  const toSettings = (model) => JSON.parse(JSON.stringify({
    hooks: Object.fromEntries(EVENTS.map((event) => [event, model[event].map((g) => ({
      matcher: g.matcher,
      hooks: g.hooks.map((h) => ({ type: 'command', ...h })),
    }))])),
  }));
  const registered = (settings, event) => ((settings.hooks || {})[event] || [])
    .flatMap((g) => g.hooks.map((h) => ({ hook: h, matcher: g.matcher })));
  const identity = ({ timeout: _timeout, ...rest }) => rest;
  const covers = (have, need) => TOOLS.get(have) === null || have === need
    || (TOOLS.get(need) !== null && TOOLS.get(need).every((tool) => TOOLS.get(have).includes(tool)));

  test('property: nothing but a retired hook is lost, no local hook changes and a second move adds nothing', () => {
    fc.assert(fc.property(file, file, (sharedModel, localModel) => {
      const shared = toSettings(sharedModel);
      const local = toSettings(localModel);
      const before = toSettings(sharedModel);
      const localBefore = toSettings(localModel);

      cleanupOrphanedHooks(shared, { shared: true });
      const cleaned = structuredClone(shared.hooks || {});
      mergeSharedGsdHooks(shared.hooks || {}, local.hooks);
      // The default predicate is the one the move prunes with.
      pruneManagedSettingsHooks(shared);
      const once = structuredClone(local);
      mergeSharedGsdHooks(cleaned, local.hooks);

      assert.deepStrictEqual(local, once);
      for (const event of EVENTS) {
        const after = registered(local, event);
        const stayed = registered(shared, event);
        for (const left of registered(before, event)) {
          if (left.hook.command === RETIRED) continue;
          const has = (list, matches) => list.some((k) => isDeepStrictEqual(identity(k.hook), identity(left.hook))
            && matches(k.matcher));
          assert.ok(has(stayed, (m) => m === left.matcher) || has(after, (m) => covers(m, left.matcher)),
            `${event}: lost ${JSON.stringify(left)}`);
        }
        const had = registered(localBefore, event);
        assert.deepStrictEqual(after.slice(0, had.length), had);
      }
    }));
  });

  test('of one guard in several shared groups, a copy moves only under a matcher not yet covered', () => {
    const guard = { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-write-guard.js' };
    const user = { type: 'command', command: 'team-audit' };
    const under = (matcher) => ({ matcher, hooks: [guard] });
    const local = {};

    mergeSharedGsdHooks({
      PreToolUse: [under('Write'), { matcher: 'Write|Edit', hooks: [user, guard] }, under('Write'), under('Edit'), { hooks: [guard] }],
    }, local);

    assert.deepStrictEqual(local, { PreToolUse: [under('Write'), under('Write|Edit'), { hooks: [guard] }] });
  });

  test('a guard with a field nested too deeply to serialize moves, and is not taken for its twin', () => {
    // Far past what JSON.stringify accepts with a replacer, which the key uses, so no key is built.
    const deep = JSON.parse(`${'['.repeat(100000)}${']'.repeat(100000)}`);
    const guard = { type: 'command', command: 'node /x/hooks/gsd-write-guard.js', extra: deep };
    const local = {};

    mergeSharedGsdHooks({ PreToolUse: [{ matcher: 'Write', hooks: [{ ...guard }, { ...guard }] }] }, local);

    // Counted and compared by reference: a deep comparison of the field would overflow as well.
    const moved = local.PreToolUse.flatMap((g) => g.hooks);
    assert.strictEqual(moved.length, 2);
    assert.ok(moved.every((h) => h.extra === deep));
  });
});

// ─── Which commands only call a GSD hook (#7329) ────────────────────────────

describe('gsdHookCallFile — a call of a GSD hook and nothing else (#7329)', () => {
  const PATH = '/h/.claude/hooks/gsd-write-guard.js';
  const POWERSHELL = { platform: 'win32', runtime: 'claude', execPath: '/n/node.exe' };
  const call = (command) => gsdHookCallFile({ type: 'command', command });
  const chain = buildNodeRunnerChainToken({ execPath: '/n/node' });

  test('reads the runner chain as the installer builds it', () => {
    assert.strictEqual(call(`${chain} "${PATH}"`), 'gsd-write-guard.js');
  });

  for (const command of [
    `${chain.replace('/usr/bin/node', '/usr/bin/node; team-audit')} "${PATH}"`,
    `${chain.replace('"/n/node"', '"$(team-audit)"')} "${PATH}"`,
    `"$(team-audit)/node" "${PATH}"`,
    `"\`team-audit\`/node" "${PATH}"`,
    `bash "/h/gsd-node-runner.sh" "$(team-audit)" "${PATH}"`,
  ]) {
    test(`refuses ${command.slice(0, 60)}`, () => assert.strictEqual(call(command), null));
  }

  test('reads the Windows form for a config path that holds a `$`', () => {
    const command = buildPowerShellHookCommand("'C:/a$b/hooks/gsd-write-guard.js'", POWERSHELL);
    assert.strictEqual(call(command), 'gsd-write-guard.js');
  });

  const runner = buildPowerShellHookCommand("'/h/.claude/hooks/gsd-intel-index.js'", POWERSHELL);

  test('a command with a statement of its own in the runner is not a pure call and stays', () => {
    assert.strictEqual(call(runner), 'gsd-intel-index.js', 'the runner itself is read, or nothing below is tested');
    for (const command of [
      runner.replace('-ErrorAction SilentlyContinue', '-ErrorAction SilentlyContinue; team-audit'),
      runner.replace('-First 1)', '-First 1; team-audit)'),
      runner.replace('; exit $(', '; team-audit; exit $('),
      runner.replace('else { 1 })', 'else { team-audit })'),
      `${runner}; team-audit`,
      runner.replace("'/n/node.exe'", "'/n/node.exe') + @(team-audit"),
    ]) {
      assert.notStrictEqual(command, runner);
      assert.strictEqual(call(command), null, command);
      const settings = { hooks: { PreToolUse: [commandEntry(command)] } };
      cleanupOrphanedHooks(settings, { shared: true });
      assert.deepStrictEqual(settings.hooks.PreToolUse, [commandEntry(command)]);
    }
  });

  // Every script argument the installer has written; the text around it has had one form since #5850.
  for (const argument of [
    "'C:/h/.claude/hooks/gsd-write-guard.js'",
    '"$env:CLAUDE_PROJECT_DIR/.claude/hooks/gsd-write-guard.js"',
    "($env:CLAUDE_PROJECT_DIR + '/a$b/hooks/gsd-write-guard.js')",
    '"$HOME/.claude/hooks/gsd-write-guard.js"',
    "($HOME + '/a$b/hooks/gsd-write-guard.js')",
  ]) {
    test(`reads the PowerShell script argument ${argument}`, () => {
      const command = buildPowerShellHookCommand(argument, POWERSHELL);
      assert.strictEqual(call(command), 'gsd-write-guard.js');
      assert.strictEqual(call(command.replace(/^& /, '')), 'gsd-write-guard.js');
    });
  }

  test('reads back what the builder writes for paths with a space, a quote and a `$`', () => {
    const literal = (text) => `'${text.replace(/'/g, "''")}'`;
    const script = "C:/a b/o'brien/$x/hooks/gsd-write-guard.js";
    const command = buildPowerShellHookCommand(literal(script), { ...POWERSHELL, execPath: "/o'brien $n/node.exe" });
    assert.strictEqual(call(command), 'gsd-write-guard.js');
  });

  test('reads a long command as it reads a short one', () => {
    const command = buildPowerShellHookCommand(`'/${'a'.repeat(20000)}/hooks/gsd-write-guard.js'`, POWERSHELL);
    assert.strictEqual(call(command), 'gsd-write-guard.js');
  });
});

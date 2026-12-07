'use strict';

/**
 * shell-tool-guard-coverage.test.cjs — regression coverage for #6982: the commit-message,
 * secret-read and workflow guards acted only on the native `Bash` tool, so a shell command run
 * through another tool that executes a shell (lean-ctx's `ctx_shell`, `ctx_execute`, `ctx_call`)
 * skipped all three. Two layers were open: the registration matchers never called the guards for
 * those tool names, and the guards' own gates (and `tool_input.command` reads) did not accept
 * their payloads.
 *
 * Oracle: for each guard, the command that `Bash` blocks is blocked, with the same code, when it
 * arrives through each mapped shell tool; `Bash` behaviour is unchanged; a tool that runs no shell
 * command is left alone; and every registration of a guard names every mapped tool.
 */

process.env.GSD_TEST_MODE = '1';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup, TEST_ENV_BASE } = require('./helpers.cjs');
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { HOOK_FANOUT_TIMEOUT_MS, STAGED_HOOK_SCRIPT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { SHELL_TOOL_NAMES, shellToolCommand, normalizeShellToolPayload } = require('../hooks/lib/shell-tool-command.js');
const { SETTINGS_JSON_HOOK_ROWS } = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

const HOOKS = path.join(__dirname, '..', 'hooks');
const SECRET_GUARD = path.join(HOOKS, 'gsd-secret-read-guard.js');
const WORKFLOW_GUARD = path.join(HOOKS, 'gsd-workflow-guard.js');
const COMMIT_GUARD = path.join(HOOKS, 'gsd-validate-commit.sh');

// One payload per way a mapped tool carries a command, each for `command`.
const SHAPES = [
  ['ctx_shell', (command) => ({ tool_name: 'mcp__lean-ctx__ctx_shell', tool_input: { command } })],
  ['ctx_execute (shell)', (command) => ({ tool_name: 'mcp__lean-ctx__ctx_execute', tool_input: { language: 'shell', code: command } })],
  ['ctx_execute (bash)', (command) => ({ tool_name: 'mcp__lean-ctx__ctx_execute', tool_input: { language: 'bash', code: command } })],
  ['ctx_call (shell)', (command) => ({ tool_name: 'mcp__lean-ctx__ctx_call', tool_input: { name: 'shell', arguments: { command } } })],
  ['ctx_call (ctx_execute)', (command) => ({ tool_name: 'mcp__lean-ctx__ctx_call', tool_input: { name: 'ctx_execute', arguments: { language: 'shell', code: command } } })],
  ['ctx_call (ctx_shell, arguments as a JSON string)', (command) => ({ tool_name: 'mcp__lean-ctx__ctx_call', tool_input: { name: 'ctx_shell', arguments: JSON.stringify({ command }) } })],
];
const WITH_BASH = [['Bash (control)', (command) => ({ tool_name: 'Bash', tool_input: { command } })], ...SHAPES];

describe('regressions: #6982 — the shell-tool mapping', () => {
  for (const [label, shape] of SHAPES) {
    test(`${label} maps to the command it runs`, () => {
      const payload = shape('git commit -m "x"');
      assert.equal(shellToolCommand(payload.tool_name, payload.tool_input), 'git commit -m "x"');
      assert.deepEqual(normalizeShellToolPayload(payload), { tool_name: 'Bash', tool_input: { command: 'git commit -m "x"' } });
    });
  }

  const untouched = [
    ['ctx_execute in a language that is not a shell', { tool_name: 'mcp__lean-ctx__ctx_execute', tool_input: { language: 'python', code: 'print(1)' } }],
    ['ctx_execute with no language', { tool_name: 'mcp__lean-ctx__ctx_execute', tool_input: { code: 'cat .env' } }],
    ['ctx_call of another tool', { tool_name: 'mcp__lean-ctx__ctx_call', tool_input: { name: 'read', arguments: { command: 'cat .env' } } }],
    ['ctx_call of ctx_call', { tool_name: 'mcp__lean-ctx__ctx_call', tool_input: { name: 'ctx_call', arguments: { command: 'cat .env' } } }],
    ['ctx_call of ctx_execute in python', { tool_name: 'mcp__lean-ctx__ctx_call', tool_input: { name: 'ctx_execute', arguments: { language: 'python', code: 'cat .env' } } }],
    ['ctx_call with unparseable string arguments', { tool_name: 'mcp__lean-ctx__ctx_call', tool_input: { name: 'shell', arguments: '{nope' } }],
    ['ctx_call with no arguments', { tool_name: 'mcp__lean-ctx__ctx_call', tool_input: { name: 'shell' } }],
    ['ctx_shell with a non-string command', { tool_name: 'mcp__lean-ctx__ctx_shell', tool_input: { command: ['cat', '.env'] } }],
    ['ctx_shell with no input', { tool_name: 'mcp__lean-ctx__ctx_shell' }],
    ['a tool of another server with the same suffix', { tool_name: 'mcp__other__ctx_shell', tool_input: { command: 'cat .env' } }],
    ['an inherited property name', { tool_name: 'constructor', tool_input: { command: 'cat .env' } }],
    ['Bash itself', { tool_name: 'Bash', tool_input: { command: 'cat .env' } }],
    ['a non-string tool name', { tool_name: 7, tool_input: { command: 'cat .env' } }],
  ];
  for (const [label, payload] of untouched) {
    test(`leaves ${label} as it was`, () => {
      const before = structuredClone(payload);
      assert.deepEqual(normalizeShellToolPayload(payload), before);
    });
  }

  test('is total over the payloads JSON can express', () => {
    for (const value of [null, 1, 'x', true, [], [1], {}, { tool_input: null }]) {
      assert.deepEqual(normalizeShellToolPayload(structuredClone(value)), value);
    }
  });

  test('property: a command reads the same through every shape as through Bash', () => {
    fc.assert(fc.property(fc.string(), (command) => {
      const bash = normalizeShellToolPayload({ tool_name: 'Bash', tool_input: { command } });
      for (const [, shape] of SHAPES) assert.deepEqual(normalizeShellToolPayload(shape(command)), bash);
      return true;
    }), { numRuns: 100 });
  });

  test('the mapped tool list is the one the registration matchers carry (SHELL_TOOL_NAMES)', () => {
    assert.deepEqual([...SHELL_TOOL_NAMES].sort(), SHAPES.map(([, shape]) => shape('x').tool_name).filter((n, i, all) => all.indexOf(n) === i).sort());
  });
});

describe('regressions: #6982 — each guard judges a mapped shell tool as Bash', () => {
  let project;
  let agentRepo;
  let mainRepo;

  before(() => {
    project = createTempDir('gsd-6982-project-');
    fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ hooks: { community: true, workflow_guard: true } }));
    const mk = (branch) => {
      const dir = createTempDir(`gsd-6982-${branch}-`);
      const init = runHook('-c', [`git init -q -b ${branch} && git config user.email t@t && git config user.name t`],
        { interpreter: 'bash', cwd: dir, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
      throwIfFailed(init, `bash -c <git init for the ${branch} fixture>`);
      fs.mkdirSync(path.join(dir, '.planning'));
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ hooks: { community: true, workflow_guard: true } }));
      return dir;
    };
    agentRepo = mk('worktree-agent-test');
    mainRepo = mk('main');
  });

  after(() => {
    for (const dir of [project, agentRepo, mainRepo]) cleanup(dir);
  });

  const hook = (script, payload, cwd, interpreter) => {
    const r = runHook(script, [], {
      ...(interpreter ? { interpreter } : {}),
      cwd,
      env: { ...process.env, ...TEST_ENV_BASE },
      input: JSON.stringify({ ...payload, cwd }),
      timeoutMs: STAGED_HOOK_SCRIPT_TIMEOUT_MS,
    });
    assert.equal(r.outcome, OUTCOME.EXITED, `stderr=${r.stderr}`);
    return r;
  };

  describe('gsd-secret-read-guard.js', () => {
    for (const [label, shape] of WITH_BASH) {
      test(`${label}: cat .env is blocked as a secret read by Bash`, () => {
        const r = hook(SECRET_GUARD, shape('cat .env'), project);
        assert.equal(r.exitCode, 2, `stdout=${r.stdout} stderr=${r.stderr}`);
        assert.deepEqual([JSON.parse(r.stdout).code, JSON.parse(r.stdout).tool], ['secret-read', 'Bash']);
      });
      test(`${label}: a command that reads no secret is allowed`, () => {
        const r = hook(SECRET_GUARD, shape('ls -a'), project);
        assert.equal(r.exitCode, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
      });
    }
    test('ctx_execute in python is not a shell command and is left alone', () => {
      const r = hook(SECRET_GUARD, { tool_name: 'mcp__lean-ctx__ctx_execute', tool_input: { language: 'python', code: 'cat .env' } }, project);
      assert.equal(r.exitCode, 0);
    });
  });

  describe('gsd-workflow-guard.js', () => {
    for (const [label, shape] of WITH_BASH) {
      test(`${label}: git add -f on an agent branch is blocked`, () => {
        const r = hook(WORKFLOW_GUARD, shape('git add -f secrets.env'), agentRepo);
        assert.equal(r.exitCode, 2, `stdout=${r.stdout} stderr=${r.stderr}`);
        assert.equal(JSON.parse(r.stdout).code, 'WORKTREE_AGENT_FORCE_ADD_FORBIDDEN');
      });
      test(`${label}: the same command on a main branch is allowed`, () => {
        const r = hook(WORKFLOW_GUARD, shape('git add -f secrets.env'), mainRepo);
        assert.equal(r.exitCode, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
      });
    }
  });

  describe('gsd-validate-commit.sh', () => {
    for (const [label, shape] of WITH_BASH) {
      test(`${label}: a non-conforming commit message is blocked`, () => {
        const r = hook(COMMIT_GUARD, shape('git commit -m "bad message no type"'), project, 'bash');
        assert.equal(r.exitCode, 2, `stdout=${r.stdout} stderr=${r.stderr}`);
        assert.equal(JSON.parse(r.stdout).code, 'CONVENTIONAL_COMMITS_VIOLATION');
      });
      test(`${label}: a conforming message is allowed`, () => {
        const r = hook(COMMIT_GUARD, shape('git commit -m "fix: ok"'), project, 'bash');
        assert.equal(r.exitCode, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
      });
    }
    test('the hook stays opt-in: no community flag, no verdict', () => {
      const bare = createTempDir('gsd-6982-optout-');
      try {
        fs.mkdirSync(path.join(bare, '.planning'));
        fs.writeFileSync(path.join(bare, '.planning', 'config.json'), JSON.stringify({}));
        const r = hook(COMMIT_GUARD, SHAPES[0][1]('git commit -m "bad message no type"'), bare, 'bash');
        assert.equal(r.exitCode, 0);
      } finally {
        cleanup(bare);
      }
    });
  });
});

describe('regressions: #6982 — every registration of a guard names every mapped shell tool', () => {
  const segments = (matcher) => matcher.split('|');
  const row = (file) => SETTINGS_JSON_HOOK_ROWS.find((r) => r.file === file);

  for (const file of ['gsd-secret-read-guard.js', 'gsd-validate-commit.sh', 'gsd-workflow-guard.js']) {
    test(`${file} registers Bash and each mapped tool`, () => {
      const names = segments(row(file).matcher);
      for (const tool of ['Bash', ...SHELL_TOOL_NAMES]) assert.ok(names.includes(tool), `${file} matcher ${row(file).matcher} omits ${tool}`);
    });
  }

  test('the secret-read guard keeps its Read and Grep names, the workflow guard its edit names', () => {
    assert.deepEqual(segments(row('gsd-secret-read-guard.js').matcher).filter((n) => !n.startsWith('mcp__') && n !== 'Bash'), ['Read', 'Grep']);
    assert.deepEqual(segments(row('gsd-workflow-guard.js').matcher).filter((n) => !n.startsWith('mcp__') && n !== 'Bash'), ['Edit', 'Write', 'MultiEdit']);
  });

  test('a guard that never ran a shell command registers no shell tool', () => {
    for (const file of ['gsd-write-guard.js', 'gsd-prompt-guard.js', 'gsd-worktree-path-guard.js']) {
      assert.deepEqual(segments(row(file).matcher).filter((n) => n === 'Bash' || n.startsWith('mcp__')), [], file);
    }
  });

  test('the plugin route registers the secret-read guard under the same names', () => {
    const plugin = JSON.parse(fs.readFileSync(path.join(HOOKS, 'hooks.json'), 'utf8'));
    const group = plugin.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command.includes('gsd-secret-read-guard.js')));
    assert.deepEqual(segments(group.matcher), segments(row('gsd-secret-read-guard.js').matcher));
  });
});

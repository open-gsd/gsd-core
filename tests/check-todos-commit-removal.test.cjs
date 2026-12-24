'use strict';

// #7182: "Work on it now" moved a todo and committed the new path only, so HEAD kept the pending
// file. The git_commit step's own fence is RUN here against the built CLI in a temporary repository.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { runHook, requireExited, DEFAULT_TIMEOUT_MS } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'check-todos.md');
const PENDING = '.planning/todos/pending';
const COMPLETED = '.planning/todos/completed';
const MESSAGE = 'docs: start work on todo - t';

function commitFence() {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  const open = text.indexOf('<step name="git_commit">');
  const close = text.indexOf('</step>', open);
  assert.ok(open !== -1 && close > open, 'check-todos.md must have a git_commit step');
  const lines = splitLines(text.slice(open, close));
  const hit = scanFencedBlocks(lines).find((b) => b.closeLineIdx !== -1);
  assert.ok(hit, 'the step carries a bash fence');
  return lines.slice(hit.openLineIdx + 1, hit.closeLineIdx).join('\n');
}

/**
 * Seed a repository with one pending todo, move it as execute_action does, edit STATE.md, then run
 * the step. `tracked: false` creates the todo after the seed commit; `staged: true` then adds it.
 */
function startWork(t, { file = 't.md', config = { commit_docs: true }, ignored = false, tracked = true, staged = false, ws } = {}) {
  const dir = createTempDir('gsd-7182-');
  t.after(() => cleanup(dir));
  const git = (...args) => gitOrThrow(args, { cwd: dir, timeoutMs: DEFAULT_TIMEOUT_MS });
  const write = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  const state = ws ? `.planning/workstreams/${ws}/STATE.md` : '.planning/STATE.md';
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  write('README.md', 'seed\n');
  if (ignored) write('.gitignore', '.planning/\n');
  write('.planning/config.json', JSON.stringify(config));
  write(state, 'state\n');
  if (ws) fs.mkdirSync(path.join(dir, '.planning', 'workstreams', ws, 'phases'), { recursive: true });
  if (tracked) write(`${PENDING}/${file}`, 'todo\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'initial');
  if (!tracked) write(`${PENDING}/${file}`, 'todo\n');
  if (staged) git('add', `${PENDING}/${file}`);
  fs.mkdirSync(path.join(dir, COMPLETED), { recursive: true });
  fs.renameSync(path.join(dir, PENDING, file), path.join(dir, COMPLETED, file));
  write(state, 'state\nmore\n');

  const script = [
    'gsd_run() { "$TEST_NODE" "$TEST_TOOLS" "$@"; }',
    `GSD_WS='${ws ? `--ws ${ws}` : ''}'`,
    commitFence().replaceAll('[filename]', () => file).replaceAll('[title]', 't'),
  ].join('\n');
  const res = requireExited(runHook('-c', [script], {
    interpreter: 'bash',
    cwd: dir,
    env: isolatedEnv({ home: dir, override: { TEST_NODE: process.execPath, TEST_TOOLS: TOOLS_PATH } }),
  }), 'check-todos git_commit fence');
  assert.equal(res.exitCode, 0, res.stderr);

  const list = (...args) => git(...args).split('\0').join('\n').split('\n').filter(Boolean).sort();
  return {
    // From the first `{`: a fence that prints git's own output first still reaches the assertions.
    result: JSON.parse(res.stdout.slice(res.stdout.indexOf('{'))),
    commits: Number(git('rev-list', '--count', 'HEAD').trim()),
    subject: git('log', '-1', '--format=%s').trim(),
    changes: list('show', '--name-status', '--no-renames', '--format=', 'HEAD'),
    todos: list('ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', '.planning/todos'),
    status: list('status', '--porcelain', '-uall'),
    state,
  };
}

function assertMoveCommitted(run, file) {
  assert.equal(run.result.committed, true, JSON.stringify(run.result));
  assert.equal(run.commits, 2);
  assert.equal(run.subject, MESSAGE);
  assert.deepEqual(run.changes, [`A\t${COMPLETED}/${file}`, `D\t${PENDING}/${file}`, `M\t${run.state}`].sort());
  assert.deepEqual(run.todos, [`${COMPLETED}/${file}`]);
  assert.deepEqual(run.status, []);
}

describe('#7182: check-todos commits the removal of a started todo', { skip: skipUnless('bash') }, () => {
  test('one commit records the move and STATE.md and leaves status clean', (t) => {
    assertMoveCommitted(startWork(t), 't.md');
  });

  test('a file name with a space records the move too', (t) => {
    assertMoveCommitted(startWork(t, { file: 'two words.md' }), 'two words.md');
  });

  test('under --ws the root todo and the workstream STATE.md are committed', (t) => {
    assertMoveCommitted(startWork(t, { ws: 'alpha' }), 't.md');
  });

  test('a pending todo that was never committed still commits', (t) => {
    const run = startWork(t, { tracked: false });
    assert.equal(run.result.committed, true, JSON.stringify(run.result));
    assert.deepEqual(run.todos, [`${COMPLETED}/t.md`]);
    assert.deepEqual(run.status, []);
  });

  test('a pending todo that was staged but never committed still commits', (t) => {
    const run = startWork(t, { tracked: false, staged: true });
    assert.equal(run.result.committed, true, JSON.stringify(run.result));
    assert.deepEqual(run.todos, [`${COMPLETED}/t.md`]);
    assert.deepEqual(run.status, []);
  });

  for (const [name, options] of [
    ['commit_docs off', { config: { commit_docs: false } }],
    ['.planning gitignored', { config: {}, ignored: true }],
  ]) {
    test(`${name}: the step skips without committing`, (t) => {
      const run = startWork(t, options);
      assert.equal(run.result.skipped, true, JSON.stringify(run.result));
      assert.equal(run.commits, 1);
    });
  }
});

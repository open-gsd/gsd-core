'use strict';

/**
 * #7888: the verbs that replace the shell of quick and fast: `init.quick --run`, `git.commit-changes`,
 * `quick-tasks-log --run` and `check dispatch-gate` (`git.work-branch` is in quick-branching.test.cjs). The built CLI, a real git repository only
 * where git decides the outcome.
 * Matrix: .gsd/phase/feat-7888-quick-batch-modes/50-test-matrix.md (the row numbers are its "#").
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { STATE, makeProject, gitIn, ok, startRun, snapshot } = require('./helpers/quick-run-cli.cjs');
const { cleanup } = require('./helpers.cjs');

const NOW = Date.parse('2026-03-01T12:00:00.000Z');
const at = (ms) => ({ env: { GSD_NOW_MS: String(ms) } });
const quickDirs = (project) => (fs.existsSync(path.join(project.planning, 'quick'))
  ? fs.readdirSync(path.join(project.planning, 'quick')) : []);
const readState = (project) => fs.readFileSync(path.join(project.planning, 'STATE.md'), 'utf8');

describe('#7888: a quick or fast run without a text', () => {
  test('row 24: quick starts without a text, and the stored answer is used', (t) => {
    const project = makeProject(t);
    const run = startRun(project, 'quick', '--research');
    ok(project, ['run', 'set', '--run', run, '--key', 'task_text', '--value', 'Fix the login page']);
    const init = ok(project, ['query', 'init.quick', '--run', run]);
    assert.equal(init.description, 'Fix the login page');
    assert.equal(init.slug, 'fix-the-login-page');
    assert.ok(init.section_manifest.included.includes('research-phase'), JSON.stringify(init.section_manifest));
    assert.ok(init.state_path.endsWith('/.planning/STATE.md'), init.state_path);
    assert.ok(init.project_path.endsWith('/.planning/PROJECT.md'), init.project_path);
    assert.ok(init.quick_dir_rel.startsWith('.planning/quick/'), init.quick_dir_rel);
    assert.equal(typeof init.use_worktrees, 'boolean');
    assert.equal(typeof init.runtime, 'string');
    assert.deepEqual(init.submodule_paths, []);
  });

  test('row 24: fast starts without a text, and the stored answer is logged', (t) => {
    const project = makeProject(t);
    const run = startRun(project, 'fast', '');
    ok(project, ['run', 'set', '--run', run, '--key', 'task_text', '--value', 'Fix a typo']);
    assert.equal(ok(project, ['quick-tasks-log', '--run', run]).logged, true);
    assert.match(readState(project), /Fix a typo/);
  });

  test('row 25: init.quick --run of "resume <slug>" gives the task of the slug and its stage', (t) => {
    const project = makeProject(t);
    fs.mkdirSync(path.join(project.planning, 'quick', '260101-abc-my-task'), { recursive: true });
    const run = startRun(project, 'quick', 'resume my-task');
    const init = ok(project, ['query', 'init.quick', '--run', run]);
    assert.equal(init.quick_id, '260101-abc');
    assert.equal(init.resume_stage, 'unplanned');
  });

  test('row 26: --run after the task folder exists gives the same quick id and no second folder', (t) => {
    const project = makeProject(t);
    const run = startRun(project, 'quick', 'Fix the login page');
    const first = ok(project, ['query', 'init.quick', '--run', run], at(NOW));
    fs.mkdirSync(first.task_dir, { recursive: true });
    startRun(project, 'quick', `--run ${run}`);
    const again = ok(project, ['query', 'init.quick', '--run', run], at(NOW + 3_600_000));
    assert.deepEqual([again.quick_id, again.task_dir], [first.quick_id, first.task_dir]);
    assert.equal(quickDirs(project).length, 1);
  });
});

function commitFile(project, name) {
  fs.writeFileSync(path.join(project.root, name), `${name}\n`);
  gitIn(project, ['add', name]);
  gitIn(project, ['commit', '-q', '-m', name]);
}

describe('#7888: git.commit-changes leaves .planning out when commit_docs is false', () => {
  test('row 31: the commit holds the files of today', (t) => {
    for (const [commitDocs, expected] of [[false, ['src.txt']], [true, ['.planning/notes.md', 'src.txt']]]) {
      const project = makeProject(t, { git: true, config: { commit_docs: commitDocs } });
      fs.writeFileSync(path.join(project.planning, 'notes.md'), 'n\n');
      fs.writeFileSync(path.join(project.root, 'src.txt'), 's\n');
      ok(project, ['query', 'git.commit-changes', 'fix: a thing']);
      assert.equal(gitIn(project, ['log', '-1', '--format=%s']), 'fix: a thing');
      assert.deepEqual(gitIn(project, ['show', '--name-only', '--format=', 'HEAD']).split('\n').sort(), expected);
    }
  });
});

describe('#7888: quick-tasks-log', () => {
  const fastRun = (project) => startRun(project, 'fast', 'Fix a typo');
  const log = (project) => ok(project, ['quick-tasks-log', '--run', fastRun(project)]);

  test('row 32: the section gets a row, and a legacy table is migrated first', (t) => {
    const legacy = '# State\n\n## Quick Tasks Completed\n\n| Date | Task | Commit |\n| --- | --- | --- |\n| 2026-01-01 | old | abc |\n';
    for (const state of [STATE, legacy]) {
      const project = makeProject(t, { state });
      const result = log(project);
      assert.equal(result.logged, true, JSON.stringify(result));
      assert.match(readState(project), /Fix a typo/);
      if (state === legacy) assert.match(readState(project), /old/);
    }
  });

  test('row 32: without a section or without STATE.md nothing is written and the reason is given', (t) => {
    for (const state of ['# State\n', null]) {
      const project = makeProject(t, { state });
      const before = snapshot(project.planning);
      const result = log(project);
      assert.equal(result.logged, false);
      assert.ok(result.reason, JSON.stringify(result));
      assert.deepEqual(snapshot(project.planning), before);
    }
  });

  test('row 33: fast outside a GSD project keeps its run in the home folder', (t) => {
    const project = makeProject(t, { planning: false });
    const run = fastRun(project);
    assert.ok(fs.existsSync(path.join(project.home, '.gsd', 'runs', `${run}.json`)));
    assert.equal(ok(project, ['quick-tasks-log', '--run', run]).logged, false);
    assert.ok(!fs.existsSync(project.planning));
  });
});

const gate = (project, more = []) => ok(project, ['check', 'dispatch-gate', ...more]);
const record = (project) => JSON.parse(fs.readFileSync(path.join(project.root, '.gsd', 'dispatch-isolation-sentinel.json'), 'utf8'));

/** A repository whose origin/HEAD is at HEAD. */
function gateFixture(t, config = { runtime: 'claude' }) {
  const project = makeProject(t, { git: true, config });
  gitIn(project, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  gitIn(project, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  return project;
}

/** The verdict, and the same mode in the record that the guards read. */
function assertMode(project, verdict, isolation) {
  assert.equal(verdict.block, false, JSON.stringify(verdict));
  assert.equal(verdict.isolation, isolation, JSON.stringify(verdict));
  assert.equal(record(project).isolation, isolation);
}

describe('#7888: check dispatch-gate', () => {
  test('row 27: an equal fork base keeps the harness worktree with its flag', (t) => {
    const project = gateFixture(t);
    const verdict = gate(project);
    assertMode(project, verdict, 'harness-worktree');
    assert.equal(verdict.use_worktrees, true);
    assert.equal(verdict.harness_flag, 'isolation="worktree"');
  });

  test('row 27: a diverged fork base and the project opt-out run sequentially', (t) => {
    const diverged = gateFixture(t);
    commitFile(diverged, 'more.txt');
    const verdict = gate(diverged);
    assertMode(diverged, verdict, 'none');
    assert.equal(verdict.use_worktrees, false);
    assert.ok(verdict.messages.length > 0, JSON.stringify(verdict));

    const out = gateFixture(t, { runtime: 'claude', workflow: { use_worktrees: false } });
    const opted = gate(out);
    assertMode(out, opted, 'none');
    assert.equal(opted.use_worktrees, false);
  });

  test('row 27: a held degrade is followed', (t) => {
    const project = gateFixture(t);
    ok(project, ['query', 'dispatch-isolation', '--raw', '--force-isolation', 'none']);
    const verdict = gate(project);
    assertMode(project, verdict, 'none');
    assert.equal(verdict.use_worktrees, false);
  });

  test('row 27: an orchestrator host with --single-agent runs sequentially', (t) => {
    const project = gateFixture(t, { runtime: 'codex' });
    assertMode(project, gate(project), 'orchestrator-worktree');
    cleanup(path.join(project.root, '.gsd'));
    const verdict = gate(project, ['--single-agent']);
    assertMode(project, verdict, 'none');
    assert.equal(verdict.use_worktrees, false);
  });

  test('row 27: --phase keys the record to the run', (t) => {
    const project = gateFixture(t);
    gate(project, ['--phase', 'quick-260101-ab1']);
    assert.equal(record(project).phase, 'quick-260101-ab1');
  });

  test('row 28: a host without an isolation primitive is blocked with the reason', (t) => {
    const project = gateFixture(t, { runtime: 'copilot' });
    const verdict = gate(project);
    assert.equal(verdict.block, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /workflow\.use_worktrees/);
  });

  test('row 29: with commit paths the run is sequential only when the commit would move HEAD off the fork base', (t) => {
    const paths = ['--commit-paths', '.planning/quick/x-PLAN.md'];
    const pending = (project) => {
      fs.mkdirSync(path.join(project.planning, 'quick'), { recursive: true });
      fs.writeFileSync(path.join(project.planning, 'quick', 'x-PLAN.md'), 'plan\n');
    };

    const nothing = gateFixture(t);
    assertMode(nothing, gate(nothing, paths), 'harness-worktree');

    const moves = gateFixture(t);
    pending(moves);
    const verdict = gate(moves, paths);
    assertMode(moves, verdict, 'none');
    assert.match(JSON.stringify(verdict.messages), /worktree\.baseRef/);

    const fromHead = gateFixture(t);
    pending(fromHead);
    fs.mkdirSync(path.join(fromHead.root, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(fromHead.root, '.claude', 'settings.local.json'), '{"worktree":{"baseRef":"head"}}');
    assertMode(fromHead, gate(fromHead, paths), 'harness-worktree');

    const ignored = gateFixture(t);
    fs.writeFileSync(path.join(ignored.root, '.git', 'info', 'exclude'), '*-PLAN.md\n');
    pending(ignored);
    assertMode(ignored, gate(ignored, paths), 'none');
  });
});

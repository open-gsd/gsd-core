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

const { STATE, makeProject, writeConfig, gitIn, cli, ok, refused, startRun, snapshot } = require('./helpers/quick-run-cli.cjs');
const { parseWorktreeEntries, listLinkedWorktreePaths } = require('../gsd-core/bin/lib/worktree-safety.cjs');
const { excludeFromGit } = require('../gsd-core/bin/lib/git-info-exclude.cjs');
const { runNode, runHook, runGit } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup, runGsdTools, homeSandboxEnv } = require('./helpers.cjs');
const runtimeSlash = require('../gsd-core/bin/lib/runtime-slash.cjs');
const shellProjection = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { commitAllChanges, commitPlanFiles, heldSilentFolder, phaseStartCommit } = require('../gsd-core/bin/lib/git-base-branch.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const NOW = Date.parse('2026-03-01T12:00:00.000Z');
const at = (ms) => ({ env: { GSD_TEST_MODE: '1', GSD_NOW_MS: String(ms) } });
const quickDirs = (project) => (fs.existsSync(path.join(project.planning, 'quick'))
  ? fs.readdirSync(path.join(project.planning, 'quick')) : []);
const readState = (project) => fs.readFileSync(path.join(project.planning, 'STATE.md'), 'utf8');

describe('#7888: a quick or fast run without a text (one process for each call of the built CLI and git)', () => {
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

  test('init.quick prints the submodule paths of .gitmodules', (t) => {
    const project = makeProject(t);
    writeFile(project, '.gitmodules', '[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://example.test/lib.git\n');
    const init = ok(project, ['query', 'init.quick', '--run', startRun(project, 'quick', 'Fix it')]);
    assert.deepEqual(init.submodule_paths, ['vendor/lib']);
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

  test('the resume key and annotated_hooks are one signal (ADR-6178 D2)', (t) => {
    const PLAN = '<task type="auto">\n  <name>Do it</name>\n</task>\n';
    const signal = (project, run) => {
      const init = ok(project, ['query', 'init.quick', '--run', run]);
      return [Object.hasOwn(init, 'resume'), String(ok(project, ['run', 'get', 'annotated_hooks', '--run', run, '--raw'])), init.resume_stage];
    };
    for (const [files, stage] of [[[], 'unplanned'], [['260101-abc-PLAN.md'], 'execute']]) {
      const project = makeProject(t);
      const dir = path.join(project.planning, 'quick', '260101-abc-my-task');
      fs.mkdirSync(dir, { recursive: true });
      for (const file of files) fs.writeFileSync(path.join(dir, file), PLAN);
      assert.deepEqual(signal(project, startRun(project, 'quick', 'resume my-task')), [true, 'false', stage], `typed resume, ${stage}`);
    }

    const project = makeProject(t);
    const run = startRun(project, 'quick', 'Fix the login page');
    assert.deepEqual(signal(project, run), [false, 'true', undefined], 'a fresh run');
    assert.deepEqual(signal(project, run), [false, 'true', 'unplanned'], 'a continued run with no plan');
    const { task_dir: taskDir, quick_id: quickId } = ok(project, ['query', 'init.quick', '--run', run]);
    fs.writeFileSync(path.join(taskDir, `${quickId}-PLAN.md`), PLAN);
    assert.deepEqual(signal(project, run), [true, 'false', 'execute'], 'a continued run with a plan');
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

  test('a .planning that is a link to a folder outside is not staged', (t) => {
    const project = makeProject(t, { git: true, planning: false });
    const outside = createTempDir('gsd-7888-planning-');
    t.after(() => cleanup(outside));
    fs.writeFileSync(path.join(outside, 'config.json'), JSON.stringify({ commit_docs: false }));
    fs.symlinkSync(outside, project.planning, 'junction');
    fs.writeFileSync(path.join(project.root, 'src.txt'), 's\n');
    ok(project, ['query', 'git.commit-changes', 'fix: a thing']);
    assert.equal(gitIn(project, ['show', '--name-only', '--format=', 'HEAD']), 'src.txt');
    assert.equal(gitIn(project, ['diff', '--cached', '--name-only']), '');
  });

  test('a .planning that is a link to a folder inside the checkout is not staged', (t) => {
    const project = makeProject(t, { git: true, planning: false });
    const inside = path.join(project.root, 'store');
    fs.mkdirSync(inside);
    fs.writeFileSync(path.join(inside, 'config.json'), JSON.stringify({ commit_docs: false }));
    fs.symlinkSync(inside, project.planning, 'junction');
    fs.writeFileSync(path.join(project.root, 'src.txt'), 's\n');
    ok(project, ['query', 'git.commit-changes', 'fix: a thing']);
    assert.equal(gitIn(project, ['show', '--name-only', '--format=', 'HEAD']), 'src.txt');
    assert.equal(gitIn(project, ['diff', '--cached', '--name-only']), '');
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
  test('--host-only refuses a host without an isolation primitive, passes another, and writes no record', (t) => {
    const sentinel = (project) => path.join(project.root, '.gsd', 'dispatch-isolation-sentinel.json');
    for (const [runtime, expected] of [['copilot', [true, 'no_isolation_primitive']], ['claude', [false, null]]]) {
      const project = gateFixture(t, { runtime });
      const verdict = gate(project, ['--host-only', '--single-agent']);
      assert.deepEqual([verdict.block, verdict.reason], expected, JSON.stringify(verdict));
      assert.equal(fs.existsSync(sentinel(project)), false, runtime);
    }
  });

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
    assert.deepEqual([verdict.block, verdict.reason], [true, 'no_isolation_primitive'], JSON.stringify(verdict));
    assert.match(verdict.messages.join('\n'), /workflow\.use_worktrees/);
  });

  // The mock lives in this process, so a run in which `runGsdTools` starts a process does not see it.
  const mockSeen = { skip: process.env.GSD_TEST_CLI_MODE === 'process' && 'the mocked resolver is in the test process' };
  test('row 28: an answer that cannot be read is blocked with a reason of its own, and does not pass', mockSeen, (t) => {
    const project = gateFixture(t);
    // The gate asks the runtime resolver and the capability registry; here the resolver cannot answer.
    t.mock.method(runtimeSlash, 'resolveRuntime', () => { throw new Error('unreadable'); });
    const result = runGsdTools(['check', 'dispatch-gate'], project.root, { ...homeSandboxEnv(project.home), GSD_RUNTIME: '' });
    assert.ok(result.success, result.error);
    const verdict = JSON.parse(result.output);
    assert.deepEqual([verdict.block, verdict.reason], [true, 'isolation_unreadable'], result.output);
  });

  test('a record that cannot be written blocks, and the message names the record (#7876)', (t) => {
    const project = gateFixture(t);
    fs.writeFileSync(path.join(project.root, '.gsd'), 'a file where the record folder goes\n');
    const verdict = gate(project);
    assert.deepEqual([verdict.block, verdict.reason], [true, 'record_not_written'], JSON.stringify(verdict));
    assert.match(verdict.messages.join('\n'), /dispatch-isolation-sentinel\.json/);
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

    // A commit path is the name of one file, not a pattern that takes the pending files.
    const pattern = gateFixture(t);
    pending(pattern);
    assertMode(pattern, gate(pattern, ['--commit-paths', '*']), 'harness-worktree');
  });
});

const PLAN = '.planning/quick/261021-abc-PLAN.md';

function writeFile(project, file, text = `${file}\n`) {
  fs.mkdirSync(path.join(project.root, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(project.root, file), text);
}

const headOf = (project, ref = 'HEAD') => gitIn(project, ['rev-parse', ref]);
const commitPlanFile = (project) => {
  writeFile(project, PLAN);
  gitIn(project, ['add', PLAN]);
  gitIn(project, ['commit', '-q', '-m', 'docs(261021-abc): create phase plan']);
};
const keyedModes = (project) => {
  const dir = path.join(project.root, '.gsd', 'dispatch-isolation');
  return fs.readdirSync(dir).map((file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).isolation);
};
const planGate = (project) => gate(project, ['--phase', 'quick-261021-abc', '--commit-paths', PLAN]);
const observedFork = (project) => gitIn(project, ['worktree', 'add', '-q', '--detach', path.join(project.root, '.claude', 'worktrees', 'agent-x'), 'HEAD']);
const baseRefHead = (project, more = {}) => writeFile(project, '.claude/settings.local.json', JSON.stringify({ worktree: { baseRef: 'head' }, ...more }));

describe('#7888: the gate decides before the pre-dispatch commit (#6687)', () => {
  test('HEAD ahead of the fork base: sequential, and the gate makes no commit', (t) => {
    const project = gateFixture(t);
    commitFile(project, 'unpushed.txt');
    writeFile(project, PLAN);
    const before = headOf(project);
    assert.equal(planGate(project).isolation, 'none');
    assert.equal(headOf(project), before);
    assert.deepEqual(keyedModes(project), ['none']);
  });

  test('a fork from HEAD seen on an earlier agent worktree: a pending commit would void it, so sequential', (t) => {
    const project = gateFixture(t);
    commitFile(project, 'unpushed.txt');
    observedFork(project);
    writeFile(project, PLAN);
    assert.equal(planGate(project).isolation, 'none');
    assert.deepEqual(keyedModes(project), ['none']);
  });

  test('the plan already committed, at the fork base or with a fork from HEAD seen: the worktree dispatch stays', (t) => {
    const atBase = gateFixture(t);
    commitPlanFile(atBase);
    gitIn(atBase, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    assert.equal(planGate(atBase).isolation, 'harness-worktree');

    const observed = gateFixture(t);
    commitFile(observed, 'unpushed.txt');
    commitPlanFile(observed);
    observedFork(observed);
    assert.equal(planGate(observed).isolation, 'harness-worktree');
  });

  test('status.showUntrackedFiles=no does not hide the untracked plan', (t) => {
    const project = gateFixture(t);
    gitIn(project, ['config', 'status.showUntrackedFiles', 'no']);
    writeFile(project, PLAN);
    assert.equal(planGate(project).isolation, 'none');
  });

  test('commit_docs false at the fork base: nothing moves HEAD, so the worktree dispatch stays', (t) => {
    const project = gateFixture(t, { runtime: 'claude', commit_docs: false });
    writeFile(project, PLAN);
    assert.equal(planGate(project).isolation, 'harness-worktree');
  });

  test('baseRef already "head" under a WorktreeCreate hook: the advice does not name the setting', (t) => {
    const project = gateFixture(t);
    baseRefHead(project, { hooks: { WorktreeCreate: [{ hooks: [{ type: 'command', command: 'true' }] }] } });
    writeFile(project, PLAN);
    const verdict = planGate(project);
    assert.equal(verdict.isolation, 'none');
    assert.ok(verdict.messages.length > 0, JSON.stringify(verdict));
    assert.doesNotMatch(verdict.messages.join('\n'), /worktree\.baseRef/);
  });

  test('a second gate call of a task reads no held degrade from the record of an isolated run', (t) => {
    const project = gateFixture(t);
    baseRefHead(project);
    commitPlanFile(project);
    assert.equal(planGate(project).isolation, 'harness-worktree');
    commitFile(project, 'merged.txt');
    assert.equal(planGate(project).isolation, 'harness-worktree');
  });

  test('a degraded run replaces an earlier harness-worktree record', (t) => {
    const project = gateFixture(t);
    assert.equal(gate(project, ['--phase', 'quick-261021-abc']).isolation, 'harness-worktree');
    commitFile(project, 'unpushed.txt');
    assert.equal(planGate(project).isolation, 'none');
    assert.deepEqual(keyedModes(project), ['none']);
  });
});

describe('#7888: git.commit-plan commits the artifacts before the dispatch', () => {
  const commitPlan = (project, more = []) => ok(project, ['query', 'git.commit-plan', 'docs(261021-abc): pre-dispatch artifacts', '--plan', PLAN, ...more]);
  const committed = (project) => gitIn(project, ['show', '--name-only', '--format=', 'HEAD']).split('\n').sort();

  test('the pending artifacts are committed, a missing one is left out, and the parent of the plan commit is printed (#4996, #5209)', (t) => {
    const project = gateFixture(t);
    const before = headOf(project);
    writeFile(project, PLAN);
    writeFile(project, '.planning/quick/261021-abc-CONTEXT.md');
    const out = commitPlan(project, ['--also', '.planning/quick/261021-abc-CONTEXT.md', '--also', '.planning/quick/261021-abc-RESEARCH.md']);
    assert.deepEqual([out.committed, out.plan_commit, out.plan_parent], [true, headOf(project), before]);
    assert.deepEqual(committed(project), ['.planning/quick/261021-abc-CONTEXT.md', PLAN]);
  });

  test('a plan committed earlier, under a later commit: no new commit, and the parent is that of the plan commit', (t) => {
    const project = gateFixture(t);
    const before = headOf(project);
    commitPlanFile(project);
    commitFile(project, 'later.txt');
    const head = headOf(project);
    const out = commitPlan(project);
    assert.deepEqual([out.committed, out.plan_commit, out.plan_parent, headOf(project)], [false, head, before, head]);
  });

  test('a root plan commit has no parent', (t) => {
    const project = makeProject(t);
    gitIn(project, ['init', '-q', '-b', 'main']);
    commitPlanFile(project);
    assert.equal(commitPlan(project).plan_parent, '');
  });

  test('commit_docs false: nothing is committed and the parent is empty', (t) => {
    const project = gateFixture(t, { runtime: 'claude', commit_docs: false });
    writeFile(project, PLAN);
    const before = headOf(project);
    const out = commitPlan(project);
    assert.deepEqual([out.committed, out.plan_commit, out.plan_parent, headOf(project)], [false, before, '', before]);
    assert.equal(out.plan_in_commit, false);
  });

  // A worktree holds only what a commit holds, so the caller needs to know whether one holds the plan.
  test('plan_in_commit: a tracked and unchanged plan is in a commit, also with commit_docs false', (t) => {
    const project = gateFixture(t, { runtime: 'claude', commit_docs: false });
    commitPlanFile(project);
    assert.equal(commitPlan(project).plan_in_commit, true);
    fs.appendFileSync(path.join(project.root, PLAN), 'changed\n');
    assert.equal(commitPlan(project).plan_in_commit, false);
    gitIn(project, ['add', PLAN]);
    assert.equal(commitPlan(project).plan_in_commit, false, 'staged, in no commit');
  });

  const notHeld = (project, more) => {
    const before = headOf(project);
    const out = commitPlan(project, more);
    assert.deepEqual([out.committed, out.plan_commit, out.plan_parent, out.plan_in_commit, headOf(project)],
      [false, before, '', false, before]);
  };

  test('plan_in_commit: a plan that git ignores is left out of the commit', (t) => {
    const project = gateFixture(t);
    // Without an explicit value, a rule for the whole planning folder turns commit_docs off, so this one names a folder below it.
    fs.writeFileSync(path.join(project.root, '.git', 'info', 'exclude'), '.planning/quick/\n');
    writeFile(project, PLAN);
    writeFile(project, '.planning/quick/261021-abc-CONTEXT.md');
    notHeld(project, ['--also', '.planning/quick/261021-abc-CONTEXT.md']);
  });

  const noLinks = process.platform === 'win32' && 'a directory link needs a right that a Windows test account lacks';

  test('plan_in_commit: a plan behind a .planning link is left out, by the name of the checkout or by the real one', { skip: noLinks }, (t) => {
    const project = gateFixture(t);
    const outside = createTempDir('gsd-planning-');
    t.after(() => cleanup(outside));
    fs.cpSync(project.planning, outside, { recursive: true });
    cleanup(project.planning);
    fs.symlinkSync(outside, project.planning, 'dir');
    writeFile(project, PLAN);
    notHeld(project);
    const real = fs.realpathSync(path.join(project.root, PLAN));
    const before = headOf(project);
    const out = ok(project, ['query', 'git.commit-plan', 'docs: artifacts', '--plan', real]);
    assert.deepEqual([out.committed, out.plan_commit, out.plan_in_commit], [false, before, false]);
  });

  // A link at each part of the path. git still tracks the name, and the call takes nothing through the link.
  const taskPlan = '.planning/quick/261021-abc/261021-abc-PLAN.md';
  const linkAt = { '.planning': '.planning', quick: '.planning/quick', 'the task folder': '.planning/quick/261021-abc', 'the plan': taskPlan };
  const linkRows = Object.entries(linkAt).flatMap(([label, part]) => [
    ...['outside', 'inside'].flatMap((where) => ['unchanged', 'changed'].map((state) => ({ label, part, where, state }))),
    { label, part, where: 'nowhere', state: 'gone' },
  ]);
  for (const { label, part, where, state } of linkRows) {
    test(`plan_in_commit: a link at ${label} that leads ${where}, the plan ${state}: left out`, { skip: noLinks }, (t) => {
      const project = gateFixture(t);
      writeFile(project, taskPlan);
      gitIn(project, ['add', taskPlan]);
      gitIn(project, ['commit', '-q', '-m', 'docs(261021-abc): create phase plan']);
      const parent = where === 'inside' ? project.root : createTempDir('gsd-linked-');
      if (where !== 'inside') t.after(() => cleanup(parent));
      const target = path.join(parent, 'linked-to');
      const from = path.join(project.root, part);
      const isFile = part === taskPlan;
      if (where !== 'nowhere') fs.cpSync(from, target, { recursive: true });
      cleanup(from);
      fs.symlinkSync(target, from, isFile ? 'file' : 'dir');
      if (state === 'changed') fs.appendFileSync(path.join(project.root, taskPlan), 'changed\n');
      const before = headOf(project);
      const out = ok(project, ['query', 'git.commit-plan', 'docs: artifacts', '--plan', taskPlan]);
      assert.deepEqual([out.committed, out.plan_commit, out.plan_parent, out.plan_in_commit, headOf(project)],
        [false, before, '', false, before]);
    });
  }

  // HEAD then holds the link and not the text of the plan, so a new worktree does not hold the plan.
  for (const state of ['unchanged', 'changed']) {
    test(`plan_in_commit: a plan committed as a link, its target ${state}: left out`, { skip: noLinks }, (t) => {
      const project = gateFixture(t);
      const outside = createTempDir('gsd-linked-');
      t.after(() => cleanup(outside));
      const target = path.join(outside, 'plan.md');
      fs.writeFileSync(target, 'plan\n');
      writeFile(project, taskPlan);
      cleanup(path.join(project.root, taskPlan));
      fs.symlinkSync(target, path.join(project.root, taskPlan), 'file');
      gitIn(project, ['add', taskPlan]);
      gitIn(project, ['commit', '-q', '-m', 'docs(261021-abc): create phase plan']);
      if (state === 'changed') fs.appendFileSync(target, 'changed\n');
      const before = headOf(project);
      const out = ok(project, ['query', 'git.commit-plan', 'docs: artifacts', '--plan', taskPlan]);
      assert.deepEqual([out.committed, out.plan_commit, out.plan_parent, out.plan_in_commit, headOf(project)],
        [false, before, '', false, before]);
    });
  }

  // The name need not be spelled as git spells the checkout.
  test('plan_in_commit: a linked task folder is found under another absolute name of the checkout', { skip: noLinks }, (t) => {
    const project = gateFixture(t);
    writeFile(project, taskPlan);
    gitIn(project, ['add', taskPlan]);
    gitIn(project, ['commit', '-q', '-m', 'docs(261021-abc): create phase plan']);
    const other = createTempDir('gsd-linked-');
    t.after(() => cleanup(other));
    const folder = path.dirname(path.join(project.root, taskPlan));
    fs.cpSync(folder, path.join(other, 'task'), { recursive: true });
    cleanup(folder);
    fs.symlinkSync(path.join(other, 'task'), folder, 'dir');
    fs.symlinkSync(project.root, path.join(other, 'checkout'), 'dir');
    fs.appendFileSync(path.join(project.root, taskPlan), 'changed\n');
    const before = headOf(project);
    const out = ok(project, ['query', 'git.commit-plan', 'docs: artifacts', '--plan', path.join(other, 'checkout', taskPlan)]);
    assert.deepEqual([out.committed, out.plan_commit, out.plan_in_commit, headOf(project)], [false, before, false, before]);
  });

  // With log.showSignature, git writes the signature lines before the commit id of the format.
  test('the read of the plan commit asks git for no signature text', (t) => {
    const project = gateFixture(t);
    writeFile(project, PLAN);
    const identity = {
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test',
    };
    const { execGit } = shellProjection;
    const reads = [];
    t.mock.method(shellProjection, 'execGit', (args, opts) => {
      if (args[0] === 'log' || args[0] === 'show') reads.push(args);
      return execGit(args, { ...opts, env: { ...identity, ...opts?.env } });
    });
    const out = commitPlanFiles(resolveProjectContext(project.root), 'docs: plan', PLAN, [], { commitDocs: true, skipHooks: false });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.ok(reads.length > 0);
    for (const args of reads) assert.ok(args.includes('--no-show-signature'), args.join(' '));
  });

  // git reads these as a pattern, as the whole tree or as an option of a path. None of them names a file here.
  test('a plan name that is no file is not in a commit', (t) => {
    const project = gateFixture(t);
    commitPlanFile(project);
    const unheld = gateFixture(t, { runtime: 'claude', commit_docs: false });
    commitPlanFile(unheld);
    const inCommit = (from, name) => ok(from, ['query', 'git.commit-plan', 'docs: artifacts', '--plan', name]).plan_in_commit;
    for (const name of [':/', '*', ':!README.md', ':(top)README.md']) {
      refused(project, ['query', 'git.commit-plan', 'docs: artifacts', '--plan', name], 'plan_commit_failed');
      assert.equal(inCommit(unheld, name), false, name);
    }
    // A folder has commits, so it is answered, and is no plan that a commit holds.
    assert.deepEqual([inCommit(project, '.planning'), inCommit(unheld, '.planning')], [false, false]);
  });

  const noColon = process.platform === 'win32' && 'a Windows file name cannot hold a colon';

  test('a file whose name git reads as a pattern is committed by that name only', { skip: noColon }, (t) => {
    const project = gateFixture(t);
    writeFile(project, 'zz');
    writeFile(project, ':(top)zz');
    const out = ok(project, ['query', 'git.commit-plan', 'docs: artifacts', '--plan', ':(top)zz']);
    assert.deepEqual([out.committed, out.plan_in_commit], [true, true]);
    assert.deepEqual(committed(project), [':(top)zz']);
  });

  test('the commit of every change reads the planning folder by its name, not as a pattern', (t) => {
    const project = gateFixture(t);
    // The call is made in this process, which has no git identity of its own.
    gitIn(project, ['config', 'user.name', 't']);
    gitIn(project, ['config', 'user.email', 't@example.test']);
    writeFile(project, 'work.txt');
    const out = commitAllChanges(resolveProjectContext(project.root), 'feat: work', { commitDocs: false, planningPath: '*' });
    assert.equal(out.ok && out.value.committed, true, JSON.stringify(out));
  });

  // A tracked plan is committed although an ignore rule matches it, as in the release for a file pattern. A rule for
  // the whole planning folder does that only with an explicit commit_docs: without an explicit value it turns it off.
  const ignoreRules = [
    ['folder', '.planning/quick/\n', {}],
    ['file pattern', '*-PLAN.md\n', {}],
    ['planning folder, with commit_docs true,', '.planning/\n', { commit_docs: true }],
  ];
  for (const [rule, ignores, more] of ignoreRules) {
    for (const state of ['unchanged', 'changed', 'staged']) {
      test(`a tracked plan that an ignored ${rule} matches, ${state}: HEAD holds it after the call`, (t) => {
        const project = gateFixture(t, { runtime: 'claude', ...more });
        const first = headOf(project);
        commitPlanFile(project);
        fs.writeFileSync(path.join(project.root, '.git', 'info', 'exclude'), ignores);
        // Staged by the user, and not an artifact of the call.
        writeFile(project, 'own.txt');
        gitIn(project, ['add', 'own.txt']);
        const head = headOf(project);
        if (state !== 'unchanged') fs.appendFileSync(path.join(project.root, PLAN), 'changed\n');
        if (state === 'staged') gitIn(project, ['add', '-f', PLAN]);
        const out = commitPlan(project);
        const made = state !== 'unchanged';
        assert.deepEqual([out.committed, out.plan_parent, out.plan_in_commit], [made, made ? head : first, true]);
        if (made) assert.deepEqual(committed(project), [PLAN]);
        assert.equal(gitIn(project, ['diff', '--cached', '--name-only']), 'own.txt');
      });
    }

    test(`an untracked plan that an ignored ${rule} matches is left out`, (t) => {
      const project = gateFixture(t, { runtime: 'claude', ...more });
      fs.writeFileSync(path.join(project.root, '.git', 'info', 'exclude'), ignores);
      writeFile(project, PLAN);
      const head = headOf(project);
      notHeld(project);
      assert.equal(headOf(project), head);
    });
  }

  test('without an explicit value an ignored planning folder turns commit_docs off: a changed tracked plan is not committed', (t) => {
    const project = gateFixture(t);
    commitPlanFile(project);
    fs.writeFileSync(path.join(project.root, '.git', 'info', 'exclude'), '.planning/\n');
    fs.appendFileSync(path.join(project.root, PLAN), 'changed\n');
    notHeld(project);
  });

  test('any other failure of git add stays a refusal', (t) => {
    const project = gateFixture(t);
    writeFile(project, PLAN);
    fs.writeFileSync(path.join(project.root, '.git', 'index.lock'), '');
    refused(project, ['query', 'git.commit-plan', 'docs: artifacts', '--plan', PLAN], 'plan_commit_failed');
  });

  test('a pre-commit hook that fails stops the verb, unless workflow.worktree_skip_hooks is true (#2924)', (t) => {
    const withHook = (config) => {
      const project = gateFixture(t, config);
      const hooks = path.join(project.home, 'hooks');
      fs.mkdirSync(hooks);
      fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      gitIn(project, ['config', 'core.hooksPath', hooks.replaceAll('\\', '/')]);
      writeFile(project, PLAN);
      return project;
    };
    const strict = withHook({ runtime: 'claude' });
    const before = headOf(strict);
    refused(strict, ['query', 'git.commit-plan', 'docs: artifacts', '--plan', PLAN], 'plan_commit_failed');
    assert.equal(headOf(strict), before);

    const skipping = withHook({ runtime: 'claude', workflow: { worktree_skip_hooks: true } });
    assert.equal(commitPlan(skipping).committed, true);
  });
});

describe('#7888: the final commit of quick takes each file as one argument (#7474, #1783)', () => {
  test('--files with a space is committed; with commit_docs false nothing under .planning is staged', (t) => {
    for (const commitDocs of [true, false]) {
      const project = makeProject(t, { git: true, config: { commit_docs: commitDocs } });
      writeFile(project, PLAN);
      writeFile(project, '.planning/notes/a b.md');
      const before = headOf(project);
      ok(project, ['query', 'commit', 'docs: quick', '--files', PLAN, '.planning/notes/a b.md']);
      if (commitDocs) {
        assert.deepEqual(gitIn(project, ['show', '--name-only', '--format=', 'HEAD']).split('\n').sort(), ['.planning/notes/a b.md', PLAN]);
      } else {
        assert.equal(headOf(project), before);
        assert.equal(gitIn(project, ['diff', '--cached', '--name-only']), '');
      }
    }
  });
});

describe('#7888: the resume of quick (#6530)', () => {
  const TASKS = '---\ntype: quick\n---\n\n<tasks>\n<task type="auto">\n  <name>Fix it</name>\n  <action>Do it</action>\n</task>\n</tasks>\n';
  const SLUG_DIR = '260101-abc-fix-login';
  const taskFiles = (project, files) => {
    fs.mkdirSync(path.join(project.planning, 'quick', SLUG_DIR), { recursive: true });
    for (const [file, text] of Object.entries(files)) writeFile(project, `.planning/quick/${SLUG_DIR}/${file}`, text);
  };
  const resume = (project) => ok(project, ['query', 'init.quick', '--run', startRun(project, 'quick', 'resume fix-login')]);

  test('the stage follows what the task already has, and only its own plan is run', (t) => {
    for (const [name, files, stage] of [
      ['nothing', {}, 'unplanned'],
      ['its own plan', { '260101-abc-PLAN.md': TASKS }, 'execute'],
      ['a zero-byte plan', { '260101-abc-PLAN.md': '' }, 'unrunnable'],
      ['a plan with no task', { '260101-abc-PLAN.md': '# Plan\n' }, 'unrunnable'],
      ['a plan of another name', { 'a b-PLAN.md': TASKS }, 'unrunnable'],
      ['a summary and no row', { '260101-abc-PLAN.md': TASKS, '260101-abc-SUMMARY.md': '# S\n' }, 'record'],
    ]) {
      const project = makeProject(t);
      taskFiles(project, files);
      assert.equal(resume(project).resume_stage, stage, name);
    }
  });

  test('a task with a summary and its STATE.md row is done', (t) => {
    const project = makeProject(t);
    taskFiles(project, { '260101-abc-PLAN.md': TASKS, '260101-abc-SUMMARY.md': '# S\n' });
    ok(project, ['quick-tasks-append', '--task', 'fix login', '--quick-id', '260101-abc', '--slug', 'fix-login']);
    assert.equal(resume(project).resume_stage, 'done');
  });

  test('a title in the plan file does not become the description, and "resumed upload" is a new task', (t) => {
    const project = makeProject(t);
    taskFiles(project, { '260101-abc-PLAN.md': `---\ntitle: Fix $(touch pwned)\n---\n\n${TASKS}` });
    assert.equal(resume(project).description, 'fix-login');

    const fresh = ok(project, ['query', 'init.quick', '--run', startRun(project, 'quick', 'resumed upload')]);
    assert.equal(fresh.description, 'resumed upload');
    assert.ok(!fresh.resume_stage, fresh.resume_stage);
  });

  test('quick-tasks-append --require-branch writes nothing from another branch', (t) => {
    const project = makeProject(t, { git: true });
    const append = ['quick-tasks-append', '--task', 'fix login', '--require-branch', 'quick/fix-login'];
    const before = readState(project);
    refused(project, append, 'wrong_branch');
    assert.equal(readState(project), before);
    gitIn(project, ['checkout', '-q', '-b', 'quick/fix-login']);
    ok(project, append);
    assert.notEqual(readState(project), before);
  });
});

describe('#7888: quick_dir_rel is relative to the checkout, not to the project (#5085)', () => {
  test('a project in a folder of the repository', (t) => {
    const project = makeProject(t);
    gitIn(project, ['init', '-q', '-b', 'main'], project.root);
    const inner = path.join(project.root, 'app');
    fs.mkdirSync(path.join(inner, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(inner, '.planning', 'ROADMAP.md'), '# Roadmap\n');
    const options = { cwd: inner };
    const run = startRun(project, 'quick', 'Fix it', [], options);
    const init = ok(project, ['query', 'init.quick', '--run', run], options);
    assert.ok(init.quick_dir_rel.startsWith('app/.planning/quick/'), init.quick_dir_rel);
  });
});

const initOfRun = (project, text) => ['query', 'init.quick', '--run', startRun(project, 'quick', text)];

describe('#7888: init.quick refuses a name that a later call cannot use', () => {
  // An option, a quote, and a name that git refuses as a branch.
  for (const template of ['-x{slug}', 'quick/"{slug}', 'quick/..{num}']) {
    test(`git.quick_branch_template ${template} is refused, and no task folder is made`, (t) => {
      const project = makeProject(t, { git: true, config: { git: { quick_branch_template: template } } });
      const { error } = refused(project, initOfRun(project, 'Fix it'), 'usage');
      assert.ok(error.message.includes('git.quick_branch_template'), error.message);
      assert.deepEqual(quickDirs(project), []);
    });
  }

  test('without a ROADMAP.md the run makes no task folder, records no name and says so', (t) => {
    const project = makeProject(t);
    fs.unlinkSync(path.join(project.planning, 'ROADMAP.md'));
    const run = startRun(project, 'quick', 'Fix it');
    const init = ok(project, ['query', 'init.quick', '--run', run]);
    assert.equal(init.roadmap_exists, false);
    assert.deepEqual(quickDirs(project), []);
    refused(project, ['run', 'get', 'task_dir_name', '--run', run]);
  });

  test('without a ROADMAP.md a template with no usable name is refused all the same', (t) => {
    const project = makeProject(t, { config: { git: { quick_branch_template: '-x{slug}' } } });
    fs.unlinkSync(path.join(project.planning, 'ROADMAP.md'));
    const { error } = refused(project, initOfRun(project, 'Fix it'), 'usage');
    assert.ok(error.message.includes('git.quick_branch_template'), error.message);
    assert.deepEqual(quickDirs(project), []);
  });

  test('a status lookup of a task answers although git.quick_branch_template gives no usable name', (t) => {
    const project = makeProject(t, { git: true, config: { git: { quick_branch_template: '-x{slug}' } } });
    fs.mkdirSync(path.join(project.planning, 'quick', '260101-abc-my-task'), { recursive: true });
    const run = startRun(project, 'quick', 'status my-task');
    const init = ok(project, ['query', 'init.quick', '--resume', 'my-task', '--run', run]);
    assert.deepEqual([init.quick_id, init.branch_name], ['260101-abc', null]);
    refused(project, ['run', 'get', 'task_dir_name', '--run', run]);
    // A run that resumes the task makes the branch, so it is refused.
    refused(project, ['query', 'init.quick', '--run', startRun(project, 'quick', 'resume my-task')], 'usage');
  });

  // #7976: a template that shell text cannot carry is refused where a call makes a name from it, and nowhere else.
  const UNSAFE_TEMPLATE = 'quick/$USER-{slug}';

  for (const [kind, template] of [['with', 'quick/{slug}'], ['without', null]]) {
    test(`a run that goes on ${kind} a branch answers although the template became unusable`, (t) => {
      const project = makeProject(t, { git: true, config: { git: { quick_branch_template: template } } });
      const init = initOfRun(project, 'Fix it');
      const { branch_name: branch } = ok(project, init);
      assert.equal(branch, template === null ? null : 'quick/fix-it');
      writeConfig(project, { git: { quick_branch_template: UNSAFE_TEMPLATE } });
      assert.equal(ok(project, init).branch_name, branch);
    });
  }

  test('a status lookup of a task answers with an unsafe template, and prints no name', (t) => {
    const project = makeProject(t, { git: true, config: { git: { quick_branch_template: UNSAFE_TEMPLATE } } });
    fs.mkdirSync(path.join(project.planning, 'quick', '260101-abc-my-task'), { recursive: true });
    const run = startRun(project, 'quick', 'status my-task');
    const init = ok(project, ['query', 'init.quick', '--resume', 'my-task', '--run', run]);
    assert.deepEqual([init.quick_id, init.branch_name], ['260101-abc', null]);
  });

  test('a new task with an unsafe template is refused, and no task folder is made', (t) => {
    const project = makeProject(t, { git: true, config: { git: { quick_branch_template: UNSAFE_TEMPLATE } } });
    const { error } = refused(project, initOfRun(project, 'Fix it'), 'usage');
    assert.ok(error.message.includes('git.quick_branch_template'), error.message);
    assert.deepEqual(quickDirs(project), []);
  });

  // `core.worktree` makes GSD ask git for the top, and git prints one path on a line.
  test('a line break in the path of the repository does not make a good branch name unusable',
    { skip: process.platform === 'win32' ? 'a Windows folder name cannot hold a line break' : false }, (t) => {
      const made = makeProject(t, { git: true, config: { git: { quick_branch_template: 'quick/{slug}' } } });
      const parent = createTempDir('gsd-7888-lines-');
      t.after(() => cleanup(parent));
      const root = path.join(parent, 'a\nb');
      fs.renameSync(made.root, root);
      gitIn({ ...made, root }, ['config', 'core.worktree', root]);
      const project = { ...made, root, planning: path.join(root, '.planning') };
      assert.equal(ok(project, initOfRun(project, 'Fix it')).branch_name, 'quick/fix-it');
      gitIn(project, ['branch', 'quick/fix-it']);
      // The top is read whole, so the git verbs work there too.
      assert.equal(ok(project, ['query', 'git.work-branch', 'quick/fix-it']).branch, 'quick/fix-it');
    });

  // The name check needs no repository, so a project folder that git cannot read does not make a name unusable.
  test('a broken .git file in the project folder does not make a good branch name unusable', (t) => {
    const project = makeProject(t, { config: { planning: { sub_repos: ['web'] }, git: { quick_branch_template: 'quick/{slug}' } } });
    fs.writeFileSync(path.join(project.root, '.git'), 'gitdir: /nonexistent/x\n');
    const web = path.join(project.root, 'web');
    fs.mkdirSync(web);
    for (const args of [['init', '-q', '-b', 'main'], ['commit', '-q', '--allow-empty', '-m', 'seed'], ['branch', 'quick/a']]) {
      gitIn(project, args, web);
    }
    assert.equal(ok(project, ['query', 'git.work-branch', 'quick/a'], { cwd: web }).branch, 'quick/a');
    assert.equal(ok(project, initOfRun(project, 'Fix it')).branch_name, 'quick/fix-it');
  });

  test('a typed branch name with --run is not told to start a new run', (t) => {
    const project = makeProject(t, { git: true, config: { git: { quick_branch_template: 'quick/{slug}' } } });
    const run = startRun(project, 'quick', 'Fix it');
    ok(project, ['query', 'init.quick', '--run', run]);
    const { error } = refused(project, ['query', 'git.work-branch', 'quick/a$b', '--run', run], 'usage');
    assert.match(error.message, /Give a different branch name\./);
  });

  // #7976: the verb checks a recorded name too; a run can hold one from an earlier version.
  for (const branch of ['quick/a$b', 'quick/a`b', 'quick/a\\b', 'quick/a\u0000b']) {
    test(`git.work-branch refuses the recorded name ${JSON.stringify(branch)} with a new run as the way out`, (t) => {
      const project = makeProject(t, { git: true, config: { git: { quick_branch_template: 'quick/{slug}' } } });
      const run = startRun(project, 'quick', 'Fix it');
      ok(project, ['query', 'init.quick', '--run', run]);
      const file = path.join(project.planning, 'runs', `${run}.json`);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      record.steps.branch_name = branch;
      fs.writeFileSync(file, JSON.stringify(record));
      const { error } = refused(project, ['query', 'git.work-branch', '@run:branch_name', '--run', run], 'usage');
      assert.match(error.message, /must not contain .* Start a new run\./);
      assert.equal(gitIn(project, ['branch', '--show-current']), 'main');
    });
  }

  test('the refusal of a branch template shows its control characters escaped', (t) => {
    const marks = '\u009b\u202e';
    const project = makeProject(t, { git: true, config: { git: { quick_branch_template: `quick/..${marks}{num}` } } });
    const { error } = refused(project, initOfRun(project, 'Fix it'), 'usage');
    assert.ok(error.message.includes('git.quick_branch_template'), error.message);
    for (const mark of marks) assert.ok(!error.message.includes(mark), JSON.stringify(error.message));
  });

  test('the refusal of JSON that does not parse shows its control characters escaped', (t) => {
    const marks = '\u009b\u202e';
    const project = makeProject(t);
    const { error } = refused(project, ['query', 'quick-batch.update', '--batch', 'b', '--updates', marks], 'usage');
    assert.ok(error.message.includes('not valid JSON'), error.message);
    for (const mark of marks) assert.ok(!error.message.includes(mark), JSON.stringify(error.message));
  });

  test('each refusal of quick-batch shows the control characters of an argument escaped', (t) => {
    const marks = '\u009b\u202e';
    const project = makeProject(t);
    for (const args of [
      ['quick-batch', `no-such-verb${marks}`],
      ['quick-batch', 'item', '--batch', 'b', '--quick-id', marks],
      ['quick-batch', 'resume', `--no-such-flag${marks}`],
    ]) {
      const { error } = refused(project, args);
      for (const mark of marks) assert.ok(!error.message.includes(mark), JSON.stringify(error.message));
    }
  });

  test('no verb that takes --run shows the control characters of a run id', (t) => {
    const marks = '\u001b\u009b\u202e';
    const project = makeProject(t);
    const id = `r${marks}`;
    for (const args of [
      ['run', 'start', 'quick-batch', '--run', id],
      ['run', 'get', 'task_text', '--run', id],
      ['run', 'set', '--run', id, '--key', 'task_text', '--value', 'x'],
      ['run', 'resume-command', '--run', id],
      ['run', 'end', '--run', id],
      ['init', 'quick-batch', '--run', id],
      ['query', 'init.quick', '--run', id],
      ['quick-batch', 'item', '--run', id, '--quick-id', 'q'],
      ['quick-batch', 'update', '--run', id, '--record-head'],
      ['check', 'dispatch-gate', '--run', id],
      ['quick-tasks-log', '--run', id],
      ['state', 'load', '--run', id, '@run:task_text'],
    ]) {
      for (const json of [[], ['--json-errors']]) {
        const result = runGsdTools([...json, ...args], project.root, homeSandboxEnv(project.home));
        assert.equal(result.success, false, args.join(' '));
        for (const mark of marks) assert.ok(!String(result.error).includes(mark), `${args.join(' ')}: ${JSON.stringify(result.error)}`);
      }
    }
  });

  test('a template that gives a branch name is used', (t) => {
    const project = makeProject(t, { git: true, config: { git: { quick_branch_template: 'quick/{num}-{slug}' } } });
    const init = ok(project, initOfRun(project, 'Fix it'));
    assert.equal(init.branch_name, `quick/${init.quick_id}-fix-it`);
  });

  const submodule = (entry) => `[submodule "a"]\n\tpath = ${entry}\n\turl = ../a\n`;

  test('a submodule path with a "$" is refused with the path, and no task folder is made or recorded', (t) => {
    const project = makeProject(t, { git: true });
    writeFile(project, '.gitmodules', submodule('libs/a$b'));
    const run = startRun(project, 'quick', 'Fix it');
    const { error } = refused(project, ['query', 'init.quick', '--run', run], 'usage');
    assert.ok(error.message.includes('libs/a$b'), error.message);
    assert.deepEqual(quickDirs(project), []);
    // `task_dir` is derived from the stored task_dir_name.
    assert.equal(ok(project, ['run', 'get', '--run', run]).derived.task_dir, undefined);
  });

  test('a template that changes during a run does not move its branch', (t) => {
    const project = makeProject(t, { git: true, config: { git: { quick_branch_template: 'quick/{num}-{slug}' } } });
    const run = startRun(project, 'quick', 'Fix it');
    const init = ['query', 'init.quick', '--run', run];
    const { branch_name: branch } = ok(project, init);
    // The branch is there already, so git.work-branch switches to it and needs no remote.
    gitIn(project, ['branch', branch]);
    writeConfig(project, { git: { quick_branch_template: 'other/{slug}' } });
    ok(project, ['query', 'git.work-branch', '@run:branch_name', '--run', run]);
    assert.equal(gitIn(project, ['branch', '--show-current']), branch);
    assert.equal(ok(project, init).branch_name, branch);
  });

  test('a run without init.quick has no branch_name', (t) => {
    const project = makeProject(t, { git: true, config: { git: { quick_branch_template: 'quick/{slug}' } } });
    const run = startRun(project, 'quick', 'Fix it');
    refused(project, ['query', 'git.work-branch', '@run:branch_name', '--run', run], 'unknown_run_key');
    assert.equal(gitIn(project, ['branch', '--show-current']), 'main');
  });

  test('a stored branch name that is not usable is named, with a new run as the way out', (t) => {
    const project = makeProject(t, { git: true, config: { git: { quick_branch_template: 'quick/{slug}' } } });
    const run = startRun(project, 'quick', 'Fix it');
    const init = ['query', 'init.quick', '--run', run];
    ok(project, init);
    const file = path.join(project.planning, 'runs', `${run}.json`);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.steps.branch_name = 'quick/..bad';
    fs.writeFileSync(file, JSON.stringify(record));
    const { error } = refused(project, init, 'usage');
    assert.ok(error.message.includes('quick/..bad'), error.message);
    assert.ok(error.message.includes('Start a new run'), error.message);
    assert.ok(!error.message.includes('quick_branch_template'), error.message);
  });

  test('a plain submodule path is listed', (t) => {
    const project = makeProject(t, { git: true });
    writeFile(project, '.gitmodules', submodule('libs/plain'));
    assert.deepEqual(ok(project, initOfRun(project, 'Fix it')).submodule_paths, ['libs/plain']);
  });
});

describe('#7888: quick-tasks-append reports the commit of the row', () => {
  test('a new row and a row that is there both answer with the commit of HEAD', (t) => {
    const project = makeProject(t, { git: true });
    const head = gitIn(project, ['rev-parse', '--short', 'HEAD']);
    const append = ['quick-tasks-append', '--quick-id', '260101-ab1', '--slug', 'fix-it', '--task', 'fix it'];
    assert.equal(ok(project, append).commit, head);
    const again = ok(project, append);
    assert.deepEqual([again.skipped, again.commit], [true, head]);
  });
});

describe('#7888: a task whose description has no slug letters', () => {
  test('gets the folder <id>-quick, and a second call gives the same task', (t) => {
    const project = makeProject(t);
    const call = initOfRun(project, '修复登录');
    const first = ok(project, call);
    assert.deepEqual(quickDirs(project), [`${first.quick_id}-quick`]);
    const second = ok(project, call);
    assert.deepEqual([second.quick_id, second.task_dir], [first.quick_id, first.task_dir]);
    assert.ok(first.task_dir.endsWith(`/${first.quick_id}-quick`), first.task_dir);
  });
});

describe('#7888: check dispatch-gate and a record that the guards do not get', () => {
  test('a phase record that is not saved blocks, and the plain query keeps its answer', (t) => {
    const project = gateFixture(t);
    // A file in the place of the folder of the records of each phase.
    writeFile(project, '.gsd/dispatch-isolation', 'x\n');
    const verdict = gate(project, ['--phase', '7']);
    assert.deepEqual([verdict.block, verdict.reason, verdict.isolation], [true, 'record_not_written', 'none'], JSON.stringify(verdict));
    assert.equal(ok(project, ['query', 'dispatch-isolation', '--raw', '--phase', '7']), 'harness-worktree');
  });
});

describe('#7888: a line break in the path of the project cuts the top level that git reports', () => {
  const skip = process.platform === 'win32' && 'Windows cannot create a file name with a line break';

  /**
   * A project with a listed sub-repo `web` whose path holds a line break, and what is at the path cut there: nothing,
   * a plain folder, or a repository of another owner. With `end` "/" the cut path is the folder that holds the
   * project. `GIT_CEILING_DIRECTORIES` makes the resolver ask git, which prints one path on a line.
   */
  function cutFixture(t, kind, end = '') {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-cut-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const cut = path.join(holder, 'cut');
    const root = `${cut}${end}\nr`;
    const project = { root, home, planning: path.join(root, '.planning') };
    const init = (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      gitIn(project, ['init', '-q', '-b', 'main'], dir);
      gitIn(project, ['config', 'commit.gpgsign', 'false'], dir);
      gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'seed'], dir);
    };
    if (kind !== 'absent') fs.mkdirSync(cut, { recursive: true });
    if (kind === 'repository') {
      init(cut);
      gitIn(project, ['branch', 'quick/a'], cut);
      // Not empty, so that an amend could rewrite it.
      fs.writeFileSync(path.join(cut, 'theirs.txt'), 'theirs\n');
      gitIn(project, ['add', 'theirs.txt'], cut);
      gitIn(project, ['commit', '-q', '-m', 'theirs'], cut);
    }
    if (kind !== 'absent') fs.writeFileSync(path.join(cut, 'x.txt'), 'untracked\n');
    init(root);
    const web = path.join(root, 'web');
    init(web);
    for (const dir of [root, web]) gitIn(project, ['branch', 'quick/a'], dir);
    fs.mkdirSync(project.planning);
    writeConfig(project, { planning: { sub_repos: ['web'] } });
    fs.writeFileSync(path.join(project.planning, 'STATE.md'), STATE);
    fs.writeFileSync(path.join(root, 'x.txt'), 'mine\n');
    const env = { GIT_CEILING_DIRECTORIES: path.join(holder, 'no-such') };
    /** Everything of the cut path that is not the project. */
    const theirs = () => {
      if (kind === 'absent') return fs.existsSync(cut);
      const files = Object.entries(snapshot(cut)).filter(([file]) => !file.startsWith('\nr'));
      if (kind !== 'repository') return files;
      return [files, ...[['symbolic-ref', 'HEAD'], ['for-each-ref'], ['ls-files', '-s'], ['worktree', 'list', '--porcelain']]
        .map((args) => gitIn(project, args, cut))];
    };
    return { project, holder, web, cut, env, theirs };
  }

  /** A call of `gsd_exec`, which runs the verbs that write a git hook or a settings file. */
  const exec = (project, env, args) => runNode([path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-exec.cjs'), ...args],
    { cwd: project.root, env: { ...process.env, ...homeSandboxEnv(project.home), ...env } });
  /** The worktree that `worktree create` is asked for, beside the project: `gsd_run` writes nowhere farther off. */
  const create = (project, holder) => ['worktree', 'create', '--manifest', '.planning/m.json', '--agent-id', 'a1',
    '--path', path.join(holder, 'agent'), '--branch', 'worktree-agent-a1', '--base', gitIn(project, ['rev-parse', 'HEAD']), '--root', holder];
  const answerOf = (call, result) => `${call.join(' ')}: ${result.output}`;

  const layouts = [['absent', ''], ['plain folder', ''], ['repository', ''], ['plain folder', '/'], ['repository', '/']];
  const calls = [
    ['query', 'git.work-branch', 'quick/a'],
    ['query', 'git.commit-changes', 'msg'],
    ['query', 'git.commit-plan', 'msg', '--plan', '.planning/STATE.md'],
    ['query', 'commit', 'msg', '--files', '.planning/STATE.md'],
    ['query', 'commit', 'msg'],
    ['query', 'commit', 'msg', '--amend'],
  ];
  for (const [kind, end] of layouts) {
    const where = end === '' ? 'beside the project' : 'around the project';
    test(`the git verbs work on their own repository, and nothing is written at a cut path ${where}: ${kind}`, { skip }, (t) => {
      const { project, web, env, theirs } = cutFixture(t, kind, end);
      const before = theirs();
      for (const call of calls) {
        fs.appendFileSync(path.join(project.planning, 'STATE.md'), 'x\n');
        const result = cli(project, call, { env });
        assert.equal(result.exitCode, 0, answerOf(call, result));
      }
      for (const call of calls.slice(0, 2)) {
        const result = cli(project, call, { env, cwd: web });
        assert.equal(result.exitCode, 0, answerOf(call, result));
      }
      assert.equal(gitIn(project, ['symbolic-ref', '--short', 'HEAD']), 'quick/a');
      assert.deepEqual(theirs(), before);
    });

    test(`the worktree verbs work on their own repository, and nothing is written at a cut path ${where}: ${kind}`, { skip }, (t) => {
      const { project, holder, env, theirs } = cutFixture(t, kind, end);
      fs.writeFileSync(path.join(project.planning, 'm.json'), '{"worktrees":[]}');
      const before = theirs();
      const empty = cli(project, ['worktree', 'cleanup-wave', '--manifest', '.planning/m.json'], { env });
      assert.equal(empty.json?.plan?.reason, 'empty_manifest', empty.output);
      for (const call of [create(project, holder), ['worktree', 'reap-orphans']]) {
        const result = cli(project, call, { env });
        assert.equal(result.json?.ok, true, answerOf(call, result));
      }
      const set = exec(project, env, ['worktree', 'set-baseref']);
      assert.equal(set.exitCode, 0, `${set.stdout}\n${set.stderr}`);
      assert.equal(fs.existsSync(path.join(project.root, '.claude', 'settings.local.json')), true);
      assert.deepEqual(theirs(), before);
    });

    test(`the commit guard verbs work on their own repository, not at a cut path ${where}: ${kind}`, { skip }, (t) => {
      const { project, cut, env, theirs } = cutFixture(t, kind, end);
      writeConfig(project, { commit_docs: false });
      gitIn(project, ['add', '-f', '.planning/STATE.md']);
      const before = theirs();
      const theirHook = path.join(cut, '.git', 'hooks', 'pre-commit');
      const ownHook = path.join(project.root, '.git', 'hooks', 'pre-commit');
      const checked = cli(project, ['query', 'check-commit'], { env });
      assert.match(checked.output, /commit_docs is false/, checked.output);
      const enabled = exec(project, env, ['query', 'commit-docs-guard', 'enable']);
      assert.equal(fs.existsSync(ownHook), true, `${enabled.stdout}\n${enabled.stderr}`);
      assert.equal(fs.existsSync(theirHook), false);
      const disabled = exec(project, env, ['query', 'commit-docs-guard', 'disable']);
      assert.equal(fs.existsSync(ownHook), false, `${disabled.stdout}\n${disabled.stderr}`);
      assert.deepEqual(theirs(), before);
    });
  }

  /** The `.planning` folder of `dir`, without git: in a worktree of a bare repository `git init` would end its bareness. */
  const writePlanning = (dir) => {
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{"commit_docs":false}');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), STATE);
  };
  const assertBare = (project, bare) => assert.match(gitIn(project, ['worktree', 'list', '--porcelain'], bare), /^bare$/m);

  /** A project with a `.planning` folder at `dir`, in a repository of its own when `dir` has none. */
  const planned = (project, dir) => {
    gitIn(project, ['init', '-q', '-b', 'main'], dir);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'seed'], dir);
    fs.mkdirSync(path.join(dir, '.planning'));
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{"commit_docs":false}');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), STATE);
  };

  /** A folder with a `git` that has no `-z` for `worktree list`, as before git 2.36, for the front of `PATH`. */
  const oldGit = (holder) => {
    const dir = path.join(holder, 'old-git');
    // One row can ask for it more than once.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\n'
      + 'if [ "$1 $2" = "worktree list" ]; then for a in "$@"; do [ "$a" = -z ] && exit 129; done; fi\n'
      + `PATH='${process.env.PATH}'\nexport PATH\nexec git "$@"\n`, { mode: 0o755 });
    return `${dir}${path.delimiter}${process.env.PATH}`;
  };
  const GITS = ['git with -z', 'git before 2.36'];
  const envOf = (holder, git) => ({
    GIT_CEILING_DIRECTORIES: path.join(holder, 'no-such'),
    ...(git === GITS[1] ? { PATH: oldGit(holder) } : {}),
  });

  /** A holder with a project of another owner at `cut`, and a way to make folders beside it. */
  function besideForeign(t) {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-cut-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const cut = path.join(holder, 'cut');
    const project = { root: cut, home, planning: path.join(cut, '.planning') };
    fs.mkdirSync(cut);
    planned(project, cut);
    return { holder, home, cut, project };
  }

  const FORMS = ['cut\nr', 'cut\n\nr', 'cut\nHEAD x', 'cut\nlocked'];
  for (const git of GITS) {
    for (const form of FORMS) {
      for (const first of ['main checkout', 'first worktree of a bare repository']) {
        test(`nothing is written into the project at the cut path of a ${first} ${JSON.stringify(form)}, ${git}`, { skip }, (t) => {
          const { holder, home, cut } = besideForeign(t);
          const own = path.join(holder, form);
          const linked = path.join(holder, 'zz');
          const project = { root: linked, home, planning: path.join(linked, '.planning') };
          if (first === 'main checkout') {
            fs.mkdirSync(own);
            planned(project, own);
            gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], own);
          } else {
            const seed = path.join(holder, 'seed');
            const bare = path.join(holder, 'bare.git');
            fs.mkdirSync(seed);
            planned(project, seed);
            gitIn(project, ['clone', '-q', '--bare', seed, bare], holder);
            gitIn(project, ['worktree', 'add', '-q', own, '-b', 'one'], bare);
            writePlanning(own);
            gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], bare);
            assertBare(project, bare);
          }
          fs.writeFileSync(path.join(linked, 'm.json'), '{"worktrees":[]}');
          const env = envOf(holder, git);
          const before = snapshot(path.join(cut, '.planning'));
          cli(project, ['query', 'state.update', 'Status', 'Executing'], { env });
          ok(project, ['query', 'config-set', 'commit_docs', 'true'], { env });
          startRun(project, 'quick', 'probe', [], { env });
          const made = cli(project, ['worktree', 'create', '--manifest', path.join(linked, 'm.json'), '--agent-id', 'a1',
            '--path', path.join(holder, 'agent'), '--branch', 'worktree-agent-a1', '--base', gitIn(project, ['rev-parse', 'HEAD']),
            '--root', holder], { env });
          assert.equal(made.json?.ok, true, made.output);
          assert.deepEqual(snapshot(path.join(cut, '.planning')), before);
          assert.equal(fs.existsSync(path.join(cut, '.planning', 'runs')), false);
          // With `-z` the own project is found; an older git leaves the call in its worktree.
          const written = git === GITS[0] ? own : linked;
          assert.equal(JSON.parse(fs.readFileSync(path.join(written, '.planning', 'config.json'), 'utf8')).commit_docs, true);
        });
      }

      test(`the runs of the project at the cut path of a linked worktree ${JSON.stringify(form)} are not listed, ${git}`, { skip }, (t) => {
        const { holder, home, project: foreign } = besideForeign(t);
        const main = path.join(holder, 'main');
        const project = { root: main, home, planning: path.join(main, '.planning') };
        fs.mkdirSync(main);
        planned(project, main);
        gitIn(project, ['worktree', 'add', '-q', path.join(holder, form), '-b', 'side'], main);
        const theirRun = startRun(foreign, 'quick', 'theirs');
        const listed = cli(project, ['run', 'list'], { env: envOf(holder, git) });
        assert.equal(listed.exitCode, 0, listed.output);
        assert.equal(listed.output.includes(theirRun), false, listed.output);
      });
    }

    test(`a gone worktree stays named and the first linked one is not dropped, ${git}`, { skip }, (t) => {
      const { holder, home } = besideForeign(t);
      const main = path.join(holder, 'cut\nr');
      const [linked, gone] = ['lw', 'zz'].map((name) => path.join(holder, name));
      const project = { root: main, home, planning: path.join(main, '.planning') };
      fs.mkdirSync(main);
      planned(project, main);
      for (const [dir, branch] of [[linked, 'one'], [gone, 'two']]) gitIn(project, ['worktree', 'add', '-q', dir, '-b', branch], main);
      cleanup(gone);
      const saved = process.env.PATH;
      t.after(() => { process.env.PATH = saved; });
      process.env.PATH = envOf(holder, git).PATH ?? saved;
      assert.deepEqual(listLinkedWorktreePaths(main).paths, [linked, gone]);
    });
  }

  for (const git of GITS) {
    test(`the runs of a linked worktree of a project with a line break in its path are listed, ${git}`, { skip }, (t) => {
      const { holder, home } = besideForeign(t);
      const main = path.join(holder, 'cut\nr');
      const linked = path.join(holder, 'lw');
      const project = { root: main, home, planning: path.join(main, '.planning') };
      fs.mkdirSync(main);
      planned(project, main);
      gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], main);
      writePlanning(linked);
      const run = startRun({ root: linked, home, planning: path.join(linked, '.planning') }, 'quick', 'mine');
      const listed = cli(project, ['run', 'list'], { env: envOf(holder, git) });
      assert.equal(listed.exitCode, 0, listed.output);
      assert.equal(listed.output.includes(run), true, listed.output);
    });
  }

  // A registered path, and what its folder holds now. Only a folder of the own repository is read or written (#7888).
  const STATES = ['intact', 'half removed', 'replaced by another repository', 'replaced by a clone of the project',
    'replaced by a plain folder with .planning', 'gone'];
  const turnInto = (project, state, dir, source) => {
    if (state === 'intact') return;
    if (state === 'half removed') { cleanup(path.join(dir, '.git')); return; }
    cleanup(dir);
    if (state === 'gone') return;
    if (state === 'replaced by a clone of the project') gitIn(project, ['clone', '-q', source, dir], path.dirname(dir));
    else fs.mkdirSync(dir);
    if (state === 'replaced by another repository') gitIn(project, ['init', '-q', '-b', 'main'], dir);
  };
  const filesOf = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort()
    .filter((name) => fs.statSync(path.join(dir, name)).isFile())
    .map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
  /** `repoRoot` from `shell` by the own reader, by git and by git before 2.36. */
  const repoRoots = (t, holder, shell) => {
    const saved = { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES };
    const restore = () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    t.after(restore);
    const old = envOf(holder, GITS[1]);
    return [['own reader', {}], ['git', { GIT_CEILING_DIRECTORIES: old.GIT_CEILING_DIRECTORIES }], [GITS[1], old]]
      .map(([reader, env]) => {
        restore();
        Object.assign(process.env, env);
        const root = resolveProjectContext(shell).repoRoot;
        restore();
        return [reader, root];
      });
  };
  /** A bare repository with the worktrees `old`, made by `add`, and `zz`, which holds no `.planning`. */
  function bareLayout(t, add) {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-state-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const project = { root: holder, home, planning: path.join(holder, '.planning') };
    const seed = path.join(holder, 'seed');
    const bare = path.join(holder, 'bare.git');
    const shell = path.join(holder, 'zz');
    fs.mkdirSync(seed);
    planned(project, seed);
    gitIn(project, ['clone', '-q', '--bare', seed, bare], holder);
    const first = add(project, holder, bare);
    gitIn(project, ['worktree', 'add', '-q', shell, '-b', 'side'], bare);
    assertBare(project, bare);
    return { holder, home, project, bare, first, shell };
  }
  const plainAdd = (project, holder, bare) => {
    const first = path.join(holder, 'old');
    gitIn(project, ['worktree', 'add', '-q', first, '-b', 'one'], bare);
    writePlanning(first);
    return first;
  };

  for (const state of STATES) {
    test(`the project root is the first worktree of a bare repository only while it is the own one: ${state}`, { skip }, (t) => {
      const { holder, project, bare, first, shell } = bareLayout(t, plainAdd);
      turnInto(project, state, first, bare);
      if (state !== 'intact' && fs.existsSync(first)) writePlanning(first);
      const want = state === 'intact' ? first : shell;
      for (const [reader, root] of repoRoots(t, holder, shell)) assert.equal(root, want, reader);
      // A first worktree that is gone, or holds something else, is not a failed answer of git.
      const { provenance } = resolveProjectContext(shell);
      assert.deepEqual([provenance.reason, provenance.degraded, [...provenance.warnings]],
        [state === 'intact' ? 'ok' : 'bare_main_worktree', false, []]);
    });

    for (const git of GITS) {
      test(`a linked worktree gives runs and phase numbers only while it is the own one: ${state}, ${git}`, { skip }, (t) => {
        const holder = fs.realpathSync.native(createTempDir('gsd-7888-state-'));
        const home = createTempDir('gsd-7888-home-');
        t.after(() => { cleanup(holder); cleanup(home); });
        const main = path.join(holder, 'main');
        const linked = path.join(holder, 'lw');
        const project = { root: main, home, planning: path.join(main, '.planning') };
        fs.mkdirSync(main);
        planned(project, main);
        fs.writeFileSync(path.join(project.planning, 'ROADMAP.md'), '# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n');
        gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], main);
        turnInto(project, state, linked, main);
        const env = envOf(holder, git);
        const theirs = { root: linked, home, planning: path.join(linked, '.planning') };
        let run = null;
        if (fs.existsSync(linked)) {
          writePlanning(linked);
          run = startRun(theirs, 'quick', 'theirs');
          fs.mkdirSync(path.join(theirs.planning, 'phases', '07-theirs'), { recursive: true });
        }
        const before = run === null ? null : filesOf(theirs.planning);
        const listed = cli(project, ['run', 'list'], { env });
        assert.equal(listed.exitCode, 0, listed.output);
        if (run !== null) assert.equal(listed.output.includes(run), state === 'intact', listed.output);
        if (run !== null && state !== 'intact') {
          cli(project, ['query', 'init.quick', '--run', run], { env });
          assert.deepEqual(filesOf(theirs.planning), before);
        }
        const added = ok(project, ['phase', 'add', 'Add auth'], { env });
        assert.equal(added.phase_number, state === 'intact' ? 8 : 2, JSON.stringify(added));
      });
    }
  }

  for (const state of ['gone', 'replaced by a plain folder with .planning']) {
    test(`a commit of a path in another worktree is refused when the first worktree is ${state}`, { skip }, (t) => {
      const { holder, project, bare, first, shell } = bareLayout(t, plainAdd);
      const third = path.join(holder, 'third');
      gitIn(project, ['worktree', 'add', '-q', third, '-b', 'three'], bare);
      fs.writeFileSync(path.join(third, 'a.txt'), 'a\n');
      turnInto(project, state, first, bare);
      const refused = cli({ ...project, root: shell }, ['query', 'commit', 'm', '--files', '../third/a.txt']);
      assert.match(refused.output, /outside the worktree/);
    });
  }

  test('the MCP server takes a call in a worktree without .planning when the first worktree is gone', { skip }, (t) => {
    const { project, bare, first, shell } = bareLayout(t, plainAdd);
    turnInto(project, 'gone', first, bare);
    const { handleMessage } = require('../gsd-core/bin/lib/mcp-server.cjs');
    const params = { name: 'gsd_invoke_command', arguments: { family: 'generate-slug', args: ['Add auth'] } };
    const { result } = handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, { cwd: shell });
    assert.notEqual(result.isError, true, result.content[0].text);
    assert.match(result.content[0].text, /add-auth/);
  });

  test('a run of another project beside a linked worktree is neither listed nor rewritten', { skip }, (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-beside-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const workspace = path.join(holder, 'holder');
    const app = path.join(workspace, 'app');
    const other = path.join(holder, 'other');
    const linked = path.join(other, 'wt');
    const project = { root: app, home, planning: path.join(workspace, '.planning') };
    fs.mkdirSync(app, { recursive: true });
    writePlanning(workspace);
    fs.writeFileSync(path.join(project.planning, 'config.json'), '{"commit_docs":false,"planning":{"sub_repos":["app"]}}');
    gitIn(project, ['init', '-q', '-b', 'main'], app);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'seed'], app);
    gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], app);
    writePlanning(other);
    const theirs = startRun({ root: other, home, planning: path.join(other, '.planning') }, 'quick', 'theirs');
    const before = filesOf(path.join(other, '.planning'));

    const listed = cli(project, ['run', 'list']);
    assert.equal(listed.exitCode, 0, listed.output);
    assert.equal(listed.output.includes(theirs), false, listed.output);
    cli(project, ['query', 'init.quick', '--run', theirs]);
    assert.deepEqual(filesOf(path.join(other, '.planning')), before);
  });

  test('a linked worktree lists the run of the main checkout, and a main checkout named through a link lists the run of the linked one', { skip }, (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-guard-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const main = path.join(holder, 'main');
    const linked = path.join(holder, 'lw');
    const alias = path.join(holder, 'alias');
    const project = { root: main, home, planning: path.join(main, '.planning') };
    const inLinked = { root: linked, home, planning: path.join(linked, '.planning') };
    fs.mkdirSync(main);
    planned(project, main);
    gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], main);
    writePlanning(linked);
    const ofMain = startRun(project, 'quick', 'mine');
    const ofLinked = startRun(inLinked, 'quick', 'other');
    assert.equal(cli(inLinked, ['run', 'list']).output.includes(ofMain), true);
    fs.symlinkSync(main, alias, 'junction');
    assert.equal(cli({ ...project, root: alias }, ['run', 'list']).output.includes(ofLinked), true);
  });

  test('init.quick in "p " beside "p" reads no submodule of "p"', { skip }, (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-space-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const [neighbour, own] = ['p', 'p '].map((name) => path.join(holder, name));
    const project = { root: own, home, planning: path.join(own, '.planning') };
    for (const dir of [neighbour, own]) { fs.mkdirSync(dir); planned({ ...project, root: dir }, dir); }
    fs.writeFileSync(path.join(neighbour, '.gitmodules'), '[submodule "f"]\n\tpath = foreign-sub\n\turl = x\n');
    const answer = ok(project, ['query', 'init.quick', '--run', startRun(project, 'quick', 'mine')]);
    // Relative to the own project, and the folder of this run.
    assert.deepEqual([answer.submodule_paths, answer.quick_dir_rel], [[], `.planning/quick/${answer.quick_id}-mine`]);
  });

  test('init.quick keeps a final space of a submodule path', { skip }, (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-space-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const project = { root: holder, home, planning: path.join(holder, '.planning') };
    planned(project, holder);
    fs.writeFileSync(path.join(holder, '.gitmodules'), '[submodule "s"]\n\tpath = "sub "\n\turl = x\n');
    const answer = ok(project, ['query', 'init.quick', '--run', startRun(project, 'quick', 'mine')]);
    assert.deepEqual(answer.submodule_paths, ['sub ']);
  });

  // The way from another checkout down to its `.planning`: no step of it leads elsewhere.
  const ELSEWHERE = {
    '.planning is a link to that of another project': (project, app, theirs) => {
      fs.mkdirSync(app);
      fs.symlinkSync(path.join(theirs, '.planning'), path.join(app, '.planning'), 'junction');
      return theirs;
    },
    'the project folder is a link to another project': (project, app, theirs) => {
      fs.symlinkSync(theirs, app, 'junction');
      return theirs;
    },
    'the project folder is a repository of its own': (project, app) => {
      fs.mkdirSync(app);
      planned(project, app);
      return app;
    },
    'the project folder is a plain folder': (project, app) => {
      writePlanning(app);
      return app;
    },
  };
  for (const [form, make] of Object.entries(ELSEWHERE)) {
    test(`a run in a linked worktree is listed from the main checkout only when no step to it leads elsewhere: ${form}`, { skip }, (t) => {
      const holder = fs.realpathSync.native(createTempDir('gsd-7888-step-'));
      const home = createTempDir('gsd-7888-home-');
      t.after(() => { cleanup(holder); cleanup(home); });
      const main = path.join(holder, 'main');
      const linked = path.join(holder, 'lw');
      const theirs = path.join(holder, 'other', 'app');
      const project = { root: path.join(main, 'app'), home, planning: path.join(main, 'app', '.planning') };
      fs.mkdirSync(main);
      gitIn(project, ['init', '-q', '-b', 'main'], main);
      gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'seed'], main);
      writePlanning(project.root);
      writePlanning(theirs);
      gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], main);
      const root = make(project, path.join(linked, 'app'), theirs);
      const planning = path.join(root, '.planning');
      const run = startRun({ root, home, planning }, 'quick', 'theirs');
      const plain = form === 'the project folder is a plain folder';
      const before = filesOf(planning);

      const listed = cli(project, ['run', 'list']);
      assert.equal(listed.exitCode, 0, listed.output);
      assert.equal(listed.output.includes(run), plain, listed.output);
      if (!plain) {
        cli(project, ['query', 'init.quick', '--run', run]);
        assert.deepEqual(filesOf(planning), before);
      }
    });
  }

  /** A main checkout at `main` and its linked worktree at `lw`, removed when the test `t` ends. */
  function twoCheckouts(t, prefix, fill) {
    const holder = fs.realpathSync.native(createTempDir(prefix));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const main = path.join(holder, 'main');
    const linked = path.join(holder, 'lw');
    const project = { root: main, home, planning: path.join(main, '.planning') };
    const inLinked = { root: linked, home, planning: path.join(linked, '.planning') };
    fs.mkdirSync(main);
    gitIn(project, ['init', '-q', '-b', 'main'], main);
    fill(project, holder);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'seed'], main);
    gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], main);
    return { holder, home, main, linked, project, inLinked };
  }
  const LOCAL = ['-c', 'protocol.file.allow=always'];
  const addPlanningSubmodule = (project, holder) => {
    const source = path.join(holder, 'plans');
    fs.mkdirSync(source);
    gitIn(project, ['init', '-q', '-b', 'main'], source);
    fs.writeFileSync(path.join(source, 'config.json'), '{"commit_docs":false}');
    fs.writeFileSync(path.join(source, 'STATE.md'), STATE);
    gitIn(project, ['add', '-A'], source);
    gitIn(project, ['commit', '-q', '-m', 'seed'], source);
    gitIn(project, [...LOCAL, 'submodule', 'add', '-q', source, '.planning']);
  };

  /** `.planning` of the main checkout is a worktree of the repository itself, on a branch that holds the plans. */
  const addPlanningWorktree = (project) => {
    const names = ['config.json', 'STATE.md'];
    fs.writeFileSync(path.join(project.root, names[0]), '{"commit_docs":false}');
    fs.writeFileSync(path.join(project.root, names[1]), STATE);
    gitIn(project, ['add', '-A']);
    gitIn(project, ['commit', '-q', '-m', 'plans']);
    for (const branch of ['plan', 'plan-side']) gitIn(project, ['branch', branch]);
    gitIn(project, ['rm', '-q', ...names]);
    gitIn(project, ['commit', '-q', '-m', 'code']);
    gitIn(project, ['worktree', 'add', '-q', '.planning', 'plan']);
  };

  // `.planning` leads to another place of the own checkout, or into a submodule or a worktree of the own repository.
  const OWN_FORMS = {
    'a git worktree of the repository, in each checkout': {
      fill: addPlanningWorktree,
      after: (project, linked) => gitIn(project, ['worktree', 'add', '-q', '.planning', 'plan-side'], linked),
    },
    'a git worktree of the repository, empty in the linked worktree': {
      fill: addPlanningWorktree,
      after: (project, linked) => fs.mkdirSync(path.join(linked, '.planning')),
    },
    'a submodule, empty in the linked worktree': { fill: addPlanningSubmodule },
    'a submodule, initialised in the linked worktree': {
      fill: addPlanningSubmodule,
      after: (project, linked) => gitIn(project, [...LOCAL, 'submodule', 'update', '--init', '-q'], linked),
    },
    'a tracked link to a folder of the repository': {
      fill: (project) => {
        const data = path.join(project.root, 'data');
        fs.mkdirSync(data);
        fs.writeFileSync(path.join(data, 'config.json'), '{"commit_docs":false}');
        fs.writeFileSync(path.join(data, 'STATE.md'), STATE);
        fs.symlinkSync('data', project.planning, 'dir');
        gitIn(project, ['add', '-A']);
      },
    },
  };
  for (const [form, { fill, after }] of Object.entries(OWN_FORMS)) {
    test(`each checkout lists the run of the other one when .planning is ${form}`, { skip }, (t) => {
      const { linked, project, inLinked } = twoCheckouts(t, 'gsd-7888-own-', fill);
      after?.(project, linked);
      const ofMain = startRun(project, 'quick', 'mine');
      const ofLinked = startRun(inLinked, 'quick', 'other');
      assert.equal(cli(inLinked, ['run', 'list']).output.includes(ofMain), true, 'the run of the main checkout');
      assert.equal(cli(project, ['run', 'list']).output.includes(ofLinked), true, 'the run of the linked worktree');
    });
  }

  // Each run folder of another worktree is asked, not only its `.planning`.
  const WORKSTREAMS = {
    'workstreams is a link to that of another project': (project, planning, theirs) => {
      fs.symlinkSync(path.join(theirs, 'workstreams'), path.join(planning, 'workstreams'), 'junction');
      return false;
    },
    'the workstream is a link to that of another project': (project, planning, theirs) => {
      fs.mkdirSync(path.join(planning, 'workstreams'));
      fs.symlinkSync(path.join(theirs, 'workstreams', 'x'), path.join(planning, 'workstreams', 'x'), 'junction');
      return false;
    },
    'the workstream is a repository of its own': (project, planning) => {
      const own = path.join(planning, 'workstreams', 'x');
      fs.mkdirSync(own, { recursive: true });
      fs.writeFileSync(path.join(own, 'STATE.md'), STATE);
      gitIn(project, ['init', '-q', '-b', 'main'], own);
      return false;
    },
    'the workstream is a plain folder': (project, planning) => {
      fs.mkdirSync(path.join(planning, 'workstreams', 'x'), { recursive: true });
      fs.writeFileSync(path.join(planning, 'workstreams', 'x', 'STATE.md'), STATE);
      return true;
    },
  };
  for (const [form, make] of Object.entries(WORKSTREAMS)) {
    test(`a run of a workstream of a linked worktree is listed only when its folder is of that checkout: ${form}`, { skip }, (t) => {
      const { holder, project, inLinked } = twoCheckouts(t, 'gsd-7888-ws-', () => {});
      writePlanning(project.root);
      writePlanning(inLinked.root);
      const other = path.join(holder, 'other');
      writePlanning(other);
      fs.mkdirSync(path.join(other, '.planning', 'workstreams', 'x'), { recursive: true });
      fs.writeFileSync(path.join(other, '.planning', 'workstreams', 'x', 'STATE.md'), STATE);
      const plain = make(project, inLinked.planning, path.join(other, '.planning'));
      const starts = form.includes('another project') ? { ...inLinked, root: other } : inLinked;
      const run = startRun(starts, 'quick', 'theirs', ['--ws', 'x']);
      const folder = path.join(starts.root, '.planning', 'workstreams', 'x');
      const before = filesOf(folder);

      const listed = cli(project, ['run', 'list']);
      assert.equal(listed.exitCode, 0, listed.output);
      assert.equal(listed.output.includes(run), plain, listed.output);
      if (!plain) {
        cli(project, ['query', 'init.quick', '--run', run]);
        cli(project, ['run', 'end', '--run', run]);
        assert.deepEqual(filesOf(folder), before);
      }
    });
  }

  test('phase add does not wait at a ROADMAP.md of another worktree that is a FIFO', { skip }, (t) => {
    const { project, inLinked } = twoCheckouts(t, 'gsd-7888-fifo-', () => {});
    writePlanning(project.root);
    fs.writeFileSync(path.join(project.planning, 'ROADMAP.md'), '# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n');
    fs.mkdirSync(inLinked.planning);
    const made = runHook(path.join(inLinked.planning, 'ROADMAP.md'), [], { interpreter: 'mkfifo' });
    assert.equal(made.exitCode, 0, made.stderr);
    assert.equal(ok(project, ['phase', 'add', 'Add auth']).phase_number, 2);
  });

  test('phase add with bracket names does not wait at a STATE.md of another worktree that is a FIFO', { skip }, (t) => {
    const { project, inLinked } = twoCheckouts(t, 'gsd-7888-fifo-', () => {});
    for (const { planning } of [project, inLinked]) {
      fs.mkdirSync(planning, { recursive: true });
      fs.writeFileSync(path.join(planning, 'config.json'), '{"commit_docs":false,"phase_id_convention":"bracket","project_code":"GSD"}');
      fs.writeFileSync(path.join(planning, 'STATE.md'), '---\nmilestone: v1.0\n---\n# State\n');
      fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n\n## Milestone v1.0: First\n');
    }
    const state = path.join(inLinked.planning, 'STATE.md');
    fs.unlinkSync(state);
    const made = runHook(state, [], { interpreter: 'mkfifo' });
    assert.equal(made.exitCode, 0, made.stderr);
    assert.equal(ok(project, ['phase', 'add', 'Add auth']).phase_number, 1);
  });

  test('the check of a commit of the whole index passes a git that refuses --no-relative, as before git 2.28', { skip }, (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-oldgit-'));
    const home = createTempDir('gsd-7888-home-');
    const saved = process.env.PATH;
    t.after(() => { process.env.PATH = saved; cleanup(holder); cleanup(home); });
    const project = { root: holder, home, planning: path.join(holder, '.planning') };
    planned(project, holder);
    fs.writeFileSync(path.join(holder, 'a.txt'), 'a\n');
    gitIn(project, ['add', 'a.txt']);
    const standIn = path.join(home, 'old-git');
    fs.mkdirSync(standIn);
    fs.writeFileSync(path.join(standIn, 'git'), '#!/bin/sh\n'
      + 'for a in "$@"; do [ "$a" = --no-relative ] && exit 129; done\n'
      + `PATH='${saved}'\nexport PATH\nexec git "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${standIn}${path.delimiter}${saved}`;
    const silent = [{ realPath: path.join(holder, 'sub'), message: 'sub' }];
    assert.equal(heldSilentFolder(resolveProjectContext(holder), silent, { entries: [], index: true, own: [] }), null);
  });

  test('init.onboard in "p " beside "p" names "p " as the git worktree root', { skip }, (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-space-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const [neighbour, own] = ['p', 'p '].map((name) => path.join(holder, name));
    const project = { root: own, home, planning: path.join(own, '.planning') };
    for (const dir of [neighbour, own]) { fs.mkdirSync(dir); planned({ ...project, root: dir }, dir); }
    assert.equal(ok(project, ['query', 'init.onboard']).git_worktree_root, own);
  });

  test('the own .planning may be a link, and the phase numbers behind a linked one of another worktree stay taken', { skip }, (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-step-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const main = path.join(holder, 'main');
    const linked = path.join(holder, 'lw');
    const store = path.join(holder, 'store');
    const other = path.join(holder, 'other');
    const project = { root: main, home, planning: path.join(main, '.planning') };
    fs.mkdirSync(main);
    planned(project, main);
    fs.writeFileSync(path.join(project.planning, 'ROADMAP.md'), '# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n');
    fs.renameSync(project.planning, store);
    fs.symlinkSync(store, project.planning, 'junction');
    gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], main);
    writePlanning(other);
    fs.mkdirSync(path.join(other, '.planning', 'phases', '07-theirs'), { recursive: true });
    fs.symlinkSync(path.join(other, '.planning'), path.join(linked, '.planning'), 'junction');
    const run = startRun(project, 'quick', 'mine');
    assert.equal(cli(project, ['run', 'list']).output.includes(run), true);
    // A number too many leaves a gap, and a missed one is given twice.
    assert.equal(ok(project, ['phase', 'add', 'Add auth']).phase_number, 8);
  });

  // Layouts in which the first worktree is the own one, though its path or its `.git` file is not the plain form.
  const LAYOUTS = {
    'a relative gitdir': (project, holder, bare) => {
      const first = path.join(holder, 'old');
      gitIn(project, ['-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', first, '-b', 'one'], bare);
      return first;
    },
    'a parent that is a link': (project, holder, bare) => {
      fs.mkdirSync(path.join(holder, 'real'));
      fs.symlinkSync(path.join(holder, 'real'), path.join(holder, 'alias'), 'junction');
      gitIn(project, ['worktree', 'add', '-q', path.join(holder, 'alias', 'old'), '-b', 'one'], bare);
      return path.join(holder, 'real', 'old');
    },
    'a folder moved by hand and repaired': (project, holder, bare) => {
      const first = path.join(holder, 'old');
      gitIn(project, ['worktree', 'add', '-q', path.join(holder, 'was'), '-b', 'one'], bare);
      fs.renameSync(path.join(holder, 'was'), first);
      gitIn(project, ['worktree', 'repair', first], bare);
      return first;
    },
    'a .git file with CR LF': (project, holder, bare) => {
      const first = path.join(holder, 'old');
      gitIn(project, ['worktree', 'add', '-q', first, '-b', 'one'], bare);
      const pointer = path.join(first, '.git');
      fs.writeFileSync(pointer, `${fs.readFileSync(pointer, 'utf8').trimEnd()}\r\n`);
      return first;
    },
    // On a file system that keeps the case apart, the renamed folder does not answer to the listed name.
    'another case of the name': (project, holder, bare) => {
      const first = path.join(holder, 'Old');
      gitIn(project, ['worktree', 'add', '-q', first, '-b', 'one'], bare);
      fs.renameSync(first, path.join(holder, 'old'));
      if (!fs.existsSync(first)) fs.renameSync(path.join(holder, 'old'), first);
      return first;
    },
  };
  for (const [layout, add] of Object.entries(LAYOUTS)) {
    test(`the first worktree of a bare repository stays the project root with ${layout}`, { skip }, (t) => {
      const { holder, first, shell } = bareLayout(t, (project, holder, bare) => {
        const made = add(project, holder, bare);
        writePlanning(made);
        return made;
      });
      const whole = (p) => fs.realpathSync.native(p);
      for (const [reader, root] of repoRoots(t, holder, shell)) assert.equal(whole(root), whole(first), reader);
    });
  }

  test('the main entry of a submodule and of a checkout with core.worktree stays as git lists it', { skip }, (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-main-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const project = { root: holder, home, planning: path.join(holder, '.planning') };
    const [source, parent, main] = ['source', 'super', 'main'].map((name) => {
      const dir = path.join(holder, name);
      fs.mkdirSync(dir);
      planned(project, dir);
      return dir;
    });
    gitIn(project, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'mod'], parent);
    const inSubmodule = path.join(holder, 'wt-sub');
    gitIn(project, ['worktree', 'add', '-q', inSubmodule, '-b', 'side'], path.join(parent, 'mod'));
    const inMain = path.join(holder, 'wt-main');
    gitIn(project, ['worktree', 'add', '-q', inMain, '-b', 'side'], main);
    gitIn(project, ['config', 'core.worktree', path.join(holder, 'elsewhere')], main);
    for (const [shell, want] of [[inSubmodule, path.join(parent, '.git', 'modules', 'mod')], [inMain, main]]) {
      for (const [reader, root] of repoRoots(t, holder, shell)) assert.equal(root, want, `${shell}: ${reader}`);
    }
  });

  // The table of folder names: each as the project, its git folder, its main checkout, a linked worktree, the first
  // worktree of a bare repository and a submodule, read by the own reader, by git and by git before 2.36.
  const NAMES = ['a\nb', 'a\n\nb', 'a\nHEAD x', 'a\nbranch x', 'a ', ' a', 'a\t', 'a\r', 'a\nb\r', 'a\n', 'plain'];
  const ROLES = {
    top: () => true,
    // git makes no git folder at a name with a carriage return or a line break at the end.
    'git folder': (name) => !name.includes('\r') && !name.endsWith('\n'),
    'common folder': (name) => !name.includes('\r') && !name.endsWith('\n'),
    'main checkout': () => true,
    'linked worktree': () => true,
    'first worktree of a bare repository': () => true,
    submodule: (name) => !/[\r\n]/.test(name),
  };
  for (const name of NAMES) {
    for (const role of Object.keys(ROLES).filter((key) => ROLES[key](name))) {
      test(`the project of ${JSON.stringify(name)} as ${role} is its own folder`, { skip }, (t) => {
        const holder = fs.realpathSync.native(createTempDir('gsd-7888-table-'));
        const home = createTempDir('gsd-7888-home-');
        t.after(() => { cleanup(holder); cleanup(home); });
        const project = { root: holder, home, planning: path.join(holder, '.planning') };
        const make = (dir) => { fs.mkdirSync(dir, { recursive: true }); return dir; };
        fs.mkdirSync(project.planning);
        writeConfig(project, {});
        // What a cut or a trim of the name would give: a project of another owner.
        for (const other of new Set([name.split('\n')[0], name.trimEnd(), name.trimStart(), name.replace(/\r$/, '')])) {
          if (other !== name && other !== '') planned(project, make(path.join(holder, other)));
        }
        const named = path.join(holder, name);
        const add = (from, dir, branch) => { gitIn(project, ['worktree', 'add', '-q', dir, '-b', branch], from); return dir; };
        let shell;
        let own;
        if (role === 'top') {
          planned(project, make(named));
          [shell, own] = [named, named];
        } else if (role === 'git folder' || role === 'common folder') {
          const dir = make(path.join(holder, 'proj'));
          gitIn(project, ['init', '-q', `--separate-git-dir=${named}`], dir);
          planned(project, dir);
          // git lists the git folder as the main entry of a linked worktree, so the search starts there.
          [shell, own] = role === 'git folder' ? [dir, dir] : [add(dir, path.join(holder, 'lw'), 'side'), holder];
        } else if (role === 'main checkout') {
          planned(project, make(named));
          [shell, own] = [add(named, path.join(holder, 'lw'), 'side'), named];
        } else if (role === 'linked worktree') {
          const dir = make(path.join(holder, 'main'));
          planned(project, dir);
          [shell, own] = [add(dir, named, 'side'), dir];
        } else if (role === 'submodule') {
          const source = make(path.join(holder, 'source'));
          const parent = make(path.join(holder, 'super'));
          planned(project, source);
          planned(project, parent);
          gitIn(project, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, name], parent);
          [shell, own] = [path.join(parent, name), path.join(parent, name)];
          writeConfig({ planning: make(path.join(shell, '.planning')) }, {});
        } else {
          const seed = make(path.join(holder, 'seed'));
          const bare = path.join(holder, 'bare.git');
          planned(project, seed);
          gitIn(project, ['clone', '-q', '--bare', seed, bare], holder);
          writePlanning(add(bare, named, 'one'));
          [shell, own] = [add(bare, path.join(holder, 'zz'), 'side'), named];
          assertBare(project, bare);
        }
        const saved = { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES };
        const restore = () => {
          for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        };
        t.after(restore);
        const old = envOf(holder, GITS[1]);
        // Where a line break cuts the list of an older git, the call stays in its own worktree.
        const stays = name.includes('\n') && ['common folder', 'main checkout', 'first worktree of a bare repository'].includes(role);
        for (const [reader, env] of [['own reader', {}], ['git', { GIT_CEILING_DIRECTORIES: old.GIT_CEILING_DIRECTORIES }], [GITS[1], old]]) {
          restore();
          Object.assign(process.env, env);
          assert.equal(resolveProjectContext(shell).projectRoot, reader === GITS[1] && stays ? shell : own, reader);
        }
      });
    }
  }

  test('a linked worktree without its own .planning writes into that of its main checkout', (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-linked-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const main = path.join(holder, 'main');
    const linked = path.join(holder, 'wt');
    const project = { root: linked, home, planning: path.join(linked, '.planning') };
    fs.mkdirSync(main);
    planned(project, main);
    gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], main);
    ok(project, ['query', 'config-set', 'commit_docs', 'true'], { env: { GIT_CEILING_DIRECTORIES: path.join(holder, 'no-such') } });
    assert.equal(JSON.parse(fs.readFileSync(path.join(main, '.planning', 'config.json'), 'utf8')).commit_docs, true);
    assert.equal(fs.existsSync(project.planning), false);
  });

  test('a project folder whose name ends in a space is used whole',
    { skip: process.platform === 'win32' && 'Windows drops a trailing space of a file name' }, (t) => {
      const holder = fs.realpathSync.native(createTempDir('gsd-7888-space-'));
      const home = createTempDir('gsd-7888-home-');
      t.after(() => { cleanup(holder); cleanup(home); });
      const root = path.join(holder, 'proj ');
      const web = path.join(root, 'web');
      const project = { root, home, planning: path.join(root, '.planning') };
      fs.mkdirSync(root);
      planned(project, root);
      writeConfig(project, { planning: { sub_repos: ['web'] } });
      fs.mkdirSync(web);
      gitIn(project, ['init', '-q', '-b', 'main'], web);
      gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'seed'], web);
      for (const dir of [root, web]) gitIn(project, ['branch', 'quick/a'], dir);
      fs.writeFileSync(path.join(project.planning, 'm.json'), '{"worktrees":[]}');
      const env = { GIT_CEILING_DIRECTORIES: path.join(holder, 'no-such') };
      for (const cwd of [root, web]) ok(project, ['query', 'git.work-branch', 'quick/a'], { env, cwd });
      const made = cli(project, create(project, holder), { env });
      assert.equal(made.json?.ok, true, made.output);
      assert.equal(fs.existsSync(path.join(holder, 'proj')), false);
    });

  test('a worktree path keeps its line breaks from a list with -z, and a final space from both forms', () => {
    const paths = (porcelain) => parseWorktreeEntries(porcelain).map((entry) => entry.path);
    assert.deepEqual(paths('worktree /a\0HEAD 1\0\0worktree /cut\n\nr\0HEAD 2\0\0worktree /b \0HEAD 3\0\0'), ['/a', '/cut\n\nr', '/b ']);
    assert.deepEqual(paths('worktree /a\nbranch refs/heads/main\n\nworktree /b \nHEAD 3\ndetached\n'), ['/a', '/b ']);
  });

  test('a locked entry keeps its whole reason', () => {
    const locked = parseWorktreeEntries('worktree /a\0locked why\nso\0\0worktree /b\0locked\0\0worktree /c\0\0').map((entry) => entry.locked);
    assert.deepEqual(locked, ['why\nso', '', null]);
  });

  test('no exclude line is written from an answer of git that a line break cuts', { skip }, (t) => {
    const holder = fs.realpathSync.native(createTempDir('gsd-7888-exclude-'));
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(holder); cleanup(home); });
    const main = path.join(holder, 'm\nn');
    const linked = path.join(holder, 'lw');
    const project = { root: linked, home, planning: path.join(linked, '.planning') };
    fs.mkdirSync(main);
    gitIn(project, ['init', '-q', '-b', 'main'], main);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'seed'], main);
    gitIn(project, ['worktree', 'add', '-q', linked, '-b', 'side'], main);
    assert.equal(excludeFromGit(linked, 'f'), false);
    assert.equal(fs.existsSync(path.join(linked, 'n')), false);
  });
});

// git prints a top level as the disk names it. A folder can be named otherwise: in another letter case on a disk that
// ignores case, and by a short name on Windows, which the temporary folder of CI has.
describe('#7888: a project folder that --cwd names in another letter case', () => {
  /** `dir` with the last part in the other letter case; null, and the test is skipped, where the disk keeps case apart. */
  const otherCase = (t, dir) => {
    const name = path.basename(dir).replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    const other = path.join(path.dirname(dir), name);
    if (fs.existsSync(other)) return other;
    t.skip('the disk keeps the letter case apart');
    return null;
  };
  /** The project, its repository and the folder as `--cwd` gets it. */
  const project = (t, options) => {
    const made = makeProject(t, { git: true, ...options });
    const other = otherCase(t, made.root);
    return other === null ? null : { made, call: (args) => ok(made, ['--cwd', other, ...args]) };
  };
  const write = (made, rel) => {
    fs.mkdirSync(path.dirname(path.join(made.root, rel)), { recursive: true });
    fs.writeFileSync(path.join(made.root, rel), `${rel}\n`);
  };
  const lastFiles = (made) => gitIn(made, ['show', '--name-only', '--format=', 'HEAD']).split('\n');

  test('git.work-branch switches the branch', (t) => {
    const p = project(t);
    if (p === null) return;
    // The branch is there, so the switch needs no remote.
    gitIn(p.made, ['branch', 'three']);
    assert.equal(p.call(['query', 'git.work-branch', 'three']).branch, 'three');
    assert.equal(gitIn(p.made, ['branch', '--show-current']), 'three');
  });

  test('git.commit-changes commits the change', (t) => {
    const p = project(t);
    if (p === null) return;
    write(p.made, 'src/a.js');
    assert.equal(p.call(['query', 'git.commit-changes', 'fix: a thing']).committed, true);
    assert.deepEqual(lastFiles(p.made), ['src/a.js']);
  });

  test('git.commit-plan commits the plan', (t) => {
    const p = project(t);
    if (p === null) return;
    const plan = '.planning/quick/261021-abc-PLAN.md';
    write(p.made, plan);
    assert.equal(p.call(['query', 'git.commit-plan', 'docs: plan', '--plan', plan]).committed, true);
    assert.deepEqual(lastFiles(p.made), [plan]);
  });

  test('quick-batch create stores a batch, and resume reads it', (t) => {
    const p = project(t);
    if (p === null) return;
    fs.writeFileSync(path.join(p.made.planning, 'tasks.md'), '- first task\n- second task\n');
    const { batch_id: id } = p.call(['quick-batch', 'create', '--file', 'tasks.md']);
    assert.equal(p.call(['quick-batch', 'resume', '--batch', id]).batch_id, id);
  });

  test('check evaluation-scope reads the commits of the plan', (t) => {
    const p = project(t);
    if (p === null) return;
    write(p.made, 'src/a.js');
    gitIn(p.made, ['add', 'src/a.js']);
    gitIn(p.made, ['commit', '-q', '-m', 'feat(03-01): a']);
    const scope = p.call(['check', 'evaluation-scope', '--plan', '03-01', '--raw']);
    assert.deepEqual([scope.status, scope.files], ['resolved', ['src/a.js']]);
  });

  test('from a linked worktree, the run of the main checkout is listed and a branch is made', (t) => {
    const made = makeProject(t, { git: true });
    const holder = createTempDir('gsd-7888-spelled-');
    t.after(() => cleanup(holder));
    const linked = path.join(holder, 'linked');
    gitIn(made, ['worktree', 'add', '-q', linked, '-b', 'side']);
    gitIn(made, ['branch', 'three']);
    const other = otherCase(t, linked);
    if (other === null) return;
    const id = startRun(made, 'quick', 'mine');
    const inLinked = { ...made, root: linked, planning: path.join(linked, '.planning') };
    const listed = ok(inLinked, ['--cwd', other, 'run', 'list']).runs.filter((run) => run.run === id);
    assert.equal(listed.length, 1);
    assert.equal(ok(inLinked, ['--cwd', other, 'query', 'git.work-branch', 'three']).branch, 'three');
  });

  test('phase add does not count the shipped phases of its own checkout, also when --cwd names it through a link', (t) => {
    const made = makeProject(t, { git: true });
    fs.writeFileSync(path.join(made.planning, 'ROADMAP.md'), '# Roadmap\n\n<details>\n<summary>v1.0 (shipped)</summary>\n\n'
      + '### Phase 30: Old\n**Goal:** done\n\n</details>\n\n## v2.0\n\n### Phase 4: Now\n**Goal:** x\n\n---\n');
    write(made, '.planning/phases/04-now/.keep');
    const holder = createTempDir('gsd-7888-alias-');
    t.after(() => cleanup(holder));
    const alias = path.join(holder, 'alias');
    fs.symlinkSync(made.root, alias, 'junction');
    assert.equal(ok(made, ['--cwd', alias, 'phase', 'add', 'Add auth']).phase_number, 5);
  });

  /** A project with `commit_docs` false whose planning files git tracks under `.Planning`. */
  const upperPlanning = (t) => {
    const made = makeProject(t, { git: true, config: { commit_docs: false } });
    write(made, '.planning/gone.md');
    gitIn(made, ['rm', '-r', '-q', '--cached', '.planning']);
    fs.renameSync(made.planning, path.join(made.root, 'moved'));
    fs.renameSync(path.join(made.root, 'moved'), path.join(made.root, '.Planning'));
    gitIn(made, ['add', '.Planning']);
    gitIn(made, ['commit', '-q', '-m', 'upper']);
    return made;
  };

  test('commit_docs false: a folder that the index names in another letter case than the disk stays out', (t) => {
    const made = upperPlanning(t);
    if (otherCase(t, made.planning.replace('.planning', '.Planning')) === null) return;
    fs.renameSync(path.join(made.root, '.Planning'), path.join(made.root, 'moved'));
    fs.renameSync(path.join(made.root, 'moved'), made.planning);
    write(made, '.planning/STATE.md');
    write(made, '.planning/new.md');
    fs.unlinkSync(path.join(made.planning, 'gone.md'));
    write(made, 'code.js');
    assert.equal(ok(made, ['query', 'git.commit-changes', 'fix: a thing']).committed, true);
    assert.deepEqual(lastFiles(made), ['code.js']);
  });

  test('commit_docs false: on a disk that keeps case apart, .Planning is another folder and is committed', (t) => {
    const made = upperPlanning(t);
    if (fs.existsSync(made.planning)) return t.skip('the disk does not keep the letter case apart');
    fs.mkdirSync(made.planning);
    writeConfig(made, { commit_docs: false });
    write(made, '.Planning/new.md');
    assert.equal(ok(made, ['query', 'git.commit-changes', 'fix: a thing']).committed, true);
    assert.deepEqual(lastFiles(made), ['.Planning/new.md']);
  });

  /** The files of the last commit. Plumbing, so that no setting hides a submodule. */
  const committed = (made) => gitIn(made, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).split('\n');
  /** Commits a file below `folder` that only the index holds: its name has a byte that is no UTF-8. */
  const addNameThatNoTextCarries = (made, folder) => {
    const object = gitIn(made, ['hash-object', '-w', 'README.md']);
    const input = Buffer.concat([Buffer.from(`100644 ${object}\t${folder}/a`), Buffer.from([0xff, 0])]);
    const added = runGit(['update-index', '-z', '--index-info'], { cwd: made.root, input });
    assert.equal(added.exitCode, 0, added.stderr);
    gitIn(made, ['commit', '-q', '-m', 'a name']);
  };

  test('commit_docs false: a removed planning file whose name no text carries stays out', (t) => {
    const made = makeProject(t, { git: true, config: { commit_docs: false } });
    addNameThatNoTextCarries(made, '.planning');
    write(made, 'code.js');
    assert.equal(ok(made, ['query', 'git.commit-changes', 'fix: a thing']).committed, true);
    assert.deepEqual(committed(made), ['code.js']);
  });

  test('commit_docs false: the same name below .Planning, which is the planning folder of the disk, stays out', (t) => {
    const made = upperPlanning(t);
    if (otherCase(t, made.planning.replace('.planning', '.Planning')) === null) return;
    fs.renameSync(path.join(made.root, '.Planning'), path.join(made.root, 'moved'));
    fs.renameSync(path.join(made.root, 'moved'), made.planning);
    addNameThatNoTextCarries(made, '.Planning');
    write(made, 'code.js');
    assert.equal(ok(made, ['query', 'git.commit-changes', 'fix: a thing']).committed, true);
    assert.deepEqual(committed(made), ['code.js']);
  });

  /** A project whose `.planning` is a submodule with one commit that the project has not recorded. */
  const submodulePlanning = (t, commitDocs) => {
    const made = makeProject(t, { git: true, planning: false });
    const holder = createTempDir('gsd-7888-records-');
    t.after(() => cleanup(holder));
    const records = path.join(holder, 'records');
    gitIn(made, ['init', '-q', '-b', 'main', records]);
    fs.writeFileSync(path.join(records, 'config.json'), JSON.stringify({ commit_docs: commitDocs }));
    gitIn(made, ['add', '-A'], records);
    gitIn(made, ['commit', '-q', '-m', 'records'], records);
    gitIn(made, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', records, '.planning']);
    gitIn(made, ['commit', '-q', '-m', 'add records']);
    gitIn(made, ['commit', '-q', '--allow-empty', '-m', 'newer'], made.planning);
    gitIn(made, ['config', 'diff.ignoreSubmodules', 'all']);
    return made;
  };

  test('commit_docs false: a .planning submodule stays out, also when git is set to hide it', (t) => {
    const made = submodulePlanning(t, false);
    write(made, 'code.js');
    assert.equal(ok(made, ['query', 'git.commit-changes', 'fix: a thing']).committed, true);
    assert.deepEqual(committed(made), ['code.js']);
  });

  test('a new commit of a submodule is committed, also when git is set to hide it', (t) => {
    const made = submodulePlanning(t, true);
    assert.equal(ok(made, ['query', 'git.commit-changes', 'fix: a thing']).committed, true);
    assert.deepEqual(committed(made), ['.planning']);
  });

  const LITERAL = { env: { GIT_LITERAL_PATHSPECS: '1' } };

  test('GIT_LITERAL_PATHSPECS: commit_docs false still keeps the planning files out', (t) => {
    const made = makeProject(t, { git: true, config: { commit_docs: false } });
    write(made, '.planning/new.md');
    write(made, 'code.js');
    assert.equal(ok(made, ['query', 'git.commit-changes', 'fix: a thing'], LITERAL).committed, true);
    assert.deepEqual(committed(made), ['code.js']);
  });

  test('GIT_LITERAL_PATHSPECS: git.commit-plan commits the plan', (t) => {
    const made = makeProject(t, { git: true });
    const plan = '.planning/quick/261021-abc-PLAN.md';
    write(made, plan);
    const done = ok(made, ['query', 'git.commit-plan', 'docs: plan', '--plan', plan], LITERAL);
    assert.deepEqual([done.committed, done.plan_in_commit], [true, true]);
    assert.deepEqual(committed(made), [plan]);
  });

  test('GIT_LITERAL_PATHSPECS: query commit records a declared removal', (t) => {
    const made = makeProject(t, { git: true });
    write(made, '.planning/gone.md');
    gitIn(made, ['add', '-A']);
    gitIn(made, ['commit', '-q', '-m', 'gone']);
    fs.unlinkSync(path.join(made.planning, 'gone.md'));
    assert.equal(ok(made, ['query', 'commit', 'docs: removed', '--files-removed', '.planning/gone.md'], LITERAL).committed, true);
    assert.deepEqual(committed(made), ['.planning/gone.md']);
  });

  test('commit_docs false: a worktree inside the project that has no .planning keeps its removal out', (t) => {
    const made = makeProject(t, { git: true, config: { commit_docs: false } });
    const tree = path.join(made.root, 'trees', 'wt');
    gitIn(made, ['worktree', 'add', '-q', tree, '-b', 'side']);
    cleanup(path.join(tree, '.planning'));
    const inTree = { ...made, root: tree, planning: path.join(tree, '.planning') };
    write(inTree, 'code.js');
    assert.equal(ok(inTree, ['query', 'git.commit-changes', 'fix: a thing']).committed, true);
    assert.deepEqual(committed(inTree), ['code.js']);
  });

  // git 2.39 applies `diff.ignoreSubmodules` to its own question whether there is something to commit; a newer git
  // does not. The injected answer stands in for the setting, and the arguments of the commit are what is checked.
  for (const hidden of [true, false]) {
    test(`the commit overrides diff.ignoreSubmodules ${hidden ? 'where that setting hides the change' : 'in no other case'}`, (t) => {
      const made = makeProject(t, { git: true });
      // The in-process commit runs through the real execGit seam, which carries no GIT_IDENTITY env,
      // so the repository itself names the author, as sibling fixtures do with `git config`.
      gitIn(made, ['config', 'user.email', 't@example.test']);
      gitIn(made, ['config', 'user.name', 't']);
      write(made, 'code.js');
      const { execGit } = shellProjection;
      const commits = [];
      t.mock.method(shellProjection, 'execGit', (args, opts) => {
        if (args.includes('commit')) commits.push(args);
        const answer = execGit(args, opts);
        return hidden && args.join(' ') === 'diff --cached --quiet' ? { ...answer, exitCode: 0 } : answer;
      });
      const out = commitAllChanges(resolveProjectContext(made.root), 'fix: x', { commitDocs: true, planningPath: '.planning' });
      assert.equal(out.ok, true, JSON.stringify(out));
      const override = hidden ? ['-c', 'diff.ignoreSubmodules=none'] : [];
      assert.deepEqual(commits, [[...override, 'commit', '-q', '-m', 'fix: x']]);
    });
  }

  test('commit_docs false: the removed .Planning of a linked worktree stays out', (t) => {
    const made = upperPlanning(t);
    if (otherCase(t, made.planning.replace('.planning', '.Planning')) === null) return;
    // The disk of the main checkout names the folder `.planning`, and the index `.Planning`.
    fs.renameSync(path.join(made.root, '.Planning'), path.join(made.root, 'moved'));
    fs.renameSync(path.join(made.root, 'moved'), made.planning);
    const holder = createTempDir('gsd-7888-gone-');
    t.after(() => cleanup(holder));
    const tree = path.join(holder, 'wt');
    gitIn(made, ['worktree', 'add', '-q', tree, '-b', 'side']);
    cleanup(path.join(tree, '.Planning'));
    const inTree = { ...made, root: tree, planning: path.join(tree, '.planning') };
    write(inTree, 'code.js');
    assert.equal(ok(inTree, ['query', 'git.commit-changes', 'fix: a thing']).committed, true);
    assert.deepEqual(committed(inTree), ['code.js']);
  });

  test('a planning name that stays staged refuses the commit and says why', (t) => {
    const made = makeProject(t, { git: true, config: { commit_docs: false } });
    write(made, '.planning/new.md');
    const head = gitIn(made, ['rev-parse', 'HEAD']);
    const { execGit } = shellProjection;
    // A `reset` that takes nothing out, as for a name that git does not match.
    t.mock.method(shellProjection, 'execGit', (args, opts) => (args[0] === 'reset'
      ? { exitCode: 0, stdout: '', stderr: '', signal: null, error: null, timedOut: false }
      : execGit(args, opts)));
    const out = commitAllChanges(resolveProjectContext(made.root), 'fix: x', { commitDocs: false, planningPath: '.planning' });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.match(out.message, /new\.md.* is still staged, because git does not match its name\. Nothing is committed, and the changes stay staged/);
    assert.equal(gitIn(made, ['rev-parse', 'HEAD']), head);
  });

  /** A project with the silent sub-repo `api`, which the index holds as a submodule. */
  const silentSubmodule = (t) => {
    const made = makeProject(t, { git: true, config: { planning: { sub_repos: ['api'] } } });
    gitIn(made, ['update-index', '--add', '--cacheinfo', `160000,${gitIn(made, ['rev-parse', 'HEAD'])},api`]);
    gitIn(made, ['commit', '-q', '-m', 'a submodule']);
    write(made, 'api/.git');
    fs.writeFileSync(path.join(made.root, 'api', '.git'), 'gitdir: /nonexistent\n');
    return made;
  };

  for (const beside of [false, true]) {
    test(`query commit --files records a new file in a folder beside a silent submodule${beside ? ', with a changed one' : ''}`, (t) => {
      const made = silentSubmodule(t);
      const files = ['.planning/new.md', ...(beside ? ['.planning/STATE.md'] : [])];
      for (const file of files) write(made, file);
      assert.equal(ok(made, ['query', 'commit', 'docs: x', '--files', ...files]).committed, true);
      assert.deepEqual(committed(made).sort(), [...files].sort());
    });
  }

  test('GIT_ICASE_PATHSPECS: query commit records a declared removal', (t) => {
    const made = makeProject(t, { git: true });
    write(made, '.planning/gone.md');
    gitIn(made, ['add', '-A']);
    gitIn(made, ['commit', '-q', '-m', 'gone']);
    fs.unlinkSync(path.join(made.planning, 'gone.md'));
    const done = ok(made, ['query', 'commit', 'docs: removed', '--files-removed', '.planning/gone.md'],
      { env: { GIT_ICASE_PATHSPECS: '1' } });
    assert.equal(done.committed, true);
    assert.deepEqual(committed(made), ['.planning/gone.md']);
  });

  /** A project with one commit of plan `03-01`: a planning file and a test file. */
  const planCommit = (t) => {
    const made = makeProject(t, { git: true });
    write(made, '.planning/n.md');
    write(made, 'tests/a.test.js');
    gitIn(made, ['add', '-A']);
    gitIn(made, ['commit', '-q', '-m', 'feat(03-01): a']);
    return made;
  };

  test('GIT_LITERAL_PATHSPECS: the evaluation scope still leaves the planning files out', (t) => {
    const made = planCommit(t);
    const scope = ok(made, ['check', 'evaluation-scope', '--plan', '03-01', '--raw'], LITERAL);
    assert.deepEqual([scope.status, scope.files], ['resolved', ['tests/a.test.js']]);
  });

  test('GIT_LITERAL_PATHSPECS: a --pathspec with magic still finds the commit of the test', (t) => {
    const made = planCommit(t);
    const scope = ok(made, ['check', 'evaluation-scope', '--plan', '03-01', '--pathspec', ':(icase)TESTS/', '--raw'], LITERAL);
    assert.deepEqual([scope.status, scope.reason ?? null], ['resolved', null]);
  });

  test('GIT_LITERAL_PATHSPECS: the start of a phase is the commit of its first plan', (t) => {
    const made = makeProject(t, { git: true });
    write(made, '.planning/phases/03-x/03-01-PLAN.md');
    gitIn(made, ['add', '-A']);
    gitIn(made, ['commit', '-q', '-m', 'docs(03): plan']);
    const before = process.env.GIT_LITERAL_PATHSPECS;
    process.env.GIT_LITERAL_PATHSPECS = '1';
    t.after(() => {
      if (before === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
      else process.env.GIT_LITERAL_PATHSPECS = before;
    });
    assert.equal(phaseStartCommit(resolveProjectContext(made.root), '.planning/phases/03-x'), gitIn(made, ['rev-parse', 'HEAD']));
  });
});

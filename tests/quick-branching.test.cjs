/**
 * Quick task branching tests
 *
 * `/gsd-quick` exposes branch_name from init, and Step 2.5 makes one `git.work-branch` call (#7888). The verb keeps
 * the outcomes of the shell it replaced: it reuses an existing branch, else it forks off origin's default branch and
 * never off the previous task's HEAD (#2916), follows no upstream (#2498) and warns when the local default branch is
 * ahead (#2639). Matrix row 30.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { readFileNormalized, runGsdTools, homeSandboxEnv } = require('./helpers.cjs');
const { markdownCommands } = require('./helpers/gsd-run-calls.cjs');
const { makeProject, writeConfig, gitIn } = require('./helpers/quick-run-cli.cjs');

const QUICK_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick.md');

/** A clone whose origin has `defaultBranch`, checked out on an unmerged branch of a previous task. */
function branchFixture(t, defaultBranch = 'trunk') {
  const project = makeProject(t, { git: true });
  gitIn(project, ['branch', '-M', defaultBranch]);
  const origin = path.join(project.home, 'origin.git');
  gitIn(project, ['clone', '-q', '--bare', project.root, origin]);
  gitIn(project, ['remote', 'add', 'origin', origin]);
  gitIn(project, ['fetch', '-q', 'origin']);
  gitIn(project, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`]);
  gitIn(project, ['checkout', '-q', '-b', 'quick/01-prev-task']);
  commitFile(project, 'prev.txt');
  return project;
}

function commitFile(project, name) {
  fs.writeFileSync(path.join(project.root, name), `${name}\n`);
  gitIn(project, ['add', name]);
  gitIn(project, ['commit', '-q', '-m', name]);
}

const current = (project) => gitIn(project, ['rev-parse', '--abbrev-ref', 'HEAD']);
const head = (project, ref = 'HEAD') => gitIn(project, ['rev-parse', ref]);
/** `git.work-branch` in this process, as `runGsdTools` runs it. */
const workBranch = (project, name) => runGsdTools(['query', 'git.work-branch', name, '--json-errors'], project.root,
  homeSandboxEnv(project.home));

function ok(project, name) {
  const result = workBranch(project, name);
  assert.ok(result.success, `${name}: ${result.error}`);
  return JSON.parse(result.output);
}

function refused(project, name, reason) {
  const result = workBranch(project, name);
  assert.equal(result.success, false, result.output);
  assert.equal(JSON.parse(result.error.trim().split('\n').pop()).reason, reason, result.error);
}

const warning = (out, code) => out.warnings.find((entry) => entry.code === code);

describe('quick workflow: branching support', () => {
  test('init parse list includes branch_name', () => {
    const lines = readFileNormalized(QUICK_PATH).split('\n');
    const start = lines.findIndex((line) => /^\*\*Step 2:\s*Initialize\*\*\s*$/.test(line));
    assert.notEqual(start, -1, 'quick.md should contain a "Step 2: Initialize" section');
    const next = lines.findIndex((line, i) => i > start && /^\*\*Step \d+(?:\.\d+)?:\s/.test(line));
    assert.ok(lines.slice(start + 1, next === -1 ? lines.length : next).some((line) => /\bbranch_name\b/.test(line)));
  });

  // init.quick makes the empty task folder before this step (#7888). Git does not track it, so the promise is about commits.
  test('Step 2.5 makes the git.work-branch call, before each call that commits', () => {
    const lines = readFileNormalized(QUICK_PATH).split('\n');
    const at = (heading) => lines.findIndex((line) => heading.test(line));
    const branching = at(/^\*\*Step 2\.5:\s*Handle quick-task branching\*\*\s*$/);
    const next = at(/^\*\*Step 3:\s/);
    assert.ok(branching !== -1 && next > branching, `${branching} ${next}`);
    const calls = markdownCommands(lines.join('\n'));
    const callsIn = (from, to) => calls.filter(({ no }) => no > from && no <= to);
    const commits = ({ words }) => words.some((word) => word === 'commit' || word === '--commit-paths' || word.startsWith('git.commit'));
    assert.ok(callsIn(branching, next).some(({ words }) => words.includes('git.work-branch')));
    assert.deepEqual(callsIn(0, next).filter(commits), []);
    assert.ok(callsIn(next, lines.length).some(commits), 'the check finds the commit calls of the later steps');
  });

  for (const defaultBranch of ['main', 'trunk']) {
    test(`row 30: a new branch forks off origin/${defaultBranch} and follows no upstream (#2916, #2498)`, (t) => {
      const project = branchFixture(t, defaultBranch);
      ok(project, 'quick/02-new-task');
      assert.equal(current(project), 'quick/02-new-task');
      assert.equal(head(project), head(project, `origin/${defaultBranch}`));
      assert.equal(gitIn(project, ['config', '--default', '', '--get', 'branch.quick/02-new-task.merge']), '');
    });
  }

  test('row 30: a new branch forks off git.base_branch when it is set, not off origin/HEAD (#1146)', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['checkout', '-q', '-b', 'develop', 'origin/trunk']);
    commitFile(project, 'develop.txt');
    gitIn(project, ['push', '-q', 'origin', 'develop']);
    gitIn(project, ['checkout', '-q', 'quick/01-prev-task']);
    writeConfig(project, { git: { base_branch: 'develop' } });
    ok(project, 'quick/from-develop');
    assert.equal(head(project), head(project, 'origin/develop'));
    assert.notEqual(head(project), head(project, 'origin/trunk'));
  });

  test('row 30: an existing branch is reused as it is', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['checkout', '-q', '-b', 'quick/kept', 'origin/trunk']);
    commitFile(project, 'kept.txt');
    const tip = head(project);
    gitIn(project, ['checkout', '-q', 'quick/01-prev-task']);
    ok(project, 'quick/kept');
    assert.deepEqual([current(project), head(project)], ['quick/kept', tip]);
  });

  test('row 30: a local default branch ahead of origin is left out, with a warning that counts (#2639)', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['checkout', '-q', 'trunk']);
    commitFile(project, 'local1.txt');
    commitFile(project, 'local2.txt');
    const out = ok(project, 'quick/ahead');
    assert.deepEqual(warning(out, 'default_ahead'), { code: 'default_ahead', branch: 'trunk', count: 2 });
    assert.equal(head(project), head(project, 'origin/trunk'));
  });

  test('row 30: a dirty tree is carried onto the new branch with a warning', (t) => {
    const project = branchFixture(t);
    fs.writeFileSync(path.join(project.root, 'dirty.txt'), 'dirty\n');
    const out = ok(project, 'quick/dirty');
    assert.ok(warning(out, 'uncommitted_changes'), JSON.stringify(out));
    assert.equal(current(project), 'quick/dirty');
    assert.equal(fs.readFileSync(path.join(project.root, 'dirty.txt'), 'utf8'), 'dirty\n');
    assert.equal(head(project), head(project, 'origin/trunk'));
  });

  test('row 30: a failed fetch uses the local copy of origin/<default>, and stops without one', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['remote', 'set-url', 'origin', path.join(project.home, 'gone.git')]);
    const out = ok(project, 'quick/offline');
    assert.ok(warning(out, 'fetch_failed_local_copy'), JSON.stringify(out));
    assert.equal(current(project), 'quick/offline');

    gitIn(project, ['checkout', '-q', 'quick/01-prev-task']);
    gitIn(project, ['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD']);
    gitIn(project, ['update-ref', '-d', 'refs/remotes/origin/trunk']);
    writeConfig(project, { git: { base_branch: 'trunk' } });
    refused(project, 'quick/none', 'branch_base_unavailable');
    assert.equal(current(project), 'quick/01-prev-task');
    assert.equal(gitIn(project, ['branch', '--list', 'quick/none']), '');
  });

  // #7976, moved from the quick.md block: a failed lookup of the base branch stops before any fetch or switch. The
  // lookup of the verb always names a branch when it succeeds, so there is no empty answer to stop on.
  test('row 30: a base branch that git cannot report refuses the switch and does not use main (#7876)', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['branch', 'main', 'origin/trunk']);
    // The three queries that resolve the base branch cannot be started; every other git call is real.
    const real = childProcess.spawnSync;
    const unanswered = (args) => args.includes('refs/remotes/origin/HEAD')
      || args.join(' ').endsWith('remote show origin') || args.join(' ') === 'branch --list main master';
    const moved = [];
    const spawn = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
      if (command === 'git' && args.some((word) => word === 'fetch' || word === 'checkout')) moved.push(args.join(' '));
      return command === 'git' && unanswered(args)
        ? { error: Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' }), status: null, signal: null, stdout: '', stderr: '' }
        : real(command, args, options);
    });
    refused(project, 'quick/unverified', 'base_branch_unverified');
    spawn.mock.restore();
    assert.deepEqual(moved, []);
    assert.equal(current(project), 'quick/01-prev-task');
    assert.equal(gitIn(project, ['branch', '--list', 'quick/unverified']), '');
  });

  test('row 30: the query of the remote for its default branch stops on a stalled transfer', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD']);
    // An ssh command of the user's own is left as it is, so the row clears it.
    for (const name of ['GIT_SSH_COMMAND', 'GIT_SSH']) {
      const value = process.env[name];
      delete process.env[name];
      t.after(() => { if (value !== undefined) process.env[name] = value; });
    }
    const real = childProcess.spawnSync;
    const asked = [];
    const spawn = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
      if (command === 'git' && args.join(' ').endsWith('remote show origin')) asked.push({ args: args.join(' '), env: options.env });
      return real(command, args, options);
    });
    ok(project, 'quick/limited');
    spawn.mock.restore();
    assert.equal(asked.length, 1);
    assert.match(asked[0].args, /http\.lowSpeedLimit=\d+ -c http\.lowSpeedTime=\d+/);
    assert.match(String(asked[0].env?.GIT_SSH_COMMAND), /BatchMode=yes/);
  });

  // #7888: git.base_branch is read as the name of a branch only.
  for (const [kind, configured] of [
    ['an option', (marker) => `--upload-pack=touch ${marker}`],
    ['a refspec', () => 'trunk:refs/heads/other'],
    // #7976: git permits the name, and GSD refuses it as `git.base-branch` does.
    ['a name that shell text cannot carry', () => 'trunk$x'],
  ]) {
    test(`row 30: a base branch that is ${kind} is refused, and git changes nothing`, (t) => {
      const project = branchFixture(t);
      const marker = path.join(project.home, 'ran').split(path.sep).join('/');
      writeConfig(project, { git: { base_branch: configured(marker) } });
      const before = gitIn(project, ['for-each-ref', '--format=%(refname) %(objectname)']);
      refused(project, 'quick/refused', 'base_branch_unverified');
      assert.equal(fs.existsSync(marker), false);
      assert.equal(gitIn(project, ['for-each-ref', '--format=%(refname) %(objectname)']), before);
      assert.equal(current(project), 'quick/01-prev-task');
    });
  }

  /** The refusal of `git.work-branch <name>`, after a check that git made no branch. */
  function refusalText(project, name, reason) {
    const result = workBranch(project, name);
    assert.equal(result.success, false, result.output);
    const payload = JSON.parse(result.error.trim().split('\n').pop());
    assert.equal(payload.reason, reason, result.error);
    assert.equal(current(project), 'quick/01-prev-task');
    return payload.message;
  }

  // #7976: the shell text check comes before git's, so each such value gets the same words and remedy.
  for (const base of ['trunk\\x', 'trunk\nx', 'trunk\rx', 'trunk\u0000x']) {
    test(`row 30: the base branch ${JSON.stringify(base)} is refused as text that a shell call cannot hold`, (t) => {
      const project = branchFixture(t);
      writeConfig(project, { git: { base_branch: base } });
      const message = refusalText(project, 'quick/refused', 'base_branch_unverified');
      assert.match(message, /^The setting git\.base_branch .* must not contain .* Change the setting/);
    });
  }

  for (const name of ['quick/a$b', 'quick/a`b', 'quick/a"b', "quick/a'b"]) {
    test(`row 30: the typed branch name ${JSON.stringify(name)} is refused`, (t) => {
      const project = branchFixture(t);
      assert.match(refusalText(project, name, 'usage'), /^Branch name .* must not contain /);
    });
  }

  // `@{-1}` stands for another branch, and `HEAD` for the current one.
  for (const name of ['HEAD', '@{-1}']) {
    test(`row 30: ${name} is not a branch name`, (t) => {
      const project = branchFixture(t);
      assert.match(refusalText(project, name, 'usage'), /not a branch name/);
    });
  }

  // git reads `@` as HEAD, also where a branch of that name is there.
  test('row 30: @ is not a branch name, also where a branch @ is there', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['update-ref', 'refs/heads/@', 'HEAD']);
    assert.match(refusalText(project, '@', 'usage'), /not a branch name/);
  });

  test('row 30: the fetch of a plain base branch updates origin/<base>, and the new branch starts there', (t) => {
    const project = branchFixture(t);
    const other = path.join(project.home, 'other');
    gitIn(project, ['clone', '-q', path.join(project.home, 'origin.git'), other]);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'newer'], other);
    gitIn(project, ['push', '-q', 'origin', 'trunk'], other);
    const tip = gitIn(project, ['rev-parse', 'HEAD'], other);
    ok(project, 'quick/newer');
    assert.equal(head(project, 'origin/trunk'), tip);
    assert.equal(head(project), tip);
  });
});

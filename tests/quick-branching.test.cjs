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
const { readFileNormalized } = require('./helpers.cjs');
const { commandsOf } = require('./helpers/gsd-run-calls.cjs');
const { makeProject, writeConfig, gitIn, ok, refused } = require('./helpers/quick-run-cli.cjs');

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
const workBranch = (name) => ['query', 'git.work-branch', name];

describe('quick workflow: branching support', () => {
  test('init parse list includes branch_name', () => {
    const lines = readFileNormalized(QUICK_PATH).split('\n');
    const start = lines.findIndex((line) => /^\*\*Step 2:\s*Initialize\*\*\s*$/.test(line));
    assert.notEqual(start, -1, 'quick.md should contain a "Step 2: Initialize" section');
    const next = lines.findIndex((line, i) => i > start && /^\*\*Step \d+(?:\.\d+)?:\s/.test(line));
    assert.ok(lines.slice(start + 1, next === -1 ? lines.length : next).some((line) => /\bbranch_name\b/.test(line)));
  });

  test('Step 2.5 makes the git.work-branch call, before Step 3 creates the task directory', () => {
    const lines = readFileNormalized(QUICK_PATH).split('\n');
    const at = (heading) => lines.findIndex((line) => heading.test(line));
    const branching = at(/^\*\*Step 2\.5:\s*Handle quick-task branching\*\*\s*$/);
    const createDir = at(/^\*\*Step 3:\s*Create task directory\*\*\s*$/);
    assert.ok(branching !== -1 && createDir > branching, `${branching} ${createDir}`);
    const calls = commandsOf({ lines: lines.slice(branching, createDir).map((text, i) => ({ text, no: branching + i + 1 })) });
    assert.ok(calls.some(({ words }) => words.some((word) => word === 'git.work-branch')));
  });

  for (const defaultBranch of ['main', 'trunk']) {
    test(`row 30: a new branch forks off origin/${defaultBranch} and follows no upstream (#2916, #2498)`, (t) => {
      const project = branchFixture(t, defaultBranch);
      ok(project, workBranch('quick/02-new-task'));
      assert.equal(current(project), 'quick/02-new-task');
      assert.equal(head(project), head(project, `origin/${defaultBranch}`));
      assert.equal(gitIn(project, ['config', '--default', '', '--get', 'branch.quick/02-new-task.merge']), '');
    });
  }

  test('row 30: an existing branch is reused as it is', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['checkout', '-q', '-b', 'quick/kept', 'origin/trunk']);
    commitFile(project, 'kept.txt');
    const tip = head(project);
    gitIn(project, ['checkout', '-q', 'quick/01-prev-task']);
    ok(project, workBranch('quick/kept'));
    assert.deepEqual([current(project), head(project)], ['quick/kept', tip]);
  });

  test('row 30: a local default branch ahead of origin is left out, with a warning that counts (#2639)', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['checkout', '-q', 'trunk']);
    commitFile(project, 'local1.txt');
    commitFile(project, 'local2.txt');
    const out = ok(project, workBranch('quick/ahead'));
    assert.match(JSON.stringify(out), /trunk is 2 ahead[^"]*#2639/);
    assert.equal(head(project), head(project, 'origin/trunk'));
  });

  test('row 30: a dirty tree is carried onto the new branch with a warning', (t) => {
    const project = branchFixture(t);
    fs.writeFileSync(path.join(project.root, 'dirty.txt'), 'dirty\n');
    const out = ok(project, workBranch('quick/dirty'));
    assert.match(JSON.stringify(out), /Uncommitted changes/);
    assert.equal(current(project), 'quick/dirty');
    assert.equal(fs.readFileSync(path.join(project.root, 'dirty.txt'), 'utf8'), 'dirty\n');
    assert.equal(head(project), head(project, 'origin/trunk'));
  });

  test('row 30: a failed fetch uses the local copy of origin/<default>, and stops without one', (t) => {
    const project = branchFixture(t);
    gitIn(project, ['remote', 'set-url', 'origin', path.join(project.home, 'gone.git')]);
    const out = ok(project, workBranch('quick/offline'));
    assert.match(JSON.stringify(out), /local copy/);
    assert.equal(current(project), 'quick/offline');

    gitIn(project, ['checkout', '-q', 'quick/01-prev-task']);
    gitIn(project, ['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD']);
    gitIn(project, ['update-ref', '-d', 'refs/remotes/origin/trunk']);
    writeConfig(project, { git: { base_branch: 'trunk' } });
    refused(project, workBranch('quick/none'), /#2916/);
    assert.equal(current(project), 'quick/01-prev-task');
    assert.equal(gitIn(project, ['branch', '--list', 'quick/none']), '');
  });
});

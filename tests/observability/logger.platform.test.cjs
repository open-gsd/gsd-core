'use strict';

/**
 * #7891: the audit trail cases that need a real operating system (the sibling of logger.test.cjs).
 *
 * - "a .planning link into another repository leaves the trail out of that repository": creates a
 *   directory symlink; creation needs privilege on Windows (symlink-keyword).
 * - "a trail that is a symbolic link is not written through" (existing target, dangling link):
 *   creates file symlinks (symlink-keyword).
 * - "a FIFO at the trail path is refused": runs POSIX mkfifo (process-platform).
 * - "a planted bare .planning with a linked info/exclude" (bare = true and bare = false): creates a file
 *   symlink (symlink-keyword).
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempDir, createTempGitProject, runGsdTools, runGsdToolsCaptured } = require('../helpers.cjs');
const { gitOrThrow } = require('../helpers/git-fixture.cjs');
const { runHook } = require('../helpers/process-seam.cjs');

const TRAIL = '.gsd-trace.jsonl';
const SKIP_ON_WINDOWS = process.platform === 'win32' ? 'symlink and FIFO creation need POSIX rights' : false;
const warning = (message) => ({ level: 'warn', source: 'DispatchLogger', message: `audit file write failed: ${message}` });

describe('audit trail file: links and special files (#7891)', { skip: SKIP_ON_WINDOWS }, () => {
  let savedEnv;
  let dirs;

  beforeEach(() => {
    savedEnv = Object.entries(process.env).filter(([key]) => key.startsWith('GSD_'));
    for (const [key] of savedEnv) delete process.env[key];
    dirs = [];
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GSD_')) delete process.env[key];
    }
    for (const [key, value] of savedEnv) process.env[key] = value;
    for (const dir of dirs.reverse()) cleanup(dir);
  });

  function track(dir) {
    dirs.push(dir);
    return dir;
  }

  function auditOn(planningDir) {
    fs.mkdirSync(planningDir, { recursive: true });
    fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({ audit: { enabled: true } }));
  }

  const trailOf = (dir) => path.join(dir, '.planning', TRAIL);
  const warnings = (result) => result.stderr.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

  /** A project with one plain run behind it, and then no trail file. */
  function projectAfterOneRun() {
    const project = track(createTempDir('gsd-7891-special-'));
    auditOn(path.join(project, '.planning'));
    const plain = runGsdToolsCaptured(['phases', 'list'], project);
    fs.unlinkSync(trailOf(project));
    return { project, plain };
  }

  test('a .planning link into another repository leaves the trail out of that repository', () => {
    const project = track(createTempGitProject('gsd-7891-git-'));
    const other = track(createTempGitProject('gsd-7891-other-'));
    const shared = path.join(other, 'shared');
    auditOn(shared);
    cleanup(path.join(project, '.planning'));
    fs.symlinkSync(shared, path.join(project, '.planning'), 'dir');

    runGsdTools(['phases', 'list'], project);

    assert.equal(fs.existsSync(path.join(shared, TRAIL)), true, 'a linked .planning folder stays allowed');
    gitOrThrow(['add', 'shared/'], { cwd: other });
    const files = gitOrThrow(['ls-files'], { cwd: other }).split(/\r?\n/);
    assert.ok(files.includes('shared/config.json'), 'control: the add staged the shared folder');
    assert.equal(files.includes(`shared/${TRAIL}`), false);
  });

  for (const [label, initial] of [['existing target', 'keep\n'], ['dangling link', null]]) {
    test(`a trail that is a symbolic link is not written through (${label})`, () => {
      const { project, plain } = projectAfterOneRun();
      const target = path.join(track(createTempDir('gsd-7891-target-')), 'target');
      if (initial !== null) fs.writeFileSync(target, initial);
      fs.symlinkSync(target, trailOf(project));

      const linked = runGsdToolsCaptured(['phases', 'list'], project);

      assert.equal(linked.exitCode, plain.exitCode);
      assert.equal(linked.stdout, plain.stdout);
      assert.deepEqual(warnings(linked), [warning('audit file is a symbolic link')]);
      if (initial === null) assert.equal(fs.existsSync(target), false);
      else assert.equal(fs.readFileSync(target, 'utf8'), initial);
    });
  }

  test('a FIFO at the trail path is refused', (t) => {
    const { project, plain } = projectAfterOneRun();
    const made = runHook(trailOf(project), [], { interpreter: 'mkfifo' });
    assert.equal(made.exitCode, 0, made.stderr);
    // A reader that is already open: a wrong append finishes at once and cannot hang the test.
    const reader = fs.openSync(trailOf(project), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    t.after(() => fs.closeSync(reader));

    const refused = runGsdToolsCaptured(['phases', 'list'], project);

    assert.equal(refused.exitCode, plain.exitCode);
    assert.equal(refused.stdout, plain.stdout);
    assert.deepEqual(warnings(refused), [warning('audit file is not a regular file')]);
  });

  for (const bare of [true, false]) test(`a planted bare .planning with a linked info/exclude (bare = ${bare}): the target is unchanged`, () => {
    const project = track(createTempGitProject('gsd-7891-bare-'));
    const planning = path.join(project, '.planning');
    const target = path.join(track(createTempDir('gsd-7891-target-')), 'target');
    fs.writeFileSync(target, 'keep\n');
    auditOn(planning);
    const plain = runGsdToolsCaptured(['phases', 'list'], project);
    fs.unlinkSync(trailOf(project));
    for (const folder of ['objects', 'refs', 'info']) fs.mkdirSync(path.join(planning, folder), { recursive: true });
    fs.writeFileSync(path.join(planning, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(planning, 'config'), `[core]\n\tbare = ${bare}\n`);
    fs.symlinkSync(target, path.join(planning, 'info', 'exclude'));

    const planted = runGsdToolsCaptured(['phases', 'list'], project);

    assert.equal(planted.exitCode, plain.exitCode);
    assert.equal(planted.stdout, plain.stdout);
    assert.equal(planted.stderr, '');
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep\n');
  });
});

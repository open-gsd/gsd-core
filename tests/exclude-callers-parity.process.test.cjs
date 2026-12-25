'use strict';

/**
 * Parity between the callers of the shared `excludeFromGit` writer (#5505, #5551): the
 * state.json publisher, the milestone claim and the per-session record. Each must respect
 * the user's decision about the file (a negation, in any spelling git reads as naming it),
 * edit only a repo that owns the project, and refuse a symlinked exclude file.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempGitProject, cleanup, isolateGitConfigEnv } = require('./helpers.cjs');
const { gitOrThrow, excludeFile, readExclude, isIgnored, canSymlink, symlinkSkip } = require('./helpers/git-fixture.cjs');
const { setEnvForTest } = require('./helpers/isolated-env.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { publishStateContract } = require('../gsd-core/bin/lib/state-contract.cjs');
const { excludeFromGit, ignoreInTree, inspectIgnoreRule } = require('../gsd-core/bin/lib/git-info-exclude.cjs');
const { claimMilestonePhase } = require('../gsd-core/bin/lib/milestone-lock.cjs');
const { writeRecord } = require('../gsd-core/bin/lib/session-store.cjs');

const git = (cwd, ...args) => gitOrThrow(args, { cwd });
const planningDirOf = (cwd) => path.join(cwd, '.planning');
const fixedDeps = () => ({ now: () => 1_700_000_000_000 });

// `isIgnored` asks git, so a developer's global ignore must not reach it (#5470).
let restoreGitConfig;
beforeEach(() => { restoreGitConfig = isolateGitConfigEnv(); });
afterEach(() => restoreGitConfig());

describe('excludeFromGit callers agree, as real git judges it (#5505, #5551)', () => {
  // The deciding rule is read up to 4096 characters; a longer one must not read as "no rule speaks".
  for (const [length, state] of [[4095, 'negated'], [4096, 'negated'], [4097, 'unsafe']]) {
    test(`aNegationOfLength${length}IsNeverReadAsNoRule`, (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      fs.appendFileSync(excludeFile(tmpDir), `!${'*'.repeat(length - 1 - 'state.json'.length)}state.json\n`);
      assert.strictEqual(inspectIgnoreRule(planningDirOf(tmpDir), 'state.json').state, state);
    });
  }

  const spellings = ['!state.json', '!.planning/state.json', '!/.planning/state.json'];

  for (const spelling of spellings) {
    test(`anyNegationSpellingOfTheFileIsRespected:${spelling}`, (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      const exclude = excludeFile(tmpDir);
      fs.appendFileSync(exclude, `${spelling}\n`);
      const before = readExclude(tmpDir);
      publishStateContract(stubProjectContext(tmpDir), fixedDeps());
      assert.strictEqual(readExclude(tmpDir), before, 'publish');
      excludeFromGit(tmpDir, planningDirOf(tmpDir), 'state.json');
      assert.strictEqual(readExclude(tmpDir), before, 'excludeFromGit');
    });

    test(`anyNegationSpellingOfTheLockIsRespected:${spelling.replace('state.json', 'milestone.lock')}`, (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      const exclude = excludeFile(tmpDir);
      fs.appendFileSync(exclude, `${spelling.replace('state.json', 'milestone.lock')}\n`);
      const before = readExclude(tmpDir);
      claimMilestonePhase(stubProjectContext(tmpDir), '1');
      assert.strictEqual(readExclude(tmpDir), before);
    });
  }

  test('aNegationOfAnotherFileNeverSuppressesTheEntry', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.appendFileSync(excludeFile(tmpDir), '!other.json\n!*.log\n');
    publishStateContract(stubProjectContext(tmpDir), fixedDeps());
    assert.ok(isIgnored(tmpDir, '.planning/state.json'));
  });

  test('anEnclosingRepoThatTracksNothingUnderTheProjectIsLeftAlone', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    const before = readExclude(tmpDir);
    assert.strictEqual(publishStateContract(stubProjectContext(sub), fixedDeps()).published, true);
    assert.strictEqual(readExclude(tmpDir), before);
  });

  // A repo rooted at a child named `..cache` is below the project root, not outside it.
  test('aRepoRootedAtADotDotNamedChildOwnsTheProject', (t) => {
    const root = createTempGitProject();
    t.after(() => cleanup(root));
    const nested = path.join(root, '..cache');
    fs.mkdirSync(planningDirOf(nested), { recursive: true });
    git(nested, 'init', '-q');
    assert.strictEqual(excludeFromGit(root, planningDirOf(nested), 'state.json'), true);
    assert.ok(isIgnored(nested, '.planning/state.json'));
  });

  // The probe caps both streams at one byte: git's trace on stderr must not read as a tracked file.
  test('aGitTraceOnStderrNeverMakesAnEnclosingRepoOwnTheProject', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    const before = readExclude(tmpDir);
    setEnvForTest(t, { GIT_TRACE: '1' });
    publishStateContract(stubProjectContext(sub), fixedDeps());
    assert.strictEqual(readExclude(tmpDir), before);
  });

  // The ownership gate lives in excludeFromGit, so the claim obeys it like the publisher (m1).
  test('aMilestoneClaimHonoursRepoOwnership', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    const before = readExclude(tmpDir);
    claimMilestonePhase(stubProjectContext(sub), '1');
    assert.strictEqual(readExclude(tmpDir), before, 'an enclosing repo tracking nothing under the project is left alone');
    fs.writeFileSync(path.join(sub, 'tracked.txt'), 'x');
    git(tmpDir, 'add', '--', path.join(sub, 'tracked.txt'));
    claimMilestonePhase(stubProjectContext(sub), '1');
    assert.ok(isIgnored(tmpDir, 'sub/.planning/milestone.lock'));
  });

  // The per-session record is the third caller: the one gate in excludeFromGit covers it too.
  test('aSessionRecordHonoursRepoOwnership', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    const before = readExclude(tmpDir);
    assert.strictEqual(writeRecord(planningDirOf(sub), { session_id: 's1' }).written, true);
    assert.strictEqual(readExclude(tmpDir), before, 'an enclosing repo tracking nothing under the project is left alone');
    fs.writeFileSync(path.join(sub, 'tracked.txt'), 'x');
    git(tmpDir, 'add', '--', path.join(sub, 'tracked.txt'));
    writeRecord(planningDirOf(sub), { session_id: 's1' });
    assert.ok(isIgnored(tmpDir, 'sub/.planning/sessions'));
  });

  test('aProjectNestedInAnEnclosingRepoThatTracksItGetsTheEntry', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    fs.writeFileSync(path.join(sub, 'tracked.txt'), 'x');
    git(tmpDir, 'add', '--', path.join(sub, 'tracked.txt'));
    publishStateContract(stubProjectContext(sub), fixedDeps());
    assert.ok(isIgnored(tmpDir, 'sub/.planning/state.json'));
  });

  test('aNestedProjectWhoseEnclosingRepoTracksOnlyItsPlanningFilesGetsTheEntry', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    const roadmap = path.join(planningDirOf(sub), 'ROADMAP.md');
    fs.writeFileSync(roadmap, '# Roadmap\n');
    git(tmpDir, 'add', '--', roadmap);
    publishStateContract(stubProjectContext(sub), fixedDeps());
    assert.ok(isIgnored(tmpDir, 'sub/.planning/state.json'));
  });

  test('aProjectRootWithItsOwnGitDirGetsTheEntry', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    git(sub, 'init', '-q');
    publishStateContract(stubProjectContext(sub), fixedDeps());
    assert.ok(isIgnored(sub, '.planning/state.json'));
  });

  // The exclude file is opened the way the committed `.gitignore` is (#5505 review): a symlink is refused, so no caller writes through it.
  test('aSymlinkedExcludeFileIsLeftAloneByEveryCaller', (t) => {
    const tmpDir = createTempGitProject();
    const outside = createTempGitProject();
    t.after(() => { cleanup(tmpDir); cleanup(outside); });
    const exclude = excludeFile(tmpDir);
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'outside-original\n');
    cleanup(exclude);
    if (!canSymlink(target, exclude)) return t.skip(symlinkSkip());
    assert.strictEqual(excludeFromGit(tmpDir, planningDirOf(tmpDir), 'state.json'), false);
    publishStateContract(stubProjectContext(tmpDir), fixedDeps());
    claimMilestonePhase(stubProjectContext(tmpDir), '1');
    writeRecord(planningDirOf(tmpDir), { session_id: 's1' });
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'outside-original\n');
    // control: the same call writes once the link is gone
    fs.unlinkSync(exclude);
    assert.strictEqual(excludeFromGit(tmpDir, planningDirOf(tmpDir), 'state.json'), true);
    assert.ok(isIgnored(tmpDir, '.planning/state.json'));
  });

  // The committed rule writer opens `.gitignore` the way the exclude writer opens its file: a symlink is refused (the new-project command and the migration reach it through the same function).
  test('ignoreInTreeNeverWritesThroughASymlinkedGitignore', (t) => {
    const dir = createTempGitProject();
    const outside = createTempGitProject();
    t.after(() => { cleanup(dir); cleanup(outside); });
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'outside-original\n');
    const rule = path.join(planningDirOf(dir), '.gitignore');
    if (!canSymlink(target, rule)) return t.skip(symlinkSkip());
    assert.strictEqual(ignoreInTree(planningDirOf(dir), 'state.json'), false);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'outside-original\n');
    // control: the same call writes the rule once the link is gone
    fs.unlinkSync(rule);
    assert.strictEqual(ignoreInTree(planningDirOf(dir), 'state.json'), true);
    assert.ok(isIgnored(dir, '.planning/state.json'));
  });

  // Pins the docs: the claim's exclude entry is written whatever commit_docs says.
  test('aMilestoneClaimExcludesTheLockEvenWithCommitDocsFalse', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(planningDirOf(tmpDir), 'config.json'), JSON.stringify({ planning: { commit_docs: false } }));
    claimMilestonePhase(stubProjectContext(tmpDir), '1');
    assert.ok(isIgnored(tmpDir, '.planning/milestone.lock'));
  });
});

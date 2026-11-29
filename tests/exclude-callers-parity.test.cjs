'use strict';

/**
 * Parity between the callers of the shared `excludeFromGit` writer (#5505, #5551): the
 * state.json publisher, the milestone claim and the per-session record. Each must respect
 * the user's decision about the file (a negation, in any spelling git reads as naming it),
 * edit only a repo that owns the project, and refuse a symlinked exclude file.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempGitProject, cleanup } = require('./helpers.cjs');
const { gitOrThrow, excludeFile, readExclude } = require('./helpers/git-fixture.cjs');
const { publishStateContract } = require('../gsd-core/bin/lib/state-contract.cjs');
const { excludeFromGit, ignoreInTree } = require('../gsd-core/bin/lib/git-info-exclude.cjs');
const { claimMilestonePhase } = require('../gsd-core/bin/lib/milestone-lock.cjs');
const { writeRecord } = require('../gsd-core/bin/lib/session-store.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const git = (cwd, ...args) => gitOrThrow(args, { cwd });
const planningDirOf = (cwd) => path.join(cwd, '.planning');
const fixedDeps = () => ({ now: () => 1_700_000_000_000 });

describe('exclude-file fixture helpers', () => {
  test('aRepoWithoutInfoDirReadsAsEmptyAndTakesAnAppend', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    cleanup(path.join(tmpDir, '.git', 'info'));
    assert.strictEqual(readExclude(tmpDir), '');
    fs.appendFileSync(excludeFile(tmpDir), '.planning\n');
    assert.strictEqual(readExclude(tmpDir), '.planning\n');
  });
});

describe('excludeFromGit callers agree (#5505, #5551)', () => {
  const spellings = ['!state.json', '!.planning/state.json', '!/.planning/state.json'];

  for (const spelling of spellings) {
    test(`anyNegationSpellingOfTheFileIsRespected:${spelling}`, (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      const exclude = excludeFile(tmpDir);
      fs.appendFileSync(exclude, `${spelling}\n`);
      const before = readExclude(tmpDir);
      publishStateContract(tmpDir, fixedDeps());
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
      claimMilestonePhase(tmpDir, '1');
      assert.strictEqual(readExclude(tmpDir), before);
    });
  }

  test('aNegationOfAnotherFileNeverSuppressesTheEntry', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.appendFileSync(excludeFile(tmpDir), '!other.json\n!*.log\n');
    publishStateContract(tmpDir, fixedDeps());
    assert.ok(splitLines(readExclude(tmpDir)).includes('/.planning/state.json'));
  });

  test('anEnclosingRepoThatTracksNothingUnderTheProjectIsLeftAlone', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    const before = readExclude(tmpDir);
    assert.strictEqual(publishStateContract(sub, fixedDeps()).published, true);
    assert.strictEqual(readExclude(tmpDir), before);
  });

  // The ownership gate lives in excludeFromGit, so the claim obeys it like the publisher (m1).
  test('milestone claim honours repo ownership', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    const before = readExclude(tmpDir);
    claimMilestonePhase(sub, '1');
    assert.strictEqual(readExclude(tmpDir), before, 'an enclosing repo tracking nothing under the project is left alone');
    fs.writeFileSync(path.join(sub, 'tracked.txt'), 'x');
    git(tmpDir, 'add', '--', path.join(sub, 'tracked.txt'));
    claimMilestonePhase(sub, '1');
    assert.ok(splitLines(readExclude(tmpDir)).includes('/sub/.planning/milestone.lock'));
  });

  // The per-session record is the third caller: the one gate in excludeFromGit covers it too.
  test('session record honours repo ownership', (t) => {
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
    assert.ok(splitLines(readExclude(tmpDir)).includes('/sub/.planning/sessions'));
  });

  test('aProjectNestedInAnEnclosingRepoThatTracksItGetsTheEntry', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    fs.writeFileSync(path.join(sub, 'tracked.txt'), 'x');
    git(tmpDir, 'add', '--', path.join(sub, 'tracked.txt'));
    publishStateContract(sub, fixedDeps());
    assert.ok(splitLines(readExclude(tmpDir)).includes('/sub/.planning/state.json'));
  });

  test('aNestedProjectWhoseEnclosingRepoTracksOnlyItsPlanningFilesGetsTheEntry', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    const roadmap = path.join(planningDirOf(sub), 'ROADMAP.md');
    fs.writeFileSync(roadmap, '# Roadmap\n');
    git(tmpDir, 'add', '--', roadmap);
    publishStateContract(sub, fixedDeps());
    assert.ok(splitLines(readExclude(tmpDir)).includes('/sub/.planning/state.json'));
  });

  test('aProjectRootWithItsOwnGitDirGetsTheEntry', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    git(sub, 'init', '-q');
    publishStateContract(sub, fixedDeps());
    assert.ok(splitLines(readExclude(sub)).includes('/.planning/state.json'));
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
    try {
      fs.symlinkSync(target, exclude);
    } catch (err) {
      if (err.code === 'EPERM') return t.skip('creating a symlink needs a privilege on this platform');
      throw err;
    }
    assert.strictEqual(excludeFromGit(tmpDir, planningDirOf(tmpDir), 'state.json'), false);
    publishStateContract(tmpDir, fixedDeps());
    claimMilestonePhase(tmpDir, '1');
    writeRecord(planningDirOf(tmpDir), { session_id: 's1' });
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'outside-original\n');
    // control: the same call writes once the link is gone
    fs.unlinkSync(exclude);
    assert.strictEqual(excludeFromGit(tmpDir, planningDirOf(tmpDir), 'state.json'), true);
    assert.ok(splitLines(readExclude(tmpDir)).includes('/.planning/state.json'));
  });

  // The committed rule writer opens `.gitignore` the way the exclude writer opens its file: a symlink is refused (the new-project command and the migration reach it through the same function).
  test('ignoreInTreeNeverWritesThroughASymlinkedGitignore', (t) => {
    const dir = createTempGitProject();
    const outside = createTempGitProject();
    t.after(() => { cleanup(dir); cleanup(outside); });
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'outside-original\n');
    const rule = path.join(planningDirOf(dir), '.gitignore');
    try {
      fs.symlinkSync(target, rule);
    } catch (err) {
      if (err.code === 'EPERM') return t.skip('creating a symlink needs a privilege on this platform');
      throw err;
    }
    assert.strictEqual(ignoreInTree(planningDirOf(dir), 'state.json'), false);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'outside-original\n');
    // control: the same call writes the rule once the link is gone
    fs.unlinkSync(rule);
    assert.strictEqual(ignoreInTree(planningDirOf(dir), 'state.json'), true);
    assert.strictEqual(fs.readFileSync(rule, 'utf8'), '/state.json\n');
  });

  // Pins the docs: the claim's exclude entry is written whatever commit_docs says.
  test('aMilestoneClaimExcludesTheLockEvenWithCommitDocsFalse', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(planningDirOf(tmpDir), 'config.json'), JSON.stringify({ planning: { commit_docs: false } }));
    claimMilestonePhase(tmpDir, '1');
    assert.ok(splitLines(readExclude(tmpDir)).includes('/.planning/milestone.lock'));
  });
});

// The changeset is the user-facing statement of which callers edit the exclude file only inside an owning repo.
describe('the changeset names every excludeFromGit caller', () => {
  test('the milestone claim and the session record appear beside the ownership gate', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', '.changeset', 'quiet-state-cache.md'), 'utf8');
    assert.match(text, /the milestone claim and the session record likewise edit `\.git\/info\/exclude` only when the enclosing repo tracks a file under the project/);
  });
});

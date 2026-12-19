'use strict';

/**
 * The `isGitIgnored` probe of the `commit_docs` ignore tier (#5505). A process file because git's own
 * ignore answer is the subject.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

const { createTempGitProject, cleanup, isolateGitConfigEnv } = require('./helpers.cjs');
const { setEnvForTest } = require('./helpers/isolated-env.cjs');
const { interceptGit, excludeFile, fakeGit } = require('./helpers/git-fixture.cjs');
const { isGitIgnored, loadConfig, _warnedConfigKeys } = require('../gsd-core/bin/lib/config-loader.cjs');

describe('isGitIgnored (#5505): real git decides what is ignored', () => {
  // git answers here, so a developer's global ignore must not reach it (#5470).
  let restoreGitConfig;
  beforeEach(() => { restoreGitConfig = isolateGitConfigEnv(); });
  afterEach(() => restoreGitConfig());

  // #5505: the cwd repo, not an inherited GIT_DIR, decides what is ignored (git hooks export GIT_DIR).
  for (const [name, cwdIgnores, expected] of [['otherRepoIgnoresOnly', false, false], ['cwdRepoIgnoresOnly', true, true]]) {
    test(`isGitIgnoredIgnoresInheritedGitDir:${name}`, (t) => {
      const tmpDir = createTempGitProject();
      const other = createTempGitProject();
      t.after(() => { cleanup(tmpDir); cleanup(other); });
      fs.appendFileSync(excludeFile(cwdIgnores ? tmpDir : other), '.planning\n');
      setEnvForTest(t, { GIT_DIR: path.join(other, '.git') });
      assert.strictEqual(isGitIgnored(stubProjectContext(tmpDir), '.planning'), expected);
    });
  }

  // loadConfig's own commit_docs (no explicit value) is tiers 2-4 of the one resolver, with the manifest default as tier 2.
  for (const [name, config, ignored, expected] of [
    ['defaultOnNotIgnored', {}, false, true],
    ['defaultOnIgnored', {}, true, false],
    ['explicitTrueIgnoredStaysTrue', { commit_docs: true }, true, true],
    ['explicitFalseNotIgnored', { commit_docs: false }, false, false],
    ['nestedPlanningFalse', { planning: { commit_docs: false } }, false, false],
  ]) {
    test(`loadConfigCommitDocsMatchesTheTierResolver:${name}`, (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify(config));
      if (ignored) fs.appendFileSync(excludeFile(tmpDir), '.planning\n');
      assert.strictEqual(loadConfig(stubProjectContext(tmpDir), { persist: false, quiet: true }).commit_docs, expected);
    });
  }

  test('aTimedOutCheckIgnoreIsNotCached', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.appendFileSync(excludeFile(tmpDir), '.planning\n');
    let timeouts = 0;
    interceptGit(t, (args, _opts, fn) => {
      if (timeouts > 0 || fn !== 'spawnSync' || !args.includes('check-ignore')) return undefined;
      timeouts += 1;
      return { ...fakeGit(), status: null, signal: 'SIGTERM', output: null, error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
    });
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    // A quiet config read probes too, and prints nothing.
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), '{}');
    loadConfig(stubProjectContext(tmpDir), { persist: false, quiet: true });
    assert.strictEqual(timeouts, 1);
    assert.strictEqual(stderr.mock.callCount(), 0);
    timeouts = 0;
    assert.strictEqual(isGitIgnored(stubProjectContext(tmpDir), '.planning'), false); // fail open
    assert.strictEqual(stderr.mock.callCount(), 1);
    stderr.mock.restore();
    assert.strictEqual(timeouts, 1);
    // ADR-1411: the fallback is visible, one stderr diagnostic per path.
    assert.ok([..._warnedConfigKeys].includes(`${tmpDir}::.planning::git-ignore-timeout`));
    assert.strictEqual(isGitIgnored(stubProjectContext(tmpDir), '.planning'), true); // the real answer is read, not a cached guess
  });
});

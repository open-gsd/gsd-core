'use strict';

/**
 * `commit_docs` tier resolution in the Config Loader Module (#3587, #5505): the pure
 * `resolveCommitDocsTiers` both `cmdCommit` and the state-contract publisher call, and the
 * `isGitIgnored` probe its ignore tier reads.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const fc = require('fast-check');

const { createTempGitProject, cleanup, isolateGitConfigEnv } = require('./helpers.cjs');
const { setEnvForTest } = require('./helpers/isolated-env.cjs');
const { interceptGit, excludeFile } = require('./helpers/git-fixture.cjs');
const { isGitIgnored, resolveCommitDocsTiers, loadConfig, CONFIG_DEFAULTS } = require('../gsd-core/bin/lib/config-loader.cjs');


describe('resolveCommitDocsTiers (#5505)', () => {
  test('resolveCommitDocsTiersProperty', () => {
    fc.assert(fc.property(
      fc.constantFrom(undefined, true, false),
      fc.constantFrom(undefined, true, false, 0, 'x', null),
      fc.boolean(),
      (override, commitDocs, ignored) => {
        let calls = 0;
        const r = resolveCommitDocsTiers(override, commitDocs, () => { calls += 1; return ignored; });
        if (override !== undefined) {
          assert.deepStrictEqual(r, { resolved: override, source: 'phase' });
          assert.strictEqual(calls, 0);
        } else if (!commitDocs) {
          assert.deepStrictEqual(r, { resolved: false, source: 'config' });
          assert.strictEqual(calls, 0);
        } else {
          assert.deepStrictEqual(r, ignored ? { resolved: false, source: 'gitignore' } : { resolved: true, source: 'default' });
          assert.strictEqual(calls, 1);
        }
      },
    ), { seed: 5505 });
  });
});

describe('isGitIgnored (#5505)', () => {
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
  for (const [name, config, ignored] of [
    ['defaultOnNotIgnored', {}, false],
    ['defaultOnIgnored', {}, true],
    ['explicitTrueIgnoredStaysTrue', { commit_docs: true }, true],
    ['explicitFalseNotIgnored', { commit_docs: false }, false],
    ['nestedPlanningFalse', { planning: { commit_docs: false } }, false],
  ]) {
    test(`loadConfigCommitDocsMatchesTheTierResolver:${name}`, (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify(config));
      if (ignored) fs.appendFileSync(excludeFile(tmpDir), '.planning\n');
      const explicit = config.commit_docs ?? config.planning?.commit_docs;
      // an explicit value wins as written (no ignore probe); otherwise the resolver decides
      const expected = explicit !== undefined ? explicit : resolveCommitDocsTiers(undefined, CONFIG_DEFAULTS.commit_docs, () => isGitIgnored(stubProjectContext(tmpDir), '.planning/')).resolved;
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
      return { status: null, signal: 'SIGTERM', stdout: '', stderr: '', output: null, pid: 0, error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
    });
    assert.strictEqual(isGitIgnored(stubProjectContext(tmpDir), '.planning'), false); // fail open
    assert.strictEqual(timeouts, 1);
    assert.strictEqual(isGitIgnored(stubProjectContext(tmpDir), '.planning'), true); // the real answer is read, not a cached guess
  });
});

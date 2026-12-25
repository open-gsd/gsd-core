'use strict';

/**
 * `commit_docs` resolution in the Config Loader Module (#3587, #5505): the pure
 * `resolveCommitDocsTiers` both `cmdCommit` and the state-contract publisher call, and the
 * scope opt-out `commitDocsOptedOut`. The
 * `isGitIgnored` probe its ignore tier reads is in `commit-docs-ignored.process.test.cjs`.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const fs = require('fs');
const path = require('path');

const { cleanup, createTempDir } = require('./helpers.cjs');
const { setEnvForTest } = require('./helpers/isolated-env.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { resolveCommitDocsTiers, loadConfig, commitDocsOptedOut } = require('../gsd-core/bin/lib/config-loader.cjs');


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

// #5505: commitDocsOptedOut answers for a named scope. It must read a value as off exactly when the commit
// policy's own resolver (resolveCommitDocsTiers) does, for every value shape and scope.
describe('#5505: commitDocsOptedOut agrees with the commit policy resolver', () => {
  const VALUES = [false, 0, null, '', true, 1, 'no', 'false'];
  const SCOPES = [
    { ws: null, project: null, dir: [] },
    { ws: 'alpha', project: null, dir: ['workstreams', 'alpha'] },
    { ws: null, project: 'second-product', dir: ['second-product'] },
    { ws: 'alpha', project: 'second-product', dir: ['second-product', 'workstreams', 'alpha'] },
  ];
  for (const scope of SCOPES) {
    for (const nested of [false, true]) {
      test(`${nested ? 'planning.commit_docs' : 'commit_docs'} in ${scope.dir.join('/') || 'the root'}`, (t) => {
        const tmp = createTempDir('gsd-5505-optout-');
        t.after(() => cleanup(tmp));
        const dir = path.join(tmp, '.planning', ...scope.dir);
        fs.mkdirSync(dir, { recursive: true });
        for (const value of VALUES) {
          fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(nested ? { planning: { commit_docs: value } } : { commit_docs: value }));
          assert.equal(
            commitDocsOptedOut(stubProjectContext(tmp), scope.ws, scope.project),
            !resolveCommitDocsTiers(undefined, value, () => false).resolved,
            `commit_docs ${JSON.stringify(value)}`,
          );
        }
        fs.writeFileSync(path.join(dir, 'config.json'), '{}');
        assert.equal(commitDocsOptedOut(stubProjectContext(tmp), scope.ws, scope.project), false, 'an absent key never opts out');
      });
    }
  }

  // Hostile and layered shapes (CONTRIBUTING.md:830): the answer must equal `!loadConfig(...).commit_docs` for the
  // same scope, whatever the files hold. Each file is a raw string so an unparseable body is a fixture too.
  const OFF = '{"commit_docs":false}';
  const ON = '{"commit_docs":true}';
  const LAYERS = {
    'scoped planning null': { root: ON, scoped: '{"planning":null}' },
    'scoped planning string': { root: '{"planning":{"commit_docs":false}}', scoped: '{"planning":"x"}' },
    'scoped planning array': { root: '{"planning":{"commit_docs":false}}', scoped: '{"planning":[]}' },
    'scoped planning null over root flat off': { root: OFF, scoped: '{"planning":null}' },
    'unparseable scoped file': { root: OFF, scoped: '{not json' },
    'unparseable root file': { root: '{not json', scoped: OFF },
    'nested scoped over flat root': { root: ON, scoped: '{"planning":{"commit_docs":false}}' },
    'flat scoped over nested root': { root: '{"planning":{"commit_docs":false}}', scoped: ON },
    'scoped empty falls to the root value': { root: OFF, scoped: '{}' },
    'scoped file absent': { root: OFF, scoped: null },
    'both absent': { root: null, scoped: null },
    'global off under a scoped file with no key': { root: null, scoped: '{}', global: OFF },
    'global nested off under a scoped file with no key': { root: null, scoped: '{}', global: '{"planning":{"commit_docs":false}}' },
    'root on over global off': { root: ON, scoped: '{}', global: OFF },
    'global off, no project config': { root: null, scoped: null, global: OFF },
    'scoped file absent, project config off over root on': { root: ON, scoped: null, project: OFF },
    'scoped file absent, project config on over root off': { root: OFF, scoped: null, project: ON },
  };
  for (const [name, layer] of Object.entries(LAYERS)) {
    for (const scope of SCOPES) {
      test(`${name} in ${scope.dir.join('/') || 'the root'} agrees with loadConfig`, (t) => {
        const tmp = createTempDir('gsd-5505-ladder-');
        t.after(() => cleanup(tmp));
        const put = (dir, body) => {
          if (body === null) return;
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'config.json'), body);
        };
        put(path.join(tmp, '.planning'), layer.root);
        if (scope.project) put(path.join(tmp, '.planning', scope.project), layer.project ?? null);
        put(path.join(tmp, '.planning', ...scope.dir), layer.scoped);
        fs.mkdirSync(path.join(tmp, '.planning', ...scope.dir), { recursive: true });
        const home = path.join(tmp, 'gsd-home');
        fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
        if (layer.global) fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), layer.global);
        setEnvForTest(t, { GSD_HOME: home, GSD_WORKSTREAM: scope.ws ?? undefined, GSD_PROJECT: scope.project ?? undefined });
        assert.equal(
          commitDocsOptedOut(stubProjectContext(tmp), scope.ws, scope.project),
          !loadConfig(stubProjectContext(tmp), { persist: false, quiet: true }).commit_docs,
        );
      });
    }
  }

  test('a traversal-shaped workstream name opts out of nothing', (t) => {
    const tmp = createTempDir('gsd-5505-traversal-');
    t.after(() => cleanup(tmp));
    fs.mkdirSync(path.join(tmp, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), OFF);
    assert.equal(commitDocsOptedOut(stubProjectContext(tmp), '../x', null), false);
  });
});

'use strict';

/**
 * `commit_docs` tier resolution in the Config Loader Module (#3587, #5505): the pure
 * `resolveCommitDocsTiers` both `cmdCommit` and the state-contract publisher call. The
 * `isGitIgnored` probe its ignore tier reads is in `commit-docs-ignored.process.test.cjs`.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const { resolveCommitDocsTiers } = require('../gsd-core/bin/lib/config-loader.cjs');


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

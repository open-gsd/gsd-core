'use strict';

/**
 * The install manifest against the install-tree fixtures, which are walked from a real
 * install: for each fixture, what the manifest plans for that cell is what was walked (#6052).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MANIFEST_FAMILIES, extraEmitRootsFor, isExcludedFromInstallWalk } = require('./helpers/install-shared.cjs');

const ROOT = path.resolve(__dirname, '..');
const MANIFEST = path.join(ROOT, 'docs', 'INSTALL-MANIFEST.json');
const FIXTURES = path.join(__dirname, 'fixtures', 'install-tree');

// What each condition of the plan amounts to on the fresh install the fixtures are walked from.
const HOLDS_ON_FRESH_INSTALL = {
  'agents-md-writable': true,
  'antigravity-hook-to-register': true,
  'codex-hooks-feature-enabled': true,
  'hooks-staged-and-marker-not-foreign': true,
  'instructions-template-present': true,
  'marker-not-foreign': true,
  'mcp-config-parseable': true,
  'no-jsonc-config': true,
  'not-test-mode': true,
  'settings-file-parseable': true,
  'jsonc-config-present': false,
  'legacy-commands-gsd-dev-preferences-nonempty': false,
  'legacy-dev-preferences-not-migrated': false,
  'shared-settings-hold-gsd-entries': false,
  'user-dev-preferences-present': false,
  'user-file-present': false,
  'windows-and-codex-hooks-feature-enabled': false,
};

describe('install manifest and install-tree fixtures', () => {
  for (const { name, runtime, scope } of MANIFEST_FAMILIES) {
    test(name, () => {
      const { expandCell } = require('../scripts/gen-install-manifest.cjs');
      const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
      const prefixMode = scope === 'global' ? 'home-relative' : 'absolute';
      const { paths } = expandCell(manifest, { runtime, scope, profile: 'full', prefixMode });
      const walkRoots = ['<CONFIG_DIR>', ...extraEmitRootsFor(runtime, scope, '<HOME>')]
        .map((root) => `${root.split('\\').join('/')}/`);

      const planned = new Set();
      for (const [dest, condition] of paths) {
        if (condition !== null) {
          assert.ok(Object.hasOwn(HOLDS_ON_FRESH_INSTALL, condition), `unknown condition ${condition} on ${dest}`);
          if (!HOLDS_ON_FRESH_INSTALL[condition]) continue;
        }
        const root = walkRoots.find((candidate) => dest.startsWith(candidate));
        if (root !== undefined && !isExcludedFromInstallWalk(dest.slice(root.length))) {
          planned.add(dest.slice(root.length));
        }
      }
      const walked = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
      assert.deepEqual([...planned].sort(), [...walked].sort());
    });
  }
});

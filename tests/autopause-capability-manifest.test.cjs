'use strict';

/**
 * #7026 (ADR-7025 Decision 1): the autopause manifest owns the activation key and the eight config keys, declares no
 * hooks of its own (hooks/hooks.json owns registration), and is claude-only and default off.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'capabilities', 'autopause', 'capability.json'), 'utf8'));
const registry = require('../gsd-core/bin/lib/capability-registry.cjs');

const KEYS = [
  'autopause.enabled',
  'autopause.threshold_used_pct',
  'autopause.request_interval_minutes',
  'autopause.pending_ttl_minutes',
  'autopause.guard_command',
  'autopause.clear_command',
  'autopause.claim_command',
  'autopause.context_command',
];

describe('autopause manifest', () => {
  test('autopauseManifestShape: id, feature role, activation key, no manifest-owned hooks, claude only', () => {
    assert.equal(manifest.id, 'autopause');
    assert.equal(manifest.role, 'feature');
    assert.equal(manifest.activationKey, 'autopause.enabled');
    assert.deepEqual(manifest.hooks, []);
    assert.deepEqual(manifest.runtimeCompat.supported, ['claude']);
  });

  test('autopauseManifestShape: exactly the eight autopause.* keys, enabled defaults to false', () => {
    assert.deepEqual(Object.keys(manifest.config).sort(), [...KEYS].sort());
    assert.equal(manifest.config['autopause.enabled'].default, false);
  });

  test('autopauseManifestShape: the four command keys say they are read from user defaults and the environment only', () => {
    for (const key of KEYS.filter((k) => k.endsWith('_command'))) {
      assert.match(manifest.config[key].description, /user defaults/i, key);
      assert.equal(manifest.config[key].default, '', key);
    }
  });

  test('autopauseRegistered: the generated registry lists the capability and every key', () => {
    assert.ok(registry.capabilities.autopause, 'capability is in the generated registry');
    for (const key of KEYS) assert.ok(Object.hasOwn(registry.configKeys, key), `${key} is a registered config key`);
  });
});

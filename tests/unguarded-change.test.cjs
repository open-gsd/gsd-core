'use strict';

/**
 * unguarded-change.test.cjs — #7432 (epic #7410).
 *
 * Behavioral: the real generated registry, the pure resolver the host workflows reach through
 * `gsd_run loop render-hooks`, and the shipped code-review.md reviewer-contribution block run under
 * bash against the real CLI. The fragment's prose contract lives in
 * scripts/static-checks/text-contracts/unguarded-change.cjs.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup } = require('./helpers.cjs');
const { createHermeticRoot, isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { span } = require('./helpers/doc-bash-span.cjs');

const { resolveLoopHooks } = require('../gsd-core/bin/lib/loop-resolver.cjs');
const { LOOP_HOST_CONTRACT } = require('../gsd-core/bin/lib/loop-host-contract.cjs');
const { isValidConfigKey, getCapabilityConfigSchema } = require('../gsd-core/bin/lib/config-schema.cjs');
const registry = require('../gsd-core/bin/lib/capability-registry.cjs');

const CAP_ID = 'unguarded-change';
const KEY = 'workflow.unguarded_change';
const DECLARED_POINTS = ['execute:post', 'execute:wave:post'];
const ALL_POINTS = LOOP_HOST_CONTRACT.flatMap((step) => step.points);
const GSD_TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');

const tmpDirs = [];
after(() => { for (const dir of tmpDirs) cleanup(dir); });

function mineAt(point, value) {
  const config = value === undefined ? {} : { workflow: { unguarded_change: value } };
  return resolveLoopHooks({ point, registry, config }).activeHooks.filter((hook) => hook.capId === CAP_ID);
}

/** The single hook the capability emits at `point` when its key is on. */
function enabledHook(point) {
  const hooks = mineAt(point, true);
  assert.equal(hooks.length, 1, `${point} must emit exactly one ${CAP_ID} hook`);
  return hooks[0];
}

describe('unguarded-change: default off', () => {
  for (const point of DECLARED_POINTS) {
    for (const value of [undefined, false, null, 'false', 'off']) {
      test(`emits no hook at ${point} when the key is ${value === undefined ? 'undefined' : JSON.stringify(value)}`, () => {
        assert.deepEqual(mineAt(point, value), []);
      });
    }
  }
});

describe('unguarded-change: enabled', () => {
  for (const point of DECLARED_POINTS) {
    test(`emits one code-reviewer contribution at ${point}`, () => {
      const hook = enabledHook(point);
      assert.equal(hook.kind, 'contribution');
      assert.equal(hook.into, 'code-reviewer');
      assert.equal(hook.when, KEY);
      assert.equal(hook.onError, 'skip');
      assert.equal(typeof hook.fragment.inline, 'string');
      assert.notEqual(hook.fragment.inline.trim(), '', 'the fragment text is resolved into the registry');
    });
  }

  test('emits at exactly the two execute points', () => {
    const emitting = ALL_POINTS.filter((point) => mineAt(point, true).length > 0);
    assert.deepEqual([...emitting].sort(), [...DECLARED_POINTS].sort());
  });

  test('both points carry the same fragment text', () => {
    const [post, wavePost] = DECLARED_POINTS.map((point) => enabledHook(point));
    assert.equal(wavePost.fragment.inline, post.fragment.inline);
  });
});

describe('unguarded-change: config key', () => {
  test('federates as a boolean that defaults to false', () => {
    assert.equal(isValidConfigKey(KEY), true);
    const entry = getCapabilityConfigSchema()[KEY];
    assert.ok(entry, 'capability config schema carries the key');
    assert.equal(entry.type, 'boolean');
    assert.equal(entry.default, false);
  });
});

/**
 * Run the shipped code-review.md block under bash with `gsd_run` bound to the real CLI, in a hermetic
 * project holding `config`. Returns the point the block read and the rules it would hand the reviewer.
 */
function deliver(config) {
  const dir = createHermeticRoot('gsd-unguarded-change-');
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(config), 'utf8');
  const script = [
    'gsd_run() { "$NODE_UNDER_TEST" "$GSD_TOOLS_UNDER_TEST" "$@"; }',
    ...span('gsd-core/workflows/code-review.md', 'REVIEWER_POINT=$(', 'REVIEWER_CONTRIBUTIONS=$('),
    'printf \'%s\\n%s\' "$REVIEWER_POINT" "$REVIEWER_CONTRIBUTIONS"',
    '',
  ].join('\n');
  const result = requireExited(
    runHook('-c', [script], {
      interpreter: 'bash',
      cwd: dir,
      env: isolatedEnv({
        home: dir,
        override: { GSD_HOME: dir, NODE_UNDER_TEST: process.execPath, GSD_TOOLS_UNDER_TEST: GSD_TOOLS },
      }),
    }),
    'unguarded-change delivery',
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const newline = result.stdout.indexOf('\n');
  assert.notEqual(newline, -1, `the block printed no point line: ${result.stdout}`);
  return { point: result.stdout.slice(0, newline), rules: result.stdout.slice(newline + 1) };
}

describe('unguarded-change: delivery through code-review.md', { skip: skipUnless('bash', 'node') }, () => {
  for (const point of DECLARED_POINTS) {
    test(`hands the fragment to the reviewer at ${point} when the key is on`, () => {
      const delivered = deliver({ workflow: { code_review_point: point, unguarded_change: true } });
      const fragment = enabledHook(point).fragment.inline;
      assert.equal(delivered.point, point);
      // Other capabilities may contribute to the same block, so only this fragment's share is pinned.
      assert.equal(delivered.rules.split(fragment).length - 1, 1, 'the fragment is delivered exactly once');
      assert.ok(delivered.rules.startsWith('<capability_review_rules>\n'), delivered.rules);
      assert.ok(delivered.rules.endsWith('\n</capability_review_rules>'), delivered.rules);
    });

    test(`hands the reviewer none of the fragment at ${point} when the key is off or unset`, () => {
      const fragment = enabledHook(point).fragment.inline;
      const off = deliver({ workflow: { code_review_point: point, unguarded_change: false } });
      const unset = deliver({ workflow: { code_review_point: point } });
      assert.equal(off.point, point);
      assert.equal(off.rules.split(fragment).length - 1, 0, 'the fragment is not delivered');
      assert.deepEqual(off, unset);
    });
  }
});

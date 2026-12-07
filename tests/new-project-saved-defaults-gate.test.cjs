'use strict';

// #6683: new-project Step 5 offered "Use as-is" for a defaults.json that held none of the workflow preference
// keys the step labels (an installer-written `resolve_model_ids` / `runtime` only file). The step now computes
// which labelled keys the file holds and takes the fresh path, with one reason line, when there are none.
// Every case runs the bash block the workflow ships.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fc = require('fast-check');

const { extractBashBlockContaining } = require('./helpers/pr-branch-filter.cjs');
const { cleanup } = require('./helpers.cjs');
const { QUICK_SPAWN_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'new-project.md');
const LABELLED = [
  'mode', 'granularity', 'parallelization', 'commit_docs', 'model_profile',
  'workflow.research', 'workflow.plan_check', 'workflow.verifier',
  'plan_review.source_grounding', 'workflow.agent_hint_routing',
];

function gateBlock() {
  return extractBashBlockContaining(fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n'), 'SAVED_PREF_KEYS=');
}

/** Run the shipped gate against a GSD_HOME holding `defaults` (a string, or null for no file). */
function runGate(defaults) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6683-'));
  try {
    if (defaults !== null) {
      fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
      fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), defaults);
    }
    const r = spawnSync('bash', ['-c', `${gateBlock()}\nprintf '\\n@@%s' "$SAVED_PREF_KEYS"`], {
      encoding: 'utf8',
      timeout: QUICK_SPAWN_TIMEOUT_MS,
      env: { ...process.env, GSD_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(r.status, 0, r.stderr);
    const [out, keys] = r.stdout.split('\n@@');
    return { keys: keys === '' ? [] : keys.split(' '), reason: out.trim(), stderr: r.stderr };
  } finally {
    cleanup(home);
  }
}

/** Build a defaults object holding exactly `keys` (dotted keys nest), plus the installer-written ones. */
function defaultsWith(keys) {
  const obj = { resolve_model_ids: 'omit', runtime: 'claude' };
  for (const k of keys) {
    const [a, b] = k.split('.');
    if (b) obj[a] = { ...(obj[a] || {}), [b]: true };
    else obj[a] = 'x';
  }
  return JSON.stringify(obj);
}

describe('#6683 new-project saved-defaults gate', () => {
  test('a missing defaults file keeps the current behavior: no keys, no reason line', () => {
    const r = runGate(null);
    assert.deepEqual(r.keys, []);
    assert.equal(r.reason, '');
  });

  test('a file holding only installer-written keys asks fresh, with one reason line', () => {
    const r = runGate(JSON.stringify({ resolve_model_ids: 'omit', runtime: 'claude' }));
    assert.deepEqual(r.keys, []);
    assert.equal(r.reason.split('\n').length, 1, r.reason);
    assert.match(r.reason, /no workflow preferences/);
  });

  test('limit-1 / limit / limit+1: zero, one and two labelled keys', () => {
    assert.deepEqual(runGate(defaultsWith([])).keys, []);
    assert.deepEqual(runGate(defaultsWith(['mode'])).keys, ['mode']);
    assert.deepEqual(runGate(defaultsWith(['mode', 'workflow.research'])).keys, ['mode', 'workflow.research']);
  });

  test('a subset lists only the keys present and prints no reason', () => {
    const r = runGate(defaultsWith(['granularity', 'plan_review.source_grounding']));
    assert.deepEqual(r.keys, ['granularity', 'plan_review.source_grounding']);
    assert.equal(r.reason, '');
  });

  test('a file with every labelled key lists all ten', () => {
    assert.deepEqual(runGate(defaultsWith(LABELLED)).keys, LABELLED);
  });

  test('a nested workflow object holding no labelled key counts as no preferences', () => {
    const r = runGate(JSON.stringify({ workflow: { unrelated: true }, runtime: 'claude' }));
    assert.deepEqual(r.keys, []);
    assert.match(r.reason, /no workflow preferences/);
  });

  test('a file that is not valid JSON counts as no preferences, with the reason line', () => {
    const r = runGate('{ not json');
    assert.deepEqual(r.keys, []);
    assert.match(r.reason, /no workflow preferences/);
  });

  test('JSON that is not an object, and null values, hold no preferences', () => {
    for (const raw of ['null', '[]', '"x"', '42', 'true', '{"workflow":null,"runtime":"x"}', '{"mode":null}']) {
      const r = runGate(raw);
      assert.deepEqual(r.keys, [], raw);
      assert.match(r.reason, /no workflow preferences/, raw);
    }
  });

  test('an empty file keeps the missing-file behavior: no keys, no reason line', () => {
    const r = runGate('');
    assert.deepEqual(r.keys, []);
    assert.equal(r.reason, '');
  });

  test('property: any subset of the labelled keys is reported exactly, unlabelled keys never are', () => {
    fc.assert(
      fc.property(fc.subarray(LABELLED), (subset) => {
        const expected = LABELLED.filter((k) => subset.includes(k));
        return JSON.stringify(runGate(defaultsWith(subset)).keys) === JSON.stringify(expected);
      }),
      { numRuns: 20 },
    );
  });
});

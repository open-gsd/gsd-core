'use strict';

/**
 * loop-render-hooks.test.cjs — behavioral tests for loop-resolver.cjs.
 *
 * ADR-857 phase 3c.
 * Uses node:test + node:assert/strict.
 * Pure-function tests (resolveLoopHooks, renderLoopHooks) pass registry+config
 * directly — no I/O. End-to-end tests use cmdLoopRenderHooks + a temp project.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// The helper sets the default seed (42) and numRuns (200); an assert may lower numRuns.
const fc = require('./helpers/fast-check-setup.cjs');

const { cleanup, createTempDir, createTempProject, runGsdToolsCaptured } = require('./helpers.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { formatDiagnosticToken } = require('../gsd-core/bin/lib/io.cjs');

const {
  resolveLoopHooks,
  renderLoopHooks,
  resolveActiveHooksForPoint,
  PHASE_DROP,
  _getNestedConfigValue,
  _resolveActivationValue,
  CANONICAL_POINTS_FALLBACK,
  CANONICAL_POINTS,
} = require('../gsd-core/bin/lib/loop-resolver.cjs');

// The real registry for integration tests
const realRegistry = require('../gsd-core/bin/lib/capability-registry.cjs');

// ─── Synthetic registry fixtures ─────────────────────────────────────────────

/**
 * Build a minimal synthetic registry with a single step hook at a given point.
 * Optionally include a configSchema for testing default-based activation.
 */
function makeRegistry({ point = 'plan:pre', steps = [], contributions = [], gates = {}, configSchema = {} } = {}) {
  const byLoopPoint = {};
  for (const p of CANONICAL_POINTS_FALLBACK) {
    byLoopPoint[p] = { steps: [], contributions: [], gates: [] };
  }
  if (steps.length) byLoopPoint[point].steps = steps;
  if (contributions.length) byLoopPoint[point].contributions = contributions;
  if (gates[point]) byLoopPoint[point].gates = gates[point];
  return { byLoopPoint, configSchema };
}

// ─── Temp project helpers ─────────────────────────────────────────────────────

let tmpProjectDir;
// A project with NO .planning/config.json — relies on schema defaults
let tmpEmptyProjectDir;
// A project where ui_phase is explicitly false in root config
let tmpFalseConfigProjectDir;
// Runtime config dir whose surface disables the UI capability
let tmpUiDisabledConfigDir;

before(() => {
  tmpProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-resolver-test-'));
  const planningDir = path.join(tmpProjectDir, '.planning');
  fs.mkdirSync(planningDir, { recursive: true });
  // Write minimal config.json with all UI flags enabled
  fs.writeFileSync(
    path.join(planningDir, 'config.json'),
    JSON.stringify({ workflow: { ui_phase: true, ui_review: true, ui_safety_gate: true } }),
    'utf8',
  );

  // Empty project — no config.json: schema defaults drive activation
  tmpEmptyProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-resolver-empty-'));
  fs.mkdirSync(path.join(tmpEmptyProjectDir, '.planning'), { recursive: true });

  // False config project — ui_phase explicitly false in root config
  tmpFalseConfigProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-resolver-false-'));
  const falseConfigPlanningDir = path.join(tmpFalseConfigProjectDir, '.planning');
  fs.mkdirSync(falseConfigPlanningDir, { recursive: true });
  fs.writeFileSync(
    path.join(falseConfigPlanningDir, 'config.json'),
    JSON.stringify({ workflow: { ui_phase: false, ui_review: false, ui_safety_gate: false } }),
    'utf8',
  );

  tmpUiDisabledConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-resolver-ui-disabled-'));
  fs.writeFileSync(
    path.join(tmpUiDisabledConfigDir, '.gsd-surface.json'),
    JSON.stringify({
      baseProfile: 'full',
      disabledClusters: ['ui'],
      explicitAdds: [],
      explicitRemoves: [],
    }, null, 2),
    'utf8',
  );
});

after(() => {
  if (tmpProjectDir) cleanup(tmpProjectDir);
  if (tmpEmptyProjectDir) cleanup(tmpEmptyProjectDir);
  if (tmpFalseConfigProjectDir) cleanup(tmpFalseConfigProjectDir);
  if (tmpUiDisabledConfigDir) cleanup(tmpUiDisabledConfigDir);
});

// ─── 1. Canonical-point validation ───────────────────────────────────────────

describe('canonical point validation', () => {
  test('all 13 canonical points are accepted by resolveLoopHooks with empty registry', () => {
    const emptyRegistry = makeRegistry();
    const config = {};
    for (const p of CANONICAL_POINTS_FALLBACK) {
      const result = resolveLoopHooks({ point: p, registry: emptyRegistry, config });
      assert.strictEqual(result.point, p);
      assert.deepEqual(result.activeHooks, []);
    }
  });

  test('13 canonical points total', () => {
    assert.strictEqual(CANONICAL_POINTS_FALLBACK.length, 13);
  });

  test('invalid point throws with a clear message', () => {
    const emptyRegistry = makeRegistry();
    assert.throws(
      () => resolveLoopHooks({ point: 'plan:mid', registry: emptyRegistry, config: {} }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Invalid loop point/);
        assert.match(err.message, /plan:mid/);
        return true;
      },
    );
  });

  test('empty string point throws', () => {
    const emptyRegistry = makeRegistry();
    assert.throws(
      () => resolveLoopHooks({ point: '', registry: emptyRegistry, config: {} }),
      /Invalid loop point/,
    );
  });

  test('close typo throws', () => {
    const emptyRegistry = makeRegistry();
    assert.throws(
      () => resolveLoopHooks({ point: 'plan:pre ', registry: emptyRegistry, config: {} }),
      /Invalid loop point/,
    );
  });

  // FIX 2: non-canonical point rejected even if the registry has it as a byLoopPoint key
  test('non-canonical point in registry byLoopPoint is still rejected', () => {
    // Craft a registry that has a synthetic non-canonical key in byLoopPoint
    const registry = {
      byLoopPoint: {
        // All canonical points (needed so the registry is well-formed)
        ...Object.fromEntries(CANONICAL_POINTS_FALLBACK.map(p => [p, { steps: [], contributions: [], gates: [] }])),
        // A non-canonical key that a malformed registry might inject
        'inject:arbitrary': { steps: [{ capId: 'evil', ref: { skill: 'bad' } }], contributions: [], gates: [] },
      },
    };
    assert.throws(
      () => resolveLoopHooks({ point: 'inject:arbitrary', registry, config: {} }),
      /Invalid loop point/,
    );
  });

  // FIX 2: all 12 canonical points are listed in the error message
  test('invalid point error lists the canonical 13', () => {
    const emptyRegistry = makeRegistry();
    assert.throws(
      () => resolveLoopHooks({ point: 'not:real', registry: emptyRegistry, config: {} }),
      (err) => {
        assert.ok(err instanceof Error);
        for (const p of CANONICAL_POINTS_FALLBACK) {
          assert.ok(err.message.includes(p), `Expected "${p}" in error message: ${err.message}`);
        }
        return true;
      },
    );
  });

  // CANONICAL_POINTS is derived from LOOP_HOST_CONTRACT, not from registry keys
  test('CANONICAL_POINTS and CANONICAL_POINTS_FALLBACK are the same 13 points', () => {
    assert.deepEqual(CANONICAL_POINTS, CANONICAL_POINTS_FALLBACK);
    assert.strictEqual(CANONICAL_POINTS.length, 13);
  });
});

// ─── 2. Activation tests ─────────────────────────────────────────────────────

describe('activation filter', () => {
  test('hook with no "when" is always active', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' } }],
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 1);
    assert.strictEqual(result.activeHooks[0].capId, 'test-cap');
  });

  test('hook with when="mytool.on", config{mytool:{on:true}} → active', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on' }],
    });
    const config = { mytool: { on: true } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 1);
    assert.strictEqual(result.activeHooks[0].kind, 'step');
  });

  test('hook with when="mytool.on", config{mytool:{on:false}} → filtered', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on' }],
    });
    const config = { mytool: { on: false } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('hook with when="mytool.on", config{} (absent key) → filtered', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on' }],
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('hook with when="mytool.on", config{mytool:{}} → filtered (key absent)', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on' }],
    });
    const config = { mytool: {} };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  // FIX 3: non-string `when` → INACTIVE (not always-active)
  test('hook with when=true (boolean) → inactive (FIX 3: malformed non-string when)', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: true }],
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0, 'non-string when=true must be treated as inactive');
  });

  test('hook with when=42 (number) → inactive (FIX 3)', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 42 }],
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0, 'non-string when=42 must be inactive');
  });

  test('hook with when={} (object) → inactive (FIX 3)', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: {} }],
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0, 'non-string when={} must be inactive');
  });

  // FIX 4: configSchema default=true → active with absent config (no cwd → level 4 applies)
  test('configSchema default=true + absent config → active', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on' }],
      configSchema: {
        'mytool.on': { type: 'boolean', default: true, description: 'Enable mytool.' },
      },
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 1, 'schema default=true should activate the hook');
    assert.strictEqual(result.activeHooks[0].capId, 'test-cap');
  });

  // FIX 4: configSchema default=false → inactive with absent config
  test('configSchema default=false + absent config → inactive', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on' }],
      configSchema: {
        'mytool.on': { type: 'boolean', default: false, description: 'Disabled by default.' },
      },
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0, 'schema default=false should keep hook inactive');
  });

  // FIX 4: configSchema default=true but explicit config override=false → inactive (config wins)
  test('configSchema default=true but config override false → inactive (config wins)', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on' }],
      configSchema: {
        'mytool.on': { type: 'boolean', default: true, description: 'Enabled by default.' },
      },
    });
    const config = { mytool: { on: false } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 0, 'explicit config=false overrides schema default=true');
  });
});

// ─── 2b. pointFrom gate (#3661, 50-test-matrix.md Section B) ────────────────

describe('activation filter: pointFrom gate (#3661, matrix Section B)', () => {
  test('B1: isActiveUnchangedForWhenOnlyStepTruthy — when-only step, when truthy → active (unchanged)', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on' }],
    });
    const config = { mytool: { on: true } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 1);
  });

  test('B2: isActiveUnchangedForWhenOnlyStepFalsy — when-only step, when falsy → inactive (unchanged)', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on' }],
    });
    const config = { mytool: { on: false } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('B3: isActiveTrueWhenBothGatesPass — when truthy AND pointFrom matching point → active', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on', pointFrom: 'mytool.point' }],
      configSchema: { 'mytool.point': { type: 'enum', values: ['plan:pre', 'plan:post'], default: 'plan:pre', description: 'x' } },
    });
    const config = { mytool: { on: true } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 1);
  });

  test('B4: isActiveFalseWhenPointFromMismatchesDespiteWhenTrue — AND semantics: pointFrom mismatch wins', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on', pointFrom: 'mytool.point' }],
      configSchema: { 'mytool.point': { type: 'enum', values: ['plan:pre', 'plan:post'], default: 'plan:post', description: 'x' } },
    });
    const config = { mytool: { on: true } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('B5: isActiveFalseWhenWhenFalseDespitePointFromMatch — AND semantics: when short-circuits', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on', pointFrom: 'mytool.point' }],
      configSchema: { 'mytool.point': { type: 'enum', values: ['plan:pre', 'plan:post'], default: 'plan:pre', description: 'x' } },
    });
    const config = { mytool: { on: false } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('B6: resolveLoopHooksSelectsExactlyOneOfTwoPointRegistrations — no cross-point leakage', () => {
    const byLoopPoint = {};
    for (const p of CANONICAL_POINTS_FALLBACK) byLoopPoint[p] = { steps: [], contributions: [], gates: [] };
    byLoopPoint['plan:pre'].steps = [
      { capId: 'test-cap', point: 'plan:pre', ref: { skill: 'a' }, when: 'mytool.on', pointFrom: 'mytool.point' },
    ];
    byLoopPoint['plan:post'].steps = [
      { capId: 'test-cap', point: 'plan:post', ref: { skill: 'a' }, when: 'mytool.on', pointFrom: 'mytool.point' },
    ];
    const registry = {
      byLoopPoint,
      configSchema: { 'mytool.point': { type: 'enum', values: ['plan:pre', 'plan:post'], default: 'plan:pre', description: 'x' } },
    };
    const config = { mytool: { on: true } };
    const resultPre = resolveLoopHooks({ point: 'plan:pre', registry, config });
    const resultPost = resolveLoopHooks({ point: 'plan:post', registry, config });
    assert.strictEqual(resultPre.activeHooks.length, 1, 'point A must have exactly one active hook');
    assert.strictEqual(resultPost.activeHooks.length, 0, 'point B must have no active hooks — no leakage');
  });

  test('B7: resolveLoopHooksBothPointsInactiveOnOutOfEnumValue — fail-closed on a typo', () => {
    const byLoopPoint = {};
    for (const p of CANONICAL_POINTS_FALLBACK) byLoopPoint[p] = { steps: [], contributions: [], gates: [] };
    byLoopPoint['plan:pre'].steps = [
      { capId: 'test-cap', point: 'plan:pre', ref: { skill: 'a' }, when: 'mytool.on', pointFrom: 'mytool.point' },
    ];
    byLoopPoint['plan:post'].steps = [
      { capId: 'test-cap', point: 'plan:post', ref: { skill: 'a' }, when: 'mytool.on', pointFrom: 'mytool.point' },
    ];
    const registry = {
      byLoopPoint,
      configSchema: { 'mytool.point': { type: 'enum', values: ['plan:pre', 'plan:post'], default: 'plan:pre', description: 'x' } },
    };
    const badConfig = { mytool: { on: true, point: 'bogus' } };
    const resultPre = resolveLoopHooks({ point: 'plan:pre', registry, config: badConfig });
    const resultPost = resolveLoopHooks({ point: 'plan:post', registry, config: badConfig });
    assert.strictEqual(resultPre.activeHooks.length, 0, 'an out-of-enum value must not revive the step at either point');
    assert.strictEqual(resultPost.activeHooks.length, 0, 'an out-of-enum value must not revive the step at either point');
  });

  test('B8: isActiveFalseWhenCapabilityInactiveDespitePointFromMatch — capability gate still cascades', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'test-cap', point: 'plan:pre', ref: { skill: 'my-skill' }, when: 'mytool.on', pointFrom: 'mytool.point' }],
      configSchema: { 'mytool.point': { type: 'enum', values: ['plan:pre', 'plan:post'], default: 'plan:pre', description: 'x' } },
    });
    const config = { mytool: { on: true } };
    const capabilityStatesById = new Map([['test-cap', { enabled: true, active: false }]]);
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config, capabilityStatesById });
    assert.strictEqual(
      result.activeHooks.length, 0,
      'capability-level active=false must suppress the hook regardless of pointFrom match',
    );
  });
});

// ─── 3. UI pilot integration tests ───────────────────────────────────────────

describe('UI pilot integration', () => {
  test('plan:pre with workflow.ui_phase=true → ui-phase step active', () => {
    const config = { workflow: { ui_phase: true, ui_review: true, ui_safety_gate: true } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry: realRegistry, config });
    const uiStep = result.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
    assert.ok(uiStep, 'Expected ui step at plan:pre');
    assert.deepEqual(uiStep.ref, { skill: 'ui-phase' });
    assert.ok(Array.isArray(uiStep.produces));
    assert.ok(uiStep.produces.includes('UI-SPEC.md'));
  });

  test('plan:pre with workflow.ui_phase=false → ui-phase step filtered', () => {
    const config = { workflow: { ui_phase: false, ui_review: true, ui_safety_gate: true } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry: realRegistry, config });
    const uiStep = result.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
    assert.strictEqual(uiStep, undefined, 'Expected ui step to be filtered');
  });

  // FIX 4 INVERSION: empty config + real registry → ui-phase IS active (schema default=true)
  test('plan:pre with empty config + real registry → ui-phase step active by default (FIX 4)', () => {
    // realRegistry has configSchema['workflow.ui_phase'].default === true
    // So with no config and no cwd, the schema default kicks in → active
    const result = resolveLoopHooks({ point: 'plan:pre', registry: realRegistry, config: {} });
    const uiStep = result.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
    assert.ok(
      uiStep,
      'Expected ui step to be active by default (configSchema.default=true). Got: ' +
        JSON.stringify(result.activeHooks),
    );
    assert.strictEqual(uiStep.when, 'workflow.ui_phase');
  });

  test('execute:wave:post with workflow.ui_safety_gate=true → ui gate active', () => {
    const config = { workflow: { ui_phase: true, ui_review: true, ui_safety_gate: true } };
    const result = resolveLoopHooks({ point: 'execute:wave:post', registry: realRegistry, config });
    const uiGate = result.activeHooks.find(h => h.capId === 'ui' && h.kind === 'gate');
    assert.ok(uiGate, 'Expected ui gate at execute:wave:post');
    assert.strictEqual(uiGate.blocking, true);
    assert.strictEqual(uiGate.onError, 'halt');
  });

  test('execute:wave:post with workflow.ui_safety_gate=false → ui gate filtered', () => {
    const config = { workflow: { ui_phase: true, ui_review: true, ui_safety_gate: false } };
    const result = resolveLoopHooks({ point: 'execute:wave:post', registry: realRegistry, config });
    const uiGate = result.activeHooks.find(h => h.capId === 'ui' && h.kind === 'gate');
    assert.strictEqual(uiGate, undefined, 'Expected ui gate to be filtered');
  });

  // FIX 4: execute:wave:post with empty config → ui gate active by schema default
  test('execute:wave:post with empty config → ui gate active by schema default', () => {
    const result = resolveLoopHooks({ point: 'execute:wave:post', registry: realRegistry, config: {} });
    const uiGate = result.activeHooks.find(h => h.capId === 'ui' && h.kind === 'gate');
    assert.ok(uiGate, 'Expected ui gate active by default (configSchema.default=true)');
    assert.strictEqual(uiGate.blocking, true);
  });
});

// ─── 3b. #3661 — code-review capability.json + generated registry structural
//         assertions (50-test-matrix.md Section F, rows F2-F3) ────────────────
//
// Loads the REAL generated registry (built by `npm run build:lib` +
// `node scripts/gen-capability-registry.cjs --write`) — no source-grep, this
// is the same `realRegistry` object the "UI pilot integration" tests above
// already use for behavioral (not text) assertions.

describe('#3661: code-review capability.json + generated registry (matrix Section F, F2-F3)', () => {
  test('F2: registryConfigSchemaHasCodeReviewPointEnum', () => {
    const slice = realRegistry.configSchema['workflow.code_review_point'];
    assert.ok(slice, 'registry.configSchema must contain workflow.code_review_point');
    assert.strictEqual(slice.type, 'enum');
    assert.deepStrictEqual(slice.values, ['execute:post', 'execute:wave:post']);
    assert.strictEqual(slice.default, 'execute:post');
    assert.strictEqual(slice.owner, 'code-review');
  });

  test('F3: registryRegistersCodeReviewStepAtBothPoints', () => {
    const postSteps = realRegistry.byLoopPoint['execute:post'].steps;
    const wavePostSteps = realRegistry.byLoopPoint['execute:wave:post'].steps;
    assert.ok(Array.isArray(postSteps), 'execute:post.steps must be an array');
    assert.ok(Array.isArray(wavePostSteps), 'execute:wave:post.steps must be an array');

    const postStep = postSteps.find((s) => s.capId === 'code-review' && s.ref && s.ref.skill === 'code-review');
    const wavePostStep = wavePostSteps.find((s) => s.capId === 'code-review' && s.ref && s.ref.skill === 'code-review');
    assert.ok(postStep, 'execute:post.steps must contain a code-review step. Got: ' + JSON.stringify(postSteps));
    assert.ok(wavePostStep, 'execute:wave:post.steps must contain a code-review step. Got: ' + JSON.stringify(wavePostSteps));
  });

  test('F5: realRegistryProjectsSupportsReviewerLanesOnCodeReviewActiveHook', () => {
    const result = resolveLoopHooks({ point: 'execute:post', registry: realRegistry, config: { workflow: { code_review: true } } });
    const hook = result.activeHooks.find((h) => h.capId === 'code-review' && h.ref && h.ref.skill === 'code-review');
    assert.ok(hook, 'Expected an active code-review hook at execute:post. Got: ' + JSON.stringify(result.activeHooks));
    assert.strictEqual(hook.supportsReviewerLanes, true, 'Expected the real code-review active hook to carry supportsReviewerLanes: true');
  });

  // F4-F7 (CLI-behavioral: gsd_run loop render-hooks / config-set through the real
  // subprocess, against a temp git project) live in tests/code-review.test.cjs's
  // 'CR-CONFIG: config key registration' describe block, alongside the sibling
  // workflow.code_review / workflow.code_review_depth CLI round-trip tests.

});

// ─── #4209 DISP-02: step.supportsReviewerLanes projection (provider-neutral) ──

describe('#4209 DISP-02: step.supportsReviewerLanes projection (provider-neutral)', () => {
  test('projects literal true onto the active hook for a synthetic non-code-review step', () => {
    const registry = makeRegistry({
      point: 'execute:post',
      steps: [{ capId: 'synthetic-reviewer-cap', point: 'execute:post', ref: { skill: 'synthetic-skill' }, supportsReviewerLanes: true }],
    });
    const result = resolveLoopHooks({ point: 'execute:post', registry, config: {} });
    const hook = result.activeHooks.find((h) => h.capId === 'synthetic-reviewer-cap');
    assert.ok(hook, 'Expected the synthetic step to be active');
    assert.strictEqual(hook.supportsReviewerLanes, true);
  });

  test('omitted supportsReviewerLanes is inert (field absent on active hook)', () => {
    const registry = makeRegistry({
      point: 'execute:post',
      steps: [{ capId: 'synthetic-reviewer-cap', point: 'execute:post', ref: { skill: 'synthetic-skill' } }],
    });
    const result = resolveLoopHooks({ point: 'execute:post', registry, config: {} });
    const hook = result.activeHooks.find((h) => h.capId === 'synthetic-reviewer-cap');
    assert.ok(hook, 'Expected the synthetic step to be active');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(hook, 'supportsReviewerLanes'), false, 'Expected no supportsReviewerLanes key when omitted');
  });

  test('literal false is inert (field absent on active hook, not carried as false)', () => {
    const registry = makeRegistry({
      point: 'execute:post',
      steps: [{ capId: 'synthetic-reviewer-cap', point: 'execute:post', ref: { skill: 'synthetic-skill' }, supportsReviewerLanes: false }],
    });
    const result = resolveLoopHooks({ point: 'execute:post', registry, config: {} });
    const hook = result.activeHooks.find((h) => h.capId === 'synthetic-reviewer-cap');
    assert.ok(hook, 'Expected the synthetic step to be active');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(hook, 'supportsReviewerLanes'), false, 'Expected no supportsReviewerLanes key when false');
  });
});

// ─── 4. Ordering tests ────────────────────────────────────────────────────────

describe('hook ordering', () => {
  test('steps appear before contributions before gates', () => {
    const registry = makeRegistry({
      point: 'plan:pre',
      steps: [{ capId: 'c1', point: 'plan:pre', ref: { skill: 'sk1' } }],
      contributions: [{ capId: 'c2', point: 'plan:pre', into: 'planner' }],
      gates: { 'plan:pre': [{ capId: 'c3', point: 'plan:pre', check: { query: 'some-gate' }, blocking: false }] },
    });
    const config = {};
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 3);
    assert.strictEqual(result.activeHooks[0].kind, 'step');
    assert.strictEqual(result.activeHooks[1].kind, 'contribution');
    assert.strictEqual(result.activeHooks[2].kind, 'gate');
  });

  test('within steps, registry order is preserved', () => {
    const registry = makeRegistry({
      point: 'plan:pre',
      steps: [
        { capId: 'cap-a', point: 'plan:pre', ref: { skill: 'a' } },
        { capId: 'cap-b', point: 'plan:pre', ref: { skill: 'b' } },
        { capId: 'cap-c', point: 'plan:pre', ref: { skill: 'c' } },
      ],
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.deepEqual(result.activeHooks.map(h => h.capId), ['cap-a', 'cap-b', 'cap-c']);
  });
});

// ─── 5. Envelope shape ────────────────────────────────────────────────────────

describe('envelope shape', () => {
  test('envelope has point, activeHooks, rendered from renderLoopHooks', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'cap-a', point: 'plan:pre', ref: { skill: 'my-skill' }, produces: ['A.md'], consumes: ['B.md'] }],
    });
    const resolved = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    const rendered = renderLoopHooks(resolved);
    assert.strictEqual(resolved.point, 'plan:pre');
    assert.ok(Array.isArray(resolved.activeHooks));
    assert.strictEqual(typeof rendered, 'string');
  });

  test('empty activeHooks → rendered is non-empty placeholder string', () => {
    const registry = makeRegistry(); // all empty
    const resolved = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    const rendered = renderLoopHooks(resolved);
    assert.strictEqual(resolved.activeHooks.length, 0);
    assert.ok(rendered.length > 0, 'rendered should be a non-empty placeholder');
    assert.match(rendered, /plan:pre/);
  });

  test('rendered contains hook content when hooks are active', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'ui', point: 'plan:pre', ref: { skill: 'ui-phase' }, produces: ['UI-SPEC.md'], consumes: ['CONTEXT.md'], when: 'workflow.ui_phase', onError: 'skip' }],
    });
    const config = { workflow: { ui_phase: true } };
    const resolved = resolveLoopHooks({ point: 'plan:pre', registry, config });
    const rendered = renderLoopHooks(resolved);
    assert.match(rendered, /ui-phase/);
    assert.match(rendered, /ui/);
    assert.match(rendered, /UI-SPEC\.md/);
  });

  test('rendered for UI pilot at plan:pre with all flags on', () => {
    const config = { workflow: { ui_phase: true, ui_review: true, ui_safety_gate: true } };
    const resolved = resolveLoopHooks({ point: 'plan:pre', registry: realRegistry, config });
    const rendered = renderLoopHooks(resolved);
    assert.match(rendered, /ui-phase/);
    assert.match(rendered, /UI-SPEC\.md/);
  });
});

// ─── 6. Malformed registry resilience ────────────────────────────────────────

describe('malformed registry resilience', () => {
  test('missing byLoopPoint → no throw, empty activeHooks', () => {
    const badRegistry = {}; // no byLoopPoint
    // No throw — but point validation falls back to CANONICAL_POINTS_FALLBACK
    const result = resolveLoopHooks({ point: 'plan:pre', registry: badRegistry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('null hook in steps array → skipped', () => {
    const registry = makeRegistry({
      steps: [null, { capId: 'ok', point: 'plan:pre', ref: { skill: 'ok-skill' } }, undefined],
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 1);
    assert.strictEqual(result.activeHooks[0].capId, 'ok');
  });

  test('byLoopPoint[point] missing arrays → no throw, empty result', () => {
    const registry = { byLoopPoint: { 'plan:pre': {} } }; // no steps/contributions/gates keys
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('byLoopPoint[point] has non-array steps → treated as empty', () => {
    const registry = { byLoopPoint: { 'plan:pre': { steps: 'bad', contributions: [], gates: [] } } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('byLoopPoint[point] is null → no throw, empty result', () => {
    const registry = { byLoopPoint: { 'plan:pre': null } };
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0);
  });
});

// ─── 7. Prototype-pollution guard ────────────────────────────────────────────

describe('prototype-pollution guard', () => {
  test('when="__proto__.x" does not pollute Object.prototype', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'attacker', point: 'plan:pre', ref: { skill: 'evil' }, when: '__proto__.x' }],
    });
    const config = { x: 'injected' };
    // Should not throw and should not activate (guard returns found:false)
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config });
    assert.strictEqual(result.activeHooks.length, 0);
    // Object.prototype must not be polluted
    assert.strictEqual(({}).x, undefined);
  });

  test('when="constructor.x" does not pollute', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'attacker', point: 'plan:pre', ref: { skill: 'evil' }, when: 'constructor.x' }],
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('when="prototype.x" does not pollute', () => {
    const registry = makeRegistry({
      steps: [{ capId: 'attacker', point: 'plan:pre', ref: { skill: 'evil' }, when: 'prototype.x' }],
    });
    const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(result.activeHooks.length, 0);
  });

  test('_getNestedConfigValue: __proto__ segment returns found:false', () => {
    const r = _getNestedConfigValue({}, '__proto__.x');
    assert.strictEqual(r.found, false);
  });

  test('_getNestedConfigValue: constructor segment returns found:false', () => {
    const r = _getNestedConfigValue({}, 'constructor.toString');
    assert.strictEqual(r.found, false);
  });

  test('_getNestedConfigValue: normal dotted key traversal works', () => {
    const config = { workflow: { ui_phase: true } };
    const r = _getNestedConfigValue(config, 'workflow.ui_phase');
    assert.strictEqual(r.found, true);
    assert.strictEqual(r.value, true);
  });

  // FIX 4: _resolveActivationValue with cwd pointing to project with __proto__ config key
  test('_resolveActivationValue: raw config with __proto__ key does not pollute', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-resolver-proto2-'));
    try {
      const planningDir = path.join(tmpDir, '.planning');
      fs.mkdirSync(planningDir, { recursive: true });
      fs.writeFileSync(
        path.join(planningDir, 'config.json'),
        '{"__proto__":{"y":"polluted2"}}',
        'utf8',
      );
      const registry = makeRegistry({
        steps: [{ capId: 'test', point: 'plan:pre', ref: { skill: 'sk' }, when: '__proto__.y' }],
      });
      const result = resolveLoopHooks({ point: 'plan:pre', registry, config: {}, cwd: tmpDir });
      assert.strictEqual(result.activeHooks.length, 0, '__proto__ when must be inactive');
      assert.strictEqual(({}).y, undefined, 'Object.prototype.y must not be polluted');
    } finally {
      cleanup(tmpDir);
    }
  });
});

// ─── 7b. Raw config.json override paths (FIX 4) ──────────────────────────────

describe('raw config.json override paths (FIX 4)', () => {
  // FIX 4: user sets workflow.ui_phase=false in root config.json → hook filtered
  test('root config.json with ui_phase=false overrides schema default=true → inactive', () => {
    // tmpFalseConfigProjectDir has .planning/config.json { workflow: { ui_phase: false } }
    const result = resolveLoopHooks({
      point: 'plan:pre',
      registry: realRegistry,
      config: {}, // empty loadConfig result (simulating pre-cutover)
      cwd: tmpFalseConfigProjectDir,
    });
    const uiStep = result.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
    assert.strictEqual(
      uiStep,
      undefined,
      'root config.json override false must beat schema default=true',
    );
  });

  // FIX 4: root config.json with ui_phase=true (explicit) → hook active
  test('root config.json with ui_phase=true → active (raw config read path)', () => {
    // tmpProjectDir has .planning/config.json { workflow: { ui_phase: true } }
    const result = resolveLoopHooks({
      point: 'plan:pre',
      registry: realRegistry,
      config: {}, // empty loadConfig result (simulating pre-cutover)
      cwd: tmpProjectDir,
    });
    const uiStep = result.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
    assert.ok(uiStep, 'root config.json ui_phase=true should activate hook');
  });

  // FIX 4: no config.json at all → falls through to schema default=true → active
  test('no config.json → schema default=true → hook active', () => {
    // tmpEmptyProjectDir has .planning/ directory but no config.json
    const result = resolveLoopHooks({
      point: 'plan:pre',
      registry: realRegistry,
      config: {}, // empty loadConfig result
      cwd: tmpEmptyProjectDir,
    });
    const uiStep = result.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
    assert.ok(uiStep, 'no config.json → schema default=true → hook should be active');
  });

  // FIX 4 (#6032): the raw file read is the resolver's now; a missing layer is silent and a
  // malformed one never throws out of the activation gate.
  test('_resolveActivationValue: no config file anywhere → false, no throw', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-resolver-missing-'));
    try {
      assert.strictEqual(_resolveActivationValue('workflow.ui_phase', {}, tmpDir, {}), false);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('_resolveActivationValue: malformed JSON config.json → false, no throw', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-resolver-malformed-'));
    try {
      fs.mkdirSync(path.join(tmpDir, '.planning'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), '{ invalid json }', 'utf8');
      assert.strictEqual(_resolveActivationValue('workflow.ui_phase', {}, tmpDir, {}), false, 'malformed JSON should resolve to no value');
    } finally {
      cleanup(tmpDir);
    }
  });
});

// ─── 8. Renderer tests ────────────────────────────────────────────────────────

describe('renderLoopHooks', () => {
  test('#5360: every registered skill step renders a shipped capability skill', () => {
    let checked = 0;
    for (const [point, hooks] of Object.entries(realRegistry.byLoopPoint)) {
      for (const step of hooks.steps) {
        if (!step.ref?.skill) continue;
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'capabilities', step.capId, 'capability.json'), 'utf8'));
        assert.ok(manifest.skills.includes(step.ref.skill), `${step.capId} declares ${step.ref.skill}`);
        const rendered = renderLoopHooks({ point, activeHooks: [{ ...step, kind: 'step' }] });
        const id = rendered.split('\n')[0].split('skill:')[1].split(' ')[0];
        const stem = id.slice('gsd-'.length);
        assert.equal(stem, step.ref.skill);
        assert.ok(id.startsWith('gsd-'), `${id} has the shipped skill prefix`);
        assert.ok(fs.existsSync(path.join(__dirname, '..', 'skills', id, 'SKILL.md')), `${id} names a shipped skill`);
        checked += 1;
      }
    }
    assert.ok(checked > 0, 'the real registry must exercise skill dispatch');
  });

  test('skill step renders the invocable id while preserving the bare registry ref', () => {
    const registry = makeRegistry({
      point: 'plan:post',
      steps: [{ capId: 'tracker', point: 'plan:post', ref: { skill: 'beads-sync' } }],
    });
    const resolved = resolveLoopHooks({ point: 'plan:post', registry, config: {} });

    assert.strictEqual(renderLoopHooks(resolved), '### Step 1: skill:gsd-beads-sync (tracker)');
    assert.deepEqual(resolved.activeHooks[0].ref, { skill: 'beads-sync' });
    assert.deepEqual(registry.byLoopPoint['plan:post'].steps[0].ref, { skill: 'beads-sync' });
  });

  test('skill prefix projection is deterministic and does not mutate any hook refs', async () => {
    await fc.assert(fc.property(
      fc.constantFrom(...CANONICAL_POINTS),
      fc.array(
        fc.stringMatching(/^[a-z][a-z0-9-]{0,39}$/).filter((skill) => !skill.startsWith('gsd-')),
        { minLength: 1, maxLength: 8 },
      ),
      (point, skills) => {
        const steps = skills.map((skill, index) => ({ capId: `cap-${index}`, point, ref: { skill } }));
        steps.push(
          { capId: 'agent-cap', point, ref: { agent: 'gsd-phase-researcher' } },
          { capId: 'command-cap', point, ref: { command: 'tracker sync' } },
        );
        const registry = makeRegistry({ point, steps });
        const registryBefore = structuredClone(registry);
        const resolved = resolveLoopHooks({ point, registry, config: {} });
        const resolvedBefore = structuredClone(resolved);
        const expected = [
          ...skills.map((skill, index) => `### Step ${index + 1}: skill:gsd-${skill} (cap-${index})`),
          `### Step ${skills.length + 1}: agent:gsd-phase-researcher (agent-cap)`,
          `### Step ${skills.length + 2}: {"command":"tracker sync"} (command-cap)`,
        ].join('\n\n');

        assert.strictEqual(renderLoopHooks(resolved), expected);
        assert.strictEqual(renderLoopHooks(resolved), expected);
        assert.deepEqual(resolved, resolvedBefore);
        assert.deepEqual(registry, registryBefore);
      },
    ));
  });

  test('step hook renders skill ref, capId, produces, consumes', () => {
    const resolved = {
      point: 'plan:pre',
      activeHooks: [{
        capId: 'ui',
        kind: 'step',
        ref: { skill: 'ui-phase' },
        when: 'workflow.ui_phase',
        produces: ['UI-SPEC.md'],
        consumes: ['CONTEXT.md'],
        onError: 'skip',
      }],
    };
    const rendered = renderLoopHooks(resolved);
    assert.match(rendered, /Step 1/);
    assert.match(rendered, /skill:gsd-ui-phase/);
    assert.match(rendered, /\(ui\)/);
    assert.match(rendered, /UI-SPEC\.md/);
    assert.match(rendered, /CONTEXT\.md/);
    assert.match(rendered, /workflow\.ui_phase/);
    assert.match(rendered, /skip/);
  });

  test('step hook renders agent ref and inline prompt fragment', () => {
    const registry = makeRegistry({
      point: 'plan:pre',
      steps: [{
        capId: 'research',
        point: 'plan:pre',
        ref: { agent: 'gsd-phase-researcher' },
        fragment: { inline: 'Research the phase before planning.' },
        produces: ['RESEARCH.md'],
        consumes: ['CONTEXT.md'],
        onError: 'skip',
      }],
    });
    const resolved = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.deepEqual(resolved.activeHooks[0].fragment, { inline: 'Research the phase before planning.' });

    const rendered = renderLoopHooks(resolved);
    assert.match(rendered, /agent:gsd-phase-researcher/);
    assert.match(rendered, /Research the phase before planning\./);
  });

  test('contribution hook renders into role', () => {
    const resolved = {
      point: 'plan:pre',
      activeHooks: [{
        capId: 'contrib-cap',
        kind: 'contribution',
        into: 'planner',
        fragment: { inline: 'Apply the project-specific planning guardrails.' },
      }],
    };
    const rendered = renderLoopHooks(resolved);
    assert.match(rendered, /contribution/);
    assert.match(rendered, /contrib-cap/);
    assert.match(rendered, /planner/);
    assert.match(rendered, /Apply the project-specific planning guardrails\./);
    assert.match(rendered, /<contribution from="contrib-cap" into="planner">/);
    assert.match(rendered, /<\/contribution>/);
    assert.doesNotMatch(rendered, /<contribution[^>]+\/>/);
  });

  test('resolveLoopHooks preserves contribution fragment data', () => {
    const registry = makeRegistry({
      point: 'plan:pre',
      contributions: [{
        capId: 'contrib-cap',
        point: 'plan:pre',
        into: 'planner',
        fragment: { inline: 'Use artifact-backed evidence.' },
        produces: ['PLAN-NOTES.md'],
        consumes: ['CONTEXT.md'],
        when: 'workflow.contrib',
        onError: 'halt',
      }],
      configSchema: {
        'workflow.contrib': { type: 'boolean', default: true, description: 'Enable test contribution.' },
      },
    });
    const resolved = resolveLoopHooks({ point: 'plan:pre', registry, config: {} });
    assert.strictEqual(resolved.activeHooks.length, 1);
    assert.deepEqual(resolved.activeHooks[0].fragment, { inline: 'Use artifact-backed evidence.' });
    assert.deepEqual(resolved.activeHooks[0].produces, ['PLAN-NOTES.md']);
    assert.deepEqual(resolved.activeHooks[0].consumes, ['CONTEXT.md']);
    assert.strictEqual(resolved.activeHooks[0].onError, 'halt');
  });

  test('gate hook renders check, blocking, onError', () => {
    const resolved = {
      point: 'execute:wave:post',
      activeHooks: [{
        capId: 'ui',
        kind: 'gate',
        check: { query: 'ui.safety-gate' },
        blocking: true,
        onError: 'halt',
      }],
    };
    const rendered = renderLoopHooks(resolved);
    assert.match(rendered, /Gate/);
    assert.match(rendered, /ui/);
    assert.match(rendered, /blocking=true/);
    assert.match(rendered, /halt/);
  });

  test('multiple hooks in order render with correct ordinals', () => {
    const resolved = {
      point: 'plan:pre',
      activeHooks: [
        { capId: 'cap-a', kind: 'step', ref: { skill: 'a' }, produces: ['A.md'], consumes: [] },
        { capId: 'cap-b', kind: 'step', ref: { skill: 'b' }, produces: ['B.md'], consumes: ['A.md'] },
      ],
    };
    const rendered = renderLoopHooks(resolved);
    assert.match(rendered, /Step 1/);
    assert.match(rendered, /Step 2/);
    const idx1 = rendered.indexOf('Step 1');
    const idx2 = rendered.indexOf('Step 2');
    assert.ok(idx1 < idx2, 'Step 1 should appear before Step 2');
  });

  test('empty hooks returns placeholder containing the point name', () => {
    const rendered = renderLoopHooks({ point: 'ship:post', activeHooks: [] });
    assert.match(rendered, /ship:post/);
    assert.ok(rendered.length > 0);
  });

  test('rendered is deterministic (same input → same output)', () => {
    const config = { workflow: { ui_phase: true, ui_review: true, ui_safety_gate: true } };
    const resolved = resolveLoopHooks({ point: 'plan:pre', registry: realRegistry, config });
    const r1 = renderLoopHooks(resolved);
    const r2 = renderLoopHooks(resolved);
    assert.strictEqual(r1, r2);
  });
});

// ─── 9. End-to-end cmdLoopRenderHooks (via gsd-tools subprocess) ─────────────

const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const ROOT = path.resolve(__dirname, '..');
const GSD_TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');

describe('cmdLoopRenderHooks end-to-end (via gsd-tools)', () => {
  test('CLI exposes the invocable skill id in rendered text and a bare ref in both JSON modes', () => {
    const envelopes = [];
    for (const flags of [[], ['--raw']]) {
      const result = runNode(
        [GSD_TOOLS, 'loop', 'render-hooks', 'plan:pre', '--cwd', tmpProjectDir, ...flags],
        { cwd: ROOT },
      );
      assert.strictEqual(result.exitCode, 0, 'Expected exit 0. stderr: ' + result.stderr);
      const envelope = JSON.parse(result.stdout.trim());
      const uiStep = envelope.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
      assert.ok(uiStep, 'Expected the UI skill step in activeHooks');
      assert.deepEqual(uiStep.ref, { skill: 'ui-phase' });
      assert.ok(envelope.rendered.includes('skill:gsd-ui-phase (ui)'));
      assert.ok(!envelope.rendered.includes('skill:ui-phase (ui)'));
      envelopes.push(envelope);
    }
    assert.deepEqual(envelopes[0].activeHooks, envelopes[1].activeHooks);
    assert.strictEqual(envelopes[0].rendered, envelopes[1].rendered);
  });

  test('loop render-hooks plan:pre returns JSON envelope with ui-phase step active', () => {
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'plan:pre', '--cwd', tmpProjectDir],
      { cwd: ROOT },
    );
    assert.strictEqual(result.exitCode, 0, 'Expected exit 0. stderr: ' + (result.stderr || ''));
    const envelope = JSON.parse(result.stdout.trim());
    assert.strictEqual(envelope.point, 'plan:pre');
    assert.ok(Array.isArray(envelope.activeHooks));
    assert.strictEqual(typeof envelope.rendered, 'string');
    // With ui_phase=true in tmpProjectDir config, ui-phase step should be active
    const uiStep = envelope.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
    assert.ok(uiStep, 'Expected ui step in activeHooks. Got: ' + JSON.stringify(envelope.activeHooks));
    assert.match(envelope.rendered, /ui-phase/);
  });

  // FIX 4: schema-default activation — no config.json in project → ui-phase step active by default
  test('loop render-hooks plan:pre with no config.json → ui-phase step active by schema default', () => {
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'plan:pre', '--cwd', tmpEmptyProjectDir],
      { cwd: ROOT },
    );
    assert.strictEqual(result.exitCode, 0, 'Expected exit 0. stderr: ' + (result.stderr || ''));
    const envelope = JSON.parse(result.stdout.trim());
    const uiStep = envelope.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
    assert.ok(
      uiStep,
      'Expected ui step active by default. Got: ' + JSON.stringify(envelope.activeHooks),
    );
    assert.match(envelope.rendered, /ui-phase/);
  });

  test('loop render-hooks plan:pre with ui capability disabled in surface → ui hooks absent', () => {
    const result = runNode(
      [
        GSD_TOOLS,
        'loop',
        'render-hooks',
        'plan:pre',
        '--cwd',
        tmpEmptyProjectDir,
        '--config-dir',
        tmpUiDisabledConfigDir,
      ],
      { cwd: ROOT },
    );
    assert.strictEqual(result.exitCode, 0, 'Expected exit 0. stderr: ' + (result.stderr || ''));
    const envelope = JSON.parse(result.stdout.trim());
    const uiHooks = envelope.activeHooks.filter(h => h.capId === 'ui');
    assert.deepStrictEqual(
      uiHooks,
      [],
      'UI hooks must be absent when the UI capability is disabled at the runtime surface',
    );
  });

  // FIX 4: explicit false in config.json overrides schema default
  test('loop render-hooks plan:pre with ui_phase=false in config.json → ui-phase step absent', () => {
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'plan:pre', '--cwd', tmpFalseConfigProjectDir],
      { cwd: ROOT },
    );
    assert.strictEqual(result.exitCode, 0, 'Expected exit 0. stderr: ' + (result.stderr || ''));
    const envelope = JSON.parse(result.stdout.trim());
    const uiStep = envelope.activeHooks.find(h => h.capId === 'ui' && h.kind === 'step');
    assert.strictEqual(
      uiStep,
      undefined,
      'ui-phase step should be absent when config.json sets ui_phase=false',
    );
  });

  test('loop render-hooks invalid-point exits non-zero', () => {
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'plan:mid', '--cwd', tmpProjectDir],
      { cwd: ROOT },
    );
    assert.notStrictEqual(result.exitCode, 0, 'Expected non-zero exit for invalid point');
    assert.match(result.stderr, /plan:mid|Invalid loop point/);
  });
});

// ─── 10. --active-cap flag (scanner-safe boolean derivation) ──────────────────

describe('--active-cap flag (loop render-hooks)', () => {
  // Temp project with tdd_mode=true in config
  let tddOnDir;
  // Temp project with tdd_mode=false in config
  let tddOffDir;

  before(() => {
    tddOnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-active-cap-tdd-on-'));
    const planOn = path.join(tddOnDir, '.planning');
    fs.mkdirSync(planOn, { recursive: true });
    fs.writeFileSync(
      path.join(planOn, 'config.json'),
      JSON.stringify({ workflow: { tdd_mode: true } }),
      'utf8',
    );

    tddOffDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-active-cap-tdd-off-'));
    const planOff = path.join(tddOffDir, '.planning');
    fs.mkdirSync(planOff, { recursive: true });
    fs.writeFileSync(
      path.join(planOff, 'config.json'),
      JSON.stringify({ workflow: { tdd_mode: false } }),
      'utf8',
    );
  });

  after(() => {
    if (tddOnDir) cleanup(tddOnDir);
    if (tddOffDir) cleanup(tddOffDir);
  });

  test('--active-cap tdd with tdd_mode=true → stdout trimmed === "true", exit 0', () => {
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'execute:post', '--active-cap', 'tdd', '--cwd', tddOnDir],
      { cwd: ROOT },
    );
    assert.strictEqual(result.exitCode, 0, 'Expected exit 0. stderr: ' + (result.stderr || ''));
    assert.strictEqual(result.stdout.trim(), 'true', 'Expected stdout "true" when tdd_mode=true');
  });

  test('--active-cap tdd with tdd_mode=false → stdout trimmed === "false", exit 0', () => {
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'execute:post', '--active-cap', 'tdd', '--cwd', tddOffDir],
      { cwd: ROOT },
    );
    assert.strictEqual(result.exitCode, 0, 'Expected exit 0. stderr: ' + (result.stderr || ''));
    assert.strictEqual(result.stdout.trim(), 'false', 'Expected stdout "false" when tdd_mode=false');
  });

  test('--active-cap <nonexistent-cap> → stdout trimmed === "false", exit 0', () => {
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'execute:post', '--active-cap', 'no-such-capability-xyz', '--cwd', tddOffDir],
      { cwd: ROOT },
    );
    assert.strictEqual(result.exitCode, 0, 'Expected exit 0 for unknown capId. stderr: ' + (result.stderr || ''));
    assert.strictEqual(result.stdout.trim(), 'false', 'Expected stdout "false" for unknown capId');
  });

  test('--active-cap with no value → non-zero exit and error message', () => {
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'execute:post', '--active-cap', '--cwd', tddOffDir],
      { cwd: ROOT },
    );
    assert.notStrictEqual(result.exitCode, 0, 'Expected non-zero exit when --active-cap has no value');
    assert.match(result.stderr, /active-cap/i, 'Expected error message referencing --active-cap');
  });

  test('--active-cap output is exactly "true" or "false" (no JSON envelope, clean for shell capture)', () => {
    // The entire stdout must be just "true" or "false" + newline — no envelope object
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'execute:post', '--active-cap', 'tdd', '--cwd', tddOnDir],
      { cwd: ROOT },
    );
    assert.strictEqual(result.exitCode, 0, 'Expected exit 0. stderr: ' + (result.stderr || ''));
    // Must be exactly "true" or "false" — not a JSON object/envelope
    const trimmed = result.stdout.trim();
    assert.ok(
      trimmed === 'true' || trimmed === 'false',
      `stdout must be "true" or "false", got: ${JSON.stringify(result.stdout)}`,
    );
    // Must not be a JSON object (no envelope with point/activeHooks/rendered keys)
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
    assert.ok(
      typeof parsed !== 'object' || parsed === null,
      'stdout must not be a JSON object/envelope when --active-cap is used',
    );
  });
});

// ─── Phase 4 regression: loop-resolver gates on state.active (not state.enabled) ─────
//
// FAIL-FIRST PROOF (what would fail against the OLD state.enabled check):
//   Scenario: capability has activationKey set; it is installed + surfaced (enabled=true)
//   but the activationKey resolves to false (active=false). The capability has a hook
//   WITHOUT a `when` guard (unconditional). With old state.enabled check:
//     state.enabled=true → state.enabled !== false → true → hook IS rendered (BUG).
//   With new state.active check:
//     state.active=false → state.active === true → false → hook NOT rendered (CORRECT).
//
// This test uses resolveLoopHooks directly with a synthetic registry and a
// capabilityStatesById map that models the above scenario: enabled=true, active=false.
// It would FAIL against the OLD `state.enabled !== false` code and PASS against the
// NEW `state.active === true` code.

describe('Phase 4 regression: capabilityStatesById gates on active (not enabled) for config-disabled capability', () => {
  test('[regression] enabled=true active=false + no `when` guard → hook NOT rendered (state.active gate)', () => {
    // Fail-first: with OLD `state.enabled !== false`, enabled=true → hook IS rendered (BUG).
    // With NEW `state.active === true`, active=false → hook NOT rendered (CORRECT).
    const registry = makeRegistry({
      point: 'plan:pre',
      steps: [{ capId: 'test-cap', ref: { skill: 'gsd-test-skill' } }],
      // No `when` → unconditional hook (no per-hook config gate to fall back on)
    });

    const capabilityStatesById = new Map([
      // enabled=true (installed+surfaced), active=false (activationKey resolved to false)
      // This models a capability like intel/graphify that is surfaced but config-disabled.
      ['test-cap', { enabled: true, active: false }],
    ]);

    const result = resolveLoopHooks({
      point: 'plan:pre',
      registry,
      config: {},  // config doesn't matter — capability already resolved active=false
      capabilityStatesById,
    });

    assert.strictEqual(
      result.activeHooks.length,
      0,
      'Hook must NOT be rendered when state.active=false, even if enabled=true and no `when` guard — ' +
      'OLD state.enabled check would include this hook (BUG: enabled=true passes enabled!==false); ' +
      'NEW state.active check correctly suppresses it (active=false fails active===true)',
    );
  });

  test('[positive control] enabled=true active=true + no `when` guard → hook IS rendered', () => {
    // Confirms the fixture is sound: same hook, same registry, but active=true → rendered.
    // This test must PASS against BOTH old and new code (it's the unbroken branch).
    const registry = makeRegistry({
      point: 'plan:pre',
      steps: [{ capId: 'test-cap', ref: { skill: 'gsd-test-skill' } }],
    });

    const capabilityStatesById = new Map([
      ['test-cap', { enabled: true, active: true }],
    ]);

    const result = resolveLoopHooks({
      point: 'plan:pre',
      registry,
      config: {},
      capabilityStatesById,
    });

    assert.strictEqual(
      result.activeHooks.length,
      1,
      'Hook MUST be rendered when state.active=true and no `when` guard (positive control)',
    );
    assert.strictEqual(result.activeHooks[0].capId, 'test-cap');
  });
});

// ─── ADR-1244 D2: load-failed capability gates FAIL OPEN with a loud warning (#2009) ──

describe('ADR-1244 D2: load-failed capability gates fail OPEN with a loud warning (#2009)', () => {
  // Decision (#2009): a capability that fails to LOAD must not block the loop.
  // cmdLoopRenderHooks injects NO gate (the loop proceeds — fail open) and emits a
  // loud warning naming the load reason and the exact `gsd capability remove <id>`
  // remediation, both to STDERR (the channel host workflows actually surface) and
  // in the envelope's `warnings` array. Previously it injected a blocking=true,
  // onError=halt gate that halted every declared point project-wide.

  // Helper: write an overlay cap with an incompatible engines.gsd (→ skipped at load)
  // that declares gate(s) at the given point(s). `capId` may be an invalid id to
  // exercise the sanitization path.
  function writeSkippedGateCap(overlayHome, capId, gatePoints) {
    const capDir = path.join(overlayHome, '.gsd', 'capabilities', capId);
    fs.mkdirSync(capDir, { recursive: true });
    const capManifest = {
      id: capId,
      role: 'feature',
      version: '1.0.0',
      title: 'Load-Failed Gate Cap',
      description: 'ADR-1244 D2 fail-open wiring test',
      tier: 'standard',
      requires: [],
      engines: { gsd: '>=99.0.0' },  // intentionally incompatible → always skipped at load
      runtimeCompat: { supported: ['*'], unsupported: [] },
      skills: [], agents: [], hooks: [], config: {}, steps: [], contributions: [],
      gates: gatePoints.map((point) => ({ point, check: { query: 'always-pass' }, blocking: true, onError: 'halt' })),
    };
    fs.writeFileSync(path.join(capDir, 'capability.json'), JSON.stringify(capManifest), 'utf8');
  }

  function renderHooks(overlayHome, point, extraArgs = []) {
    const result = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', point, '--cwd', overlayHome, ...extraArgs],
      { cwd: ROOT, env: { ...process.env, GSD_HOME: overlayHome } },
    );
    assert.strictEqual(result.exitCode, 0, `Expected exit 0 at ${point}. stderr: ` + (result.stderr || ''));
    return result;
  }

  function parseEnvelope(result) {
    try {
      return JSON.parse(result.stdout.trim());
    } catch {
      assert.fail('loop render-hooks output must be valid JSON; got: ' + result.stdout.slice(0, 300));
    }
  }

  test('load-failed gate-kind overlay cap → NO gate injected (fail open) + loud warning on stderr and in envelope', (t) => {
    const overlayHome = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-fail-open-'));
    t.after(() => cleanup(overlayHome));

    const capId = 'load-failed-gate-cap';
    writeSkippedGateCap(overlayHome, capId, ['execute:wave:post']);

    const result = renderHooks(overlayHome, 'execute:wave:post');
    const envelope = parseEnvelope(result);

    // AC2 / AC-a: fail OPEN — NO gate (blocking or otherwise) is injected for the
    // load-failed cap, so the loop proceeds.
    const anyGate = Array.isArray(envelope.activeHooks)
      ? envelope.activeHooks.find((h) => h.capId === capId)
      : undefined;
    assert.strictEqual(
      anyGate, undefined,
      'no hook must be injected for a load-failed cap (fail open). Got: ' + JSON.stringify(envelope.activeHooks),
    );

    // AC-b: a loud warning is surfaced in the envelope `warnings` channel...
    const warnEnv = (envelope.warnings || []).find((w) => w.includes(capId));
    assert.ok(warnEnv, 'envelope.warnings must name the load-failed cap. Got: ' + JSON.stringify(envelope.warnings));
    // AC1: ...carrying the exact remediation, and making clear the gate is not enforced.
    assert.ok(
      warnEnv.includes(`gsd capability remove ${capId}`),
      'warning must include the `gsd capability remove <id>` remediation. Got: ' + warnEnv,
    );
    assert.match(warnEnv, /skipped|not enforced|failing open/i, 'warning must say the gate is not enforced. Got: ' + warnEnv);

    // ...and ALSO to stderr (the channel host workflows actually see).
    assert.ok(
      result.stderr.includes(`gsd capability remove ${capId}`),
      'stderr must carry the loud fail-open warning with remediation. Got: ' + result.stderr,
    );
  });

  test('load-failed cap declaring gates at ship:pre AND verify:post → neither point blocks (project can ship & verify)', (t) => {
    const overlayHome = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-fail-open-2pt-'));
    t.after(() => cleanup(overlayHome));

    const capId = 'load-failed-two-point-cap';
    writeSkippedGateCap(overlayHome, capId, ['ship:pre', 'verify:post']);

    for (const point of ['ship:pre', 'verify:post']) {
      const result = renderHooks(overlayHome, point);
      const envelope = parseEnvelope(result);
      const injected = envelope.activeHooks.find((h) => h.capId === capId);
      assert.strictEqual(
        injected, undefined,
        `${point} must NOT inject any hook for a load-failed cap (fail open). Got: ` + JSON.stringify(envelope.activeHooks),
      );
      const warn = (envelope.warnings || []).find((w) => w.includes(`gsd capability remove ${capId}`));
      assert.ok(warn, `${point} must surface a fail-open warning with remediation. Got: ` + JSON.stringify(envelope.warnings));
    }
  });

  test('security: an invalid (non-kebab) capability id is withheld — no runnable remove command is rendered (#2009 review)', (t) => {
    const overlayHome = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-fail-open-evil-'));
    t.after(() => cleanup(overlayHome));

    // A directory name that is a valid POSIX filename but NOT a valid capability
    // id, and contains a shell metacharacter. It must never appear inside a
    // runnable `gsd capability remove <id>` command in the surfaced warning.
    const evilId = 'Bad;Cap';
    writeSkippedGateCap(overlayHome, evilId, ['ship:pre']);

    const result = renderHooks(overlayHome, 'ship:pre');
    const envelope = parseEnvelope(result);

    const combined = (envelope.warnings || []).join('\n') + '\n' + result.stderr;
    // The raw metacharacter id must not be embedded in a runnable remove command.
    assert.ok(
      !combined.includes(`gsd capability remove ${evilId}`),
      'invalid capability id must NOT be placed in a runnable remove command. Got: ' + combined,
    );
    // A warning is still surfaced (fail-open is loud), using the withheld-id form.
    assert.match(
      combined, /invalid id \(withheld\)/,
      'an invalid id must be reported via the withheld-id placeholder. Got: ' + combined,
    );
  });
});

// ─── #4030: --phase → derived context: { phase, phaseDir } ──────────────────
// The resolver types each way it drops a phase context in `phaseDrop` (ADR-4030) and lists the
// values its warning echoes in `phaseEchoed`; tests assert those fields, never the warning text.
// The shell side of #4030 is in render-hooks-phase-bind.process.test.cjs.

// Creating a directory symlink on Windows needs elevation or Developer Mode (tests/capability-consent.test.cjs).
const symlinkSkip = process.platform === 'win32' ? 'directory symlinks require elevation on Windows' : false;

// RULESET.TESTS.diagnostics: assert the phaseEchoed shape, with the output, before a test indexes it.
const atLeast = (list, min, shown) => {
  assert.ok(Array.isArray(list) && list.length >= min, `expected at least ${min} phaseEchoed value(s): ${shown.slice(0, 200)}`);
  return list;
};

// The fixture is the render's HOME and GSD_HOME, so no developer overlay or config reaches it.
const renderRaw = (dir, argv, point = 'plan:pre', override = {}) => runGsdToolsCaptured(
  ['loop', 'render-hooks', point, ...argv], dir, isolatedEnv({ home: dir, override: { GSD_HOME: dir, ...override } }),
);
// The envelope of a render that must succeed: a failure shows the raw output, not a SyntaxError.
function render(dir, argv = [], point = 'plan:pre') {
  const r = renderRaw(dir, [...argv, '--raw'], point);
  const shown = `exit ${r.exitCode}, stdout: ${r.stdout}, stderr: ${r.stderr}`;
  assert.strictEqual(r.exitCode, 0, shown);
  let envelope;
  assert.doesNotThrow(() => { envelope = JSON.parse(r.stdout); }, shown);
  assert.ok(Array.isArray(envelope?.activeHooks), shown);
  return envelope;
}

// One outcome per result: a context with no drop, a typed drop with a warning, or the legacy keys.
// `bare` is the same project rendered without --phase: the phase never changes the hooks.
function expectOutcome(envelope, want, bare) {
  const shown = JSON.stringify(envelope).slice(0, 600);
  if (want.context) {
    assert.deepStrictEqual(envelope.context, want.context, shown);
    assert.ok(!('phaseDrop' in envelope) && !('warnings' in envelope), shown);
  } else if (want.drop) {
    assert.strictEqual(envelope.context, undefined, shown);
    assert.strictEqual(envelope.phaseDrop, want.drop, shown);
    assert.ok(Array.isArray(envelope.warnings) && envelope.warnings.length > 0, shown);
  } else {
    assert.deepStrictEqual(Object.keys(envelope).sort(), ['activeHooks', 'point', 'rendered'], shown);
  }
  assert.deepStrictEqual(envelope.activeHooks, bare.activeHooks, shown);
}

// Fixtures: `label` names the project in a test title; `make(t)` builds it and registers its cleanup.
function fixture(label, build, mkRoot = createTempProject) {
  return {
    label,
    make(t) {
      const dir = mkRoot('loop-phase-');
      t.after(() => cleanup(dir));
      build(dir, t);
      return dir;
    },
  };
}
const mkdirs = (...parts) => fs.mkdirSync(path.join(...parts), { recursive: true });
const addPhases = (dir, names) => names.forEach((name) => mkdirs(dir, '.planning', 'phases', name));
const writeConfig = (dir, text) => fs.writeFileSync(path.join(dir, '.planning', 'config.json'), text);
const dirLink = (target, ...at) => fs.symlinkSync(target, path.join(...at), 'dir');
function outsideDir(t, ...names) {
  const dir = createTempDir('loop-phase-outside-');
  t.after(() => cleanup(dir));
  names.forEach((name) => mkdirs(dir, name));
  return dir;
}
const plain = (...names) => fixture(`phases [${names.join(' ')}]`, (dir) => addPhases(dir, names));
const archived = (name) => fixture(`an archived ${name}`, (dir) => mkdirs(dir, '.planning', 'milestones', 'v1.0-phases', name));
const custom = (name) => fixture(`custom naming, phase ${name}`, (dir) => {
  addPhases(dir, [name]);
  writeConfig(dir, JSON.stringify({ phase_naming: 'custom' }));
});
const foreign = fixture('project_code MINE', (dir) => {
  addPhases(dir, ['05-widgets']);
  writeConfig(dir, JSON.stringify({ project_code: 'MINE' }));
});
const badConfig = fixture('an unparseable config.json', (dir) => { addPhases(dir, ['02-beta']); writeConfig(dir, '{bad'); });
const dirConfig = fixture('an unreadable config.json', (dir) => { addPhases(dir, ['02-beta']); mkdirs(dir, '.planning', 'config.json'); });
const links = fixture('two phase dirs and a link to each', (dir) => {
  addPhases(dir, ['05-widgets', '06-gadgets']);
  dirLink(path.join(dir, '.planning', 'phases', '05-widgets'), dir, 'same-link');
  dirLink(path.join(dir, '.planning', 'phases', '06-gadgets'), dir, 'other-link');
});
const symlinkedChild = fixture('a symlinked phase dir 99-evil', (dir, t) => {
  addPhases(dir, ['05-widgets']);
  dirLink(path.join(outsideDir(t, '99-evil'), '99-evil'), dir, '.planning', 'phases', '99-evil');
});
// ADR-4908: a `.planning` symlinked to a store outside the checkout is a supported layout;
// confinement is against the store (ProjectContext.planningRoot), not the checkout.
const symlinkedStore = fixture('a symlinked .planning store', (dir, t) => {
  dirLink(outsideDir(t, path.join('phases', '02-x')), dir, '.planning');
}, createTempDir);
const symlinkedPhases = (name) => fixture('a symlinked .planning/phases', (dir, t) => {
  mkdirs(dir, '.planning');
  dirLink(outsideDir(t, name), dir, '.planning', 'phases');
}, createTempDir);
const storeEscape = fixture('a store whose phases link leaves it', (dir, t) => {
  const store = outsideDir(t);
  dirLink(outsideDir(t, '07-evil'), store, 'phases');
  dirLink(store, dir, '.planning');
}, createTempDir);
const symlinkedWorkstream = fixture('a workstream linked out of the planning root', (dir, t) => {
  mkdirs(dir, '.planning', 'workstreams');
  dirLink(outsideDir(t, path.join('phases', '05-evil')), dir, '.planning', 'workstreams', 'alpha');
}, createTempDir);
const workstream = fixture('a root and a workstream phase 05', (dir) => {
  addPhases(dir, ['05-root']);
  mkdirs(dir, '.planning', 'workstreams', 'alpha', 'phases', '05-alpha');
});

const resolves = (phase, name, base = '.planning') => ({ context: { phase, phaseDir: `${base}/phases/${name}` } });
const drops = (drop) => ({ drop });
const LEGACY = {};
const widgets = plain('05-widgets');
const W05 = resolves('05', '05-widgets');
// The filesystem decides whether a case variant names the same directory.
const foldsCase = (dir) => fs.existsSync(path.join(dir, '.planning', 'PHASES'));
const CASE_VARIANT = ['--phase', '05', '--phase-dir', '.planning/PHASES/05-Widgets'];
const pair = (dirArgs) => ['--phase', '05', ...dirArgs];

// [fixture, argv, outcome, options]; `<project>` in argv stands for the fixture root.
const OUTCOMES = [
  [widgets, ['--phase', '05'], W05],
  [widgets, ['--phase=05'], W05],
  [widgets, ['--phase=  05  '], W05], // the = form trims
  [plain('07.5-tuning'), ['--phase', '07.5'], resolves('07.5', '07.5-tuning')],
  [workstream, ['--phase', '05', '--ws=alpha'], resolves('05', '05-alpha', '.planning/workstreams/alpha')],
  [workstream, ['--phase', '05'], resolves('05', '05-root')],
  [widgets, ['--after-fingerprint', '<project>/.planning/phases/05-widgets', '--phase', '05'], W05, { point: 'verify:post' }],
  // The flag seam: the first occurrence wins, whichever form it uses.
  [plain('05-widgets', '07-gadgets'), ['--phase', '07', '--phase=05'], resolves('07', '07-gadgets')],
  [plain('05-widgets', '07-gadgets'), ['--phase=05', '--phase', '07'], W05],
  [widgets, pair(['--phase-dir']), W05],
  // --phase-dir is a cross-check: any spelling of the same directory emits the locator's form.
  ...[
    '.planning/phases/05-widgets', '.planning/phases/05-widgets/', './.planning/phases/05-widgets',
    '.planning//phases/05-widgets', '.planning/phases/07/../05-widgets', '<project>/.planning/phases/05-widgets',
  ].map((spelling) => [widgets, pair(['--phase-dir', spelling]), W05]),
  [links, pair(['--phase-dir', 'same-link']), W05, { skip: symlinkSkip }],
  [symlinkedStore, ['--phase', '02'], resolves('02', '02-x'), { skip: symlinkSkip }],
  [custom('ab-cd'), ['--phase', 'ab-cd'], resolves('ab-cd', 'ab-cd')],
  [widgets, CASE_VARIANT, W05, { when: foldsCase }],

  [widgets, [], LEGACY],
  [widgets, ['--phase'], LEGACY],

  // A padded space-form token reaches the resolver as typed; none of these is a phase token.
  ...[
    ['--phase', ''], ['--phase='], ['--phase', '  '], ['--phase=  '], ['--phase==1'], ['--phase', '=1'],
    ['--phase', '  05  '], ['--phase', 'a'.repeat(65)], ['--phase', `05${String.fromCharCode(0x202e, 0x200b)}`],
    ['--phase', '../../etc'], ['--phase', '../05-widgets'], ['--phase', '/etc'], ['--phase', '/tmp/.planning/phases/05-widgets'],
  ].map((argv) => [widgets, argv, drops('INVALID_TOKEN')]),
  ...['a;id', 'a`id`', 'AB$(id)'].map((id) => [custom(`${id}-hostile`), ['--phase', id], drops('INVALID_TOKEN')]),
  [custom('ab+cd'), ['--phase', 'ab+cd'], drops('INVALID_TOKEN')],

  [widgets, ['--phase', '99'], drops('UNRESOLVED')],
  [widgets, ['--phase', 'a'.repeat(63)], drops('UNRESOLVED')],
  [widgets, ['--phase', 'a'.repeat(64)], drops('UNRESOLVED')],
  [foreign, ['--phase', 'OTHER-05'], drops('UNRESOLVED')], // #2237
  // The locator never lists a symlinked child, so the drop is UNRESOLVED, not ESCAPES_ROOT.
  [symlinkedChild, ['--phase', '99'], drops('UNRESOLVED'), { skip: symlinkSkip }],
  [plain(), pair(['--phase-dir', '.planning/phases/05-x']), drops('UNRESOLVED')],

  [archived('05-widgets'), ['--phase', '05'], drops('ARCHIVED')],
  // The directory does not break an ambiguity tie; init.* does not either (#2237).
  [plain('05-widgets', '05-gadgets'), ['--phase', '05'], drops('AMBIGUOUS')],
  [plain('05-widgets', '05-gadgets'), pair(['--phase-dir', '.planning/phases/05-gadgets']), drops('AMBIGUOUS')],
  [plain('05-widgets', '05-gadgets'), pair(['--phase-dir', '.planning/phases/05-z']), drops('AMBIGUOUS')],
  [badConfig, ['--phase', '02'], drops('CONFIG_FAULT')],
  [dirConfig, ['--phase', '02'], drops('CONFIG_FAULT')],
  [widgets, ['--phase-dir', '.planning/phases/05-widgets'], drops('PHASE_DIR_ALONE')],

  [plain('05-widgets', '07-other'), pair(['--phase-dir', '.planning/phases/07-other']), drops('DIR_MISMATCH')],
  ...[
    ['--phase-dir', '/tmp'], ['--phase-dir', '/etc'], ['--phase-dir', '../../etc'], ['--phase-dir', '.planning/phases/../../..'],
    ['--phase-dir='], ['--phase-dir', ''], ['--phase-dir', '/'], ['--phase-dir', '.planning/phases/05-nope'],
  ].map((dirArgs) => [widgets, pair(dirArgs), drops('DIR_MISMATCH')]),
  [links, pair(['--phase-dir', 'other-link']), drops('DIR_MISMATCH'), { skip: symlinkSkip }],
  [widgets, CASE_VARIANT, drops('DIR_MISMATCH'), { when: (dir) => !foldsCase(dir) }],

  [symlinkedPhases('07-evil'), ['--phase', '07'], drops('ESCAPES_ROOT'), { skip: symlinkSkip }],
  [storeEscape, ['--phase', '07'], drops('ESCAPES_ROOT'), { skip: symlinkSkip }],
  [symlinkedWorkstream, ['--phase', '05', '--ws=alpha'], drops('ESCAPES_ROOT'), { skip: symlinkSkip }],
];
const printable = (text) => text.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

describe('cmdLoopRenderHooks --phase (#4030)', () => {
  for (const [project, argv, want, { point = 'plan:pre', skip = false, when } = {}] of OUTCOMES) {
    const outcome = want.drop ?? (want.context ? `context ${want.context.phaseDir}` : 'the legacy envelope');
    test(`[phase] ${printable(JSON.stringify(argv))} on ${project.label} -> ${outcome}`, { skip }, (t) => {
      const dir = project.make(t);
      if (when && !when(dir)) { t.skip('the filesystem decides case identity the other way'); return; }
      const bare = render(dir, argv.filter((a) => a.startsWith('--ws=')), point);
      expectOutcome(render(dir, argv.map((a) => a.replace('<project>', dir)), point), want, bare);
    });
  }

  test('[happy] --phase composes with --active-cap', (t) => {
    const dir = plain('02-alpha').make(t);
    const answer = (argv) => {
      const r = renderRaw(dir, [...argv, '--active-cap', 'ui']);
      assert.strictEqual(r.exitCode, 0, r.stderr);
      return r.stdout.trim();
    };
    assert.strictEqual(answer([]), 'true'); // positive control: the cap is active on this project
    assert.strictEqual(answer(['--phase', '02']), 'true');
  });

  // The exported function is its own boundary: an in-process caller does not pass the CLI flag seam.
  for (const [opts, drop] of [[{ phase: '' }, 'INVALID_TOKEN'], [{ phaseDir: '' }, 'PHASE_DIR_ALONE']]) {
    test(`[phase] resolveActiveHooksForPoint with ${JSON.stringify(opts)} drops as ${drop}`, (t) => {
      const dir = widgets.make(t);
      expectOutcome(resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', opts), drops(drop), resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', {}));
    });
  }

  test('[negative] an incoherent pair is still rejected when the filesystem reports ino 0 (FAT32/exFAT/SMB)', (t) => {
    const dir = plain('05-widgets', '07-other').make(t);
    const realStat = fs.statSync;
    t.mock.method(fs, 'statSync', (p, ...rest) => {
      const st = realStat(p, ...rest);
      return st && st.isDirectory() ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: rest[0] && rest[0].bigint ? 0n : 0 }) : st;
    });
    const result = resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase: '05', phaseDir: '.planning/phases/07-other' });
    assert.strictEqual(result.context, undefined);
    assert.strictEqual(result.phaseDrop, PHASE_DROP.DIR_MISMATCH);
    const same = resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase: '05', phaseDir: '.planning/phases/05-widgets' });
    assert.deepStrictEqual(same.context, W05.context);
  });

  test('[property] any --phase/--phase-dir input yields context only for the real phase directory', (t) => {
    const dir = widgets.make(t);
    t.mock.method(process.stderr, 'write', () => true); // unresolvable tokens warn; keep output quiet
    fc.assert(fc.property(
      fc.oneof(fc.string(), fc.constantFrom('05', '5', '005', '05-widgets', '../05', '')),
      fc.option(fc.string(), { nil: undefined }),
      (phase, phaseDir) => {
        const { context } = resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase, phaseDir });
        if (context !== undefined) assert.deepStrictEqual(context, W05.context);
        // A --phase-dir that names no phase directory of this project never yields a context (it is a cross-check).
        if (phaseDir !== undefined && phaseDir !== '' && !phaseDir.includes('05-widgets')) assert.strictEqual(context, undefined);
      },
    ));
  });

  test('[property] every spelling of the real phase yields context with the real directory', (t) => {
    const dir = widgets.make(t);
    fc.assert(fc.property(fc.constantFrom('05', '5', '005', '05-widgets'), (phase) => {
      const { context } = resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase });
      assert.ok(context, `${phase} must resolve`);
      assert.strictEqual(context.phaseDir, W05.context.phaseDir);
      assert.strictEqual(typeof context.phase, 'string');
    }));
  });

  test('[property] --phase= trims its padding, the space form takes a plain token, and a --value is an unknown flag', (t) => {
    const dir = widgets.make(t);
    const pad = fc.stringMatching(/^[ \t]{0,3}$/);
    expectOutcome(render(dir, ['--phase', '05']), W05, render(dir));
    fc.assert(fc.property(pad, pad, fc.stringMatching(/^[a-zA-Z0-9._=-]{0,8}$/), (l, r, junk) => {
      assert.deepStrictEqual(render(dir, [`--phase=${l}05${r}`]).context, W05.context);
      // `--x` prefix: no gsd-tools global flag (--ws, --cwd=, --h, ...) starts with it, so the value stays a plain --value.
      const bad = renderRaw(dir, ['--phase', `--x${junk}`, '--raw'], 'plan:pre', { GSD_JSON_ERRORS: '1' });
      assert.notStrictEqual(bad.exitCode, 0, 'a --value after --phase is an unknown flag, like on every other verb');
      let error;
      assert.doesNotThrow(() => { error = JSON.parse(bad.stderr.trim()); }, `stderr is no JSON error: ${bad.stderr}`);
      assert.strictEqual(error?.reason, 'usage', bad.stderr);
    }), { numRuns: 25, examples: [['', '', 'ws=..'], ['', '', 'cwd=x']] }); // each example renders twice through the CLI
  });

  // loop-resolver destructures resolvePhase at load: wrap the locator's export (t.mock.method restores it
  // when the test ends, whatever throws), then reload the resolver so it binds the wrapper. The cache entry
  // is dropped in t.after, registered before the reload.
  function resolverWithLocator(t, wrap) {
    const lib = (n) => path.join(ROOT, 'gsd-core/bin/lib', n);
    const loc = require(lib('phase-locator.cjs'));
    t.after(() => { delete require.cache[require.resolve(lib('loop-resolver.cjs'))]; });
    t.mock.method(loc, 'resolvePhase', wrap(loc.resolvePhase));
    delete require.cache[require.resolve(lib('loop-resolver.cjs'))];
    return require(lib('loop-resolver.cjs'));
  }

  test('[phase token] hostile custom id never reaches context', (t) => {
    const calls = [];
    const fresh = resolverWithLocator(t, (orig) => (...a) => { calls.push(a[1]); return orig(...a); });
    // positive control: a safe token on a safe directory is looked up and resolves
    const ok = custom('05-x').make(t);
    const good = fresh.resolveActiveHooksForPoint(resolveProjectContext(ok), 'plan:pre', { phase: '05' });
    assert.deepStrictEqual(calls, ['05']);
    assert.deepStrictEqual(good.context, resolves('05', '05-x').context);
    for (const id of ['a`id`', 'a;id', 'AB$(id)']) {
      calls.length = 0;
      const dir = custom(`${id}-hostile`).make(t);
      const hostile = fresh.resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase: id });
      assert.strictEqual(hostile.context, undefined, id);
      assert.strictEqual(hostile.phaseDrop, PHASE_DROP.INVALID_TOKEN, id);
      assert.deepStrictEqual(calls, [], `${id}: no lookup before the token check`);
      // a safe token on the same fixture is still looked up and merely unresolved
      assert.strictEqual(fresh.resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase: 'a' }).phaseDrop, PHASE_DROP.UNRESOLVED);
    }
  });

  // A hostile GSD_WORKSTREAM never gets this far through the CLI (gsd-tools rejects it at entry, with or
  // without --phase), so the lookup throw is pinned in-process: planningDir throws inside resolvePhase.
  test('[config] a throw from the phase lookup degrades --phase to a typed CONFIG_FAULT drop', (t) => {
    let hostile = false;
    const fresh = resolverWithLocator(t, (orig) => (...a) => {
      if (hostile) throw new Error('GSD_WORKSTREAM contains invalid path characters: ../x');
      return orig(...a);
    });
    const dir = plain('02-beta').make(t);
    // positive control: the same project resolves while the lookup does not throw
    assert.deepStrictEqual(fresh.resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase: '02' }).context, resolves('02', '02-beta').context);
    hostile = true;
    const r = fresh.resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase: '02' });
    assert.strictEqual(r.context, undefined);
    assert.strictEqual(r.phaseDrop, PHASE_DROP.CONFIG_FAULT);
    assert.ok(r.warnings.length > 0, 'a drop carries a warning');
  });

  test('[#4030] a ROADMAP phase with no directory yet drops as UNRESOLVED with a warning', (t) => {
    const dir = plain('05-widgets').make(t);
    fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), '## Roadmap\n\n### Phase 6: Gadgets\n**Goal:** g\n');
    const r = resolveActiveHooksForPoint(resolveProjectContext(dir), 'discuss:pre', { phase: '6' });
    assert.strictEqual(r.phaseDrop, PHASE_DROP.UNRESOLVED);
    assert.strictEqual(r.warnings.length, 1);
  });

  test('[phase token] a locator value that differs from the validated token is dropped as INVALID_TOKEN', (t) => {
    let returned;
    const fresh = resolverWithLocator(t, (orig) => (...a) => {
      const r = orig(...a);
      return { ...r, phase: { ...r.phase, phase_number: returned } };
    });
    const dir = plain('02-beta').make(t);
    returned = '02';
    assert.deepStrictEqual(fresh.resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase: '02' }).context, resolves('02', '02-beta').context);
    for (const bad of ['02;id', '$(id)', '`id`', '', 'a'.repeat(65)]) {
      returned = bad;
      const r = fresh.resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase: '02' });
      assert.strictEqual(r.context, undefined, JSON.stringify(bad));
      assert.strictEqual(r.phaseDrop, PHASE_DROP.INVALID_TOKEN, JSON.stringify(bad));
    }
  });

  test('[phaseDrop] the ambiguous drop lists at most 5 candidates and counts the rest', (t) => {
    for (const [n, listed, more] of [[4, 4, undefined], [5, 5, undefined], [6, 5, 1], [7, 5, 2]]) {
      const dir = plain(...Array.from({ length: n }, (_, i) => `05-${String.fromCharCode(97 + i)}`)).make(t);
      const env = render(dir, ['--phase', '05']);
      assert.strictEqual(env.phaseDrop, PHASE_DROP.AMBIGUOUS);
      // phaseEchoed leads with the --phase token; the candidates follow, at most 5.
      const got = { listed: atLeast(env.phaseEchoed, 1, JSON.stringify(env)).length - 1, more: env.phaseMore };
      assert.deepStrictEqual(got, { listed, more }, `${n} candidates`);
    }
  });
});

// Every echoed value in a warning is a JSON string capped at 80 characters with no control
// characters. Read them from the typed `phaseEchoed` field, as printed, never decoded back.
describe('cmdLoopRenderHooks --phase echoed values (#4030)', () => {
  const dirName = (n) => '05-' + 'a'.repeat(n - 3);
  const echoToken = (n) => '9' + 'q'.repeat(n - 1);
  const CONTROL_NAME = '05-a\u001b[31m\nb';
  const CONTROL_TOKEN = '9a\u001b[31m\nb';
  // The error codes a filesystem uses to refuse a directory name; any other setup error fails the test.
  const FS_REFUSED_NAME = new Set(['EINVAL', 'ENOENT', 'EILSEQ']);
  const hasControl = (v) => [...v].some((c) => { const n = c.codePointAt(0); return n <= 0x1f || (n >= 0x7f && n <= 0x9f); });
  const byPhase = () => ['--phase', '05'];
  // `at` is the index of the sized value in phaseEchoed; null where the candidates' order is the resolver's.
  const ECHOES = [
    { drop: 'ARCHIVED', sized: (n) => dirName(n - '.planning/milestones/v1.0-phases/'.length), control: CONTROL_NAME, project: archived, argv: byPhase, at: 1, min: 2 },
    { drop: 'ESCAPES_ROOT', sized: (n) => dirName(n - '.planning/phases/'.length), control: CONTROL_NAME, project: symlinkedPhases, argv: byPhase, at: 1, min: 2, skip: symlinkSkip },
    { drop: 'AMBIGUOUS', sized: dirName, control: CONTROL_NAME, project: (v) => plain(v, '05-b'), argv: byPhase, at: null, min: 1 },
    { drop: 'DIR_MISMATCH', sized: (n) => 'z'.repeat(n), control: CONTROL_TOKEN, project: () => plain('05-x'), argv: (v) => pair(['--phase-dir', v]), at: 0, min: 1 },
    { drop: 'INVALID_TOKEN', sized: echoToken, control: CONTROL_TOKEN, project: () => plain('01-x'), argv: (v) => ['--phase', v], at: 0, min: 1 },
  ];
  const echoes = (dir, row, value) => {
    const env = render(dir, row.argv(value));
    assert.strictEqual(env.phaseDrop, row.drop, JSON.stringify(env).slice(0, 600));
    return atLeast(env.phaseEchoed, row.min, JSON.stringify(env)).map((v) => v.slice(1, -1));
  };

  for (const row of ECHOES) {
    for (const n of [79, 80, 81]) {
      test(`[bva] ${row.drop} caps each echoed value at 80 (length ${n})`, { skip: row.skip }, (t) => {
        const value = row.sized(n);
        const values = echoes(row.project(value).make(t), row, value);
        const want = Math.min(n, 80);
        if (row.at === null) assert.ok(values.some((v) => v.length === want), values.join('|'));
        else assert.strictEqual(values[row.at].length, want, values.join('|'));
        assert.ok(values.every((v) => v.length <= 80), values.join('|'));
      });
    }
    test(`[hostile] ${row.drop} echoes no control characters`, { skip: row.skip }, (t) => {
      let dir;
      try { dir = row.project(row.control).make(t); } catch (err) { if (!FS_REFUSED_NAME.has(err.code)) throw err; t.skip('FS refuses control characters'); return; }
      const values = echoes(dir, row, row.control);
      assert.ok(values.every((v) => !hasControl(v)), 'echoed values must be single-line and escaped');
    });
  }

  test('[hostile] a bidi override and a zero-width character in --phase are escaped in the warning', (t) => {
    const [bidi, zeroWidth] = [String.fromCharCode(0x202e), String.fromCharCode(0x200b)];
    const token = `9a${bidi}b${zeroWidth}c`;
    const dir = plain('01-x').make(t);
    const r = resolveActiveHooksForPoint(resolveProjectContext(dir), 'plan:pre', { phase: token });
    assert.strictEqual(r.phaseDrop, PHASE_DROP.INVALID_TOKEN);
    const [w] = atLeast(r.phaseEchoed, 1, JSON.stringify(r));
    assert.strictEqual(w, formatDiagnosticToken(token), 'the echoed token is the single owner escape of the caller value');
    assert.strictEqual(w, `"9a\\u202eb\\u200bc"`, 'the bidi and zero-width characters are escaped as \\uXXXX');
    // The warning also reaches stderr, for a host that reads only stdout JSON.
    // Presence only: the same render without --phase writes nothing there.
    assert.strictEqual(renderRaw(dir, ['--raw']).stderr, '');
    assert.notStrictEqual(renderRaw(dir, ['--phase', token, '--raw']).stderr, '', 'the drop warning is missing on stderr');
  });
});

describe('#4030: loop points that no call site scopes to a phase stay unchanged', () => {
  for (const point of ['ship:pre', 'ship:post', 'review:pre']) {
    test(`${point} renders the envelope with no phase field`, (t) => {
      const dir = plain('05-widgets').make(t);
      assert.deepStrictEqual(Object.keys(render(dir, [], point)).sort(), ['activeHooks', 'point', 'rendered']);
    });
  }
});

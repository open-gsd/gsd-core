'use strict';

/**
 * worktree-subdir-controls.test.cjs (#6047, Phase 5 of #4908, ADR-4908 §6).
 * Positive controls for the verb universe; matrix rows C1-C4.
 * Every verb runs from `<linked-worktree>/src/deep` and leaves the main checkout byte-identical.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { verbUniverse } = require('../gsd-core/bin/lib/cli-surface.cjs');
const { EXEMPT, CONTROLS, mkFixture, runFromSubdir, argvFor } = require('./helpers/worktree-subdir-controls.cjs');

const universe = verbUniverse();

describe('verb universe parity', () => {
  test('C1: every CONTROLS and EXEMPT key names a verb in the universe', () => {
    const known = new Set(universe);
    for (const verb of [...Object.keys(CONTROLS), ...Object.keys(EXEMPT)]) {
      assert.ok(known.has(verb), `${verb} is not a verb of the universe`);
    }
  });

  test('C1: CONTROLS and EXEMPT do not overlap', () => {
    const exempt = new Set(Object.keys(EXEMPT));
    assert.deepEqual(Object.keys(CONTROLS).filter((v) => exempt.has(v)), []);
  });

  test('C2: each exemption carries a reason', () => {
    for (const [verb, reason] of Object.entries(EXEMPT)) {
      assert.ok(typeof reason === 'string' && reason.trim().length > 0, `${verb} needs a reason`);
    }
  });

  test('C2: each control declares a known expectation', () => {
    for (const [verb, spec] of Object.entries(CONTROLS)) {
      assert.ok(['acts', 'refuses'].includes(spec.expect), `${verb}: expect must be acts or refuses`);
      assert.ok(Array.isArray(spec.args), `${verb}: args must be an array`);
    }
  });

  test('C1: every verb canonical name maps to a non-empty argv', () => {
    for (const verb of universe) assert.ok(argvFor(verb).every((word) => word.length > 0), verb);
  });
});

describe('controls: act in the worktree they started in', () => {
  for (const [verb, spec] of Object.entries(CONTROLS)) {
    test(`C3/C4: ${verb} ${spec.expect} and leaves the main checkout untouched`, async (t) => {
      const fx = mkFixture();
      t.after(fx.dispose);
      if (spec.seed) spec.seed(fx.wt);
      const { result, before, after } = await runFromSubdir(fx, verb, spec.args);
      assert.equal(result.thrown, undefined, `${verb} did not run: ${result.error}`);
      assert.deepEqual(after.main, before.main, `${verb} changed the main checkout`);
      if (spec.expect === 'acts') {
        assert.notDeepEqual(after.wt, before.wt, `${verb} did nothing in the worktree`);
      } else {
        assert.notEqual(result.exitCode, 0, `${verb} was expected to refuse`);
        assert.deepEqual(after.wt, before.wt, `${verb} refused but changed the worktree`);
      }
    });
  }
});

describe('sweep: no verb of the universe reaches the main checkout', () => {
  test('C4: every verb not exempt and not a control, run with no arguments', async (t) => {
    const fx = mkFixture();
    t.after(fx.dispose);
    const swept = [];
    for (const verb of universe) {
      if (EXEMPT[verb] || CONTROLS[verb]) continue;
      const { result, before, after } = await runFromSubdir(fx, verb);
      assert.equal(result.thrown, undefined, `${verb} did not run: ${result.error}`);
      assert.deepEqual(after.main, before.main, `${verb} changed the main checkout`);
      swept.push(verb);
    }
    assert.equal(swept.length + Object.keys(EXEMPT).length + Object.keys(CONTROLS).length, universe.length);
  });
});

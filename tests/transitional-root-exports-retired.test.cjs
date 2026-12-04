'use strict';

/**
 * #6898 (ADR-4908 section 3, step "Contract"): the closing PR of the 2c-3 program removes the transitional string form of the
 * project root. `string` leaves `RootInput`, and `legacyDispatchCwd` and `contextForRoot` are deleted, so no caller can hand a
 * library function a hand-resolved root any more.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
const projectContext = require(path.join(libDir, 'project-context.cjs'));
const rootInput = require(path.join(libDir, 'root-input.cjs'));
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

describe('the transitional string-root exports are retired (#6898)', () => {
  for (const name of ['legacyDispatchCwd', 'contextForRoot']) {
    test(`project-context no longer exports ${name}`, () => {
      assert.equal(name in projectContext, false);
    });
  }

  test('project-context still exports the resolver and the guard', () => {
    assert.equal(typeof projectContext.resolveProjectContext, 'function');
    assert.equal(typeof projectContext.requireProjectContext, 'function');
  });

  test('projectRootOf returns the root a context carries', () => {
    assert.equal(rootInput.projectRootOf(stubProjectContext('/repo')), '/repo');
  });

  for (const [label, value] of [['a string', '/repo'], ['an empty string', ''], ['null', null], ['a number', 7], ['an array', []]]) {
    test(`projectRootOf rejects ${label} with a TypeError`, () => {
      assert.throws(() => rootInput.projectRootOf(value), (err) => err instanceof TypeError && err.message.includes('projectRootOf'));
    });
  }
});

'use strict';

/**
 * #6898 (ADR-4908 section 3, step "Contract"): the closing PR of the 2c-3 program removes the transitional string form of the
 * project root. `RootInput` and its module `root-input.cts` are deleted, and `legacyDispatchCwd` and `contextForRoot` are deleted,
 * so no caller can hand a library function a hand-resolved root any more.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const libDir = path.join(repoRoot, 'gsd-core', 'bin', 'lib');
const projectContext = require(path.join(libDir, 'project-context.cjs'));
const planningWorkspace = require(path.join(libDir, 'planning-workspace.cjs'));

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

  test('the transitional root-input module is not loadable', () => {
    assert.throws(() => require(path.join(libDir, 'root-input.cjs')), (e) => e.code === 'MODULE_NOT_FOUND');
  });

  test('planning-workspace keeps the pure directory forms the directory-per-call callers use', () => {
    for (const name of ['planningDirFrom', 'planningRootFrom', 'projectConfigPathFrom', 'rootConfigPathFrom', 'planningPathsFrom']) {
      assert.equal(typeof planningWorkspace[name], 'function');
    }
  });
});

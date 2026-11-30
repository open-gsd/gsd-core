'use strict';

/**
 * A resolved-shape ProjectContext for tests that drive a verb with injected git/config deps and never touch
 * the filesystem layout (a fake `/repo`, or a temp dir that is not a git repository). Real-layout tests call
 * `resolveProjectContext(dir)` instead.
 *
 * #6878 (ADR-4908 section 3): the worktree and base-branch verbs take the context, not a directory string.
 */

function stubProjectContext(dir) {
  return Object.freeze({
    projectRoot: dir,
    planningRoot: `${dir}/.planning`,
    worktreeRoot: dir,
    repoRoot: dir,
    gitCommonDir: `${dir}/.git`,
    isLinkedWorktree: false,
    provenance: Object.freeze({
      source: 'test-stub',
      layout: 'standard',
      reason: 'stub',
      degraded: false,
      warnings: Object.freeze([]),
    }),
  });
}

module.exports = { stubProjectContext };

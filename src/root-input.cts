/**
 * The root a planning-workspace helper takes, during the 2c-3 program of #6898 (epic #4908, ADR-4908 section 3).
 *
 * Expand then contract: while the subsystem tranches (#6931 to #6937) convert their functions to take a
 * `ProjectContext`, the helpers accept either form. A string is the root itself; a context contributes
 * `ctx.projectRoot`, the same string every caller passes today (`ctx.planningRoot` is the realpath of `.planning` and
 * differs from the lexical join under a symlinked store, so it is not used for path joining). The closing PR (#6898)
 * removes `string` from `RootInput`, and `tsc` then lists every caller that still hands a helper a hand-resolved root.
 *
 * Leaf module: it imports only a type from `project-context.cts`, so it adds no require cycle (`project-context.cts`
 * already sits inside one with `worktree-safety.cts`).
 */

import type { ProjectContext } from './project-context.cjs';

/** Transitional (#6930): removed by the closing PR of the 2c-3 program (#6898). */
export type RootInput = ProjectContext | string;

/** The project root string a `RootInput` stands for. Throws a TypeError for anything else. */
export function projectRootOf(input: RootInput): string {
  if (typeof input === 'string') return input;
  if (typeof input === 'object' && input !== null && typeof input.projectRoot === 'string') return input.projectRoot;
  throw new TypeError(
    `projectRootOf: expected a ProjectContext (with a string projectRoot) or a string root, got ${input === null ? 'null' : typeof input}`,
  );
}

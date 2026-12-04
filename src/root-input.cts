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

/**
 * The `ProjectContext` a `RootInput` stands for (#6935): a context is itself; a string root, the transitional input, becomes
 * the context whose `projectRoot` is exactly that string (`contextForRoot`, no walk up to an ancestor `.planning`), so the
 * directory the active-workstream store reads does not change. `project-context.cjs` is required here, at call time, because
 * this module is a leaf that `planning-workspace.cts` loads before it. Throws a TypeError for anything else. #6898 removes the
 * string form of `RootInput`, and this reduces to the identity.
 */
export function contextOfRootInput(input: RootInput): ProjectContext {
  if (typeof input === 'string') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- #6935 lazy require: this leaf loads before project-context.cts
    const projectContextMod = require('./project-context.cjs') as typeof import('./project-context.cjs');
    return projectContextMod.contextForRoot(input);
  }
  projectRootOf(input);
  return input;
}

/** The project root string a `RootInput` stands for. Throws a TypeError for anything else. */
export function projectRootOf(input: RootInput): string {
  if (typeof input === 'string') return input;
  if (typeof input === 'object' && input !== null && typeof input.projectRoot === 'string') return input.projectRoot;
  throw new TypeError(
    `projectRootOf: expected a ProjectContext (with a string projectRoot) or a string root, got ${input === null ? 'null' : typeof input}`,
  );
}

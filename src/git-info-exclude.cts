/**
 * Keep a machine-local file out of `git status` without touching any tracked
 * file: append an anchored entry to the enclosing repo's `info/exclude` (#5551).
 *
 * Used for files GSD writes under `.planning/` that are per-machine state, not
 * project content (the milestone claim). A copy that is already tracked is left
 * alone — an exclude entry never untracks, and migrating it is the user's call.
 *
 * Best-effort by contract: never throws. Ignoring is optional, so no failure
 * here (no git, read-only `.git`, odd path) may perturb the caller.
 *
 * #7891: nothing is written through a bare repository found from the folder: a clone
 * can plant one and link its `info/exclude` to any file. A link the user makes in a
 * normal repository stays in use (a clone cannot carry `.git/` contents).
 */

import fs from 'node:fs';
import path from 'node:path';
import { isContainedIn, realPathOf } from './security.cjs';
import { execGit, platformAppendSync, platformEnsureDir } from './shell-command-projection.cjs';
import { splitLines } from './text-lines.cjs';

/** Refuse a bare repository that git finds from the folder. git 2.38 and later read this. */
export const NO_PLANTED_REPOSITORY: readonly string[] = ['-c', 'safe.bareRepository=explicit'];

/** Escape gitignore metacharacters so a directory or file name matches literally. */
function escapeGitignore(s: string): string {
  return s.replace(/[\\*?[]/g, '\\$&');
}

export type GitIgnoreState = 'ignored' | 'not-ignored' | 'no-answer';

/**
 * git's answer on `<dir>/<filename>`, by every rule it reads. A tracked file is
 * `not-ignored`. `no-answer` covers no repository, a git failure and no git.
 * git 2.38 and later only: an older git answers from a planted bare `dir`.
 */
export function gitIgnoreState(dir: string, filename: string): GitIgnoreState {
  try {
    const { exitCode } = execGit([...NO_PLANTED_REPOSITORY, 'check-ignore', '-q', '--', filename], { cwd: dir });
    if (exitCode === 0) return 'ignored';
    return exitCode === 1 ? 'not-ignored' : 'no-answer';
  } catch {
    return 'no-answer';
  }
}

/**
 * Whether git ignores `<dir>/<filename>`, by every rule it reads: a later pattern can take back what
 * `excludeFromGit` wrote, and an entry left behind can hide a path it was not written for (#7521).
 * False when git cannot answer.
 */
export function isIgnoredByGit(dir: string, filename: string): boolean {
  return gitIgnoreState(dir, filename) === 'ignored';
}

/**
 * Whether a `.git` entry is in `dir` or above its real folder. It reads the file
 * system only, so a git that fails does not look like a folder with no repository
 * (git gives exit 128 for both, and its message depends on the locale).
 */
export function isInRepository(dir: string): boolean {
  let current: string;
  try {
    current = fs.realpathSync(dir);
  } catch {
    return true; // unknown: the caller must not treat the folder as free of git
  }
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Exclude `<dir>/<filename>` from git via the repo-local `info/exclude`.
 * `dir` must already exist (it is the spawn cwd). Returns whether the entry is in place.
 */
export function excludeFromGit(dir: string, filename: string): boolean {
  try {
    // gitignore cannot express a line break in a pattern (what follows it would be a second pattern),
    // and git's line output could not be split.
    if (/[\r\n]/.test(dir) || /[\r\n]/.test(filename)) return false;
    // #7891: git answers relative to the real folder. Through a linked `dir`, a `../` in that
    // answer would resolve against the link's parent, which is another folder.
    const realDir = fs.realpathSync(dir);
    // The prefix goes last: stdout is trimmed, and a non-empty prefix ends in `/`, so only an
    // empty prefix (dir is the git root) loses its line; a leading space survives.
    const revParse = execGit(
      [...NO_PLANTED_REPOSITORY, 'rev-parse', '--is-bare-repository', '--git-dir', '--git-path', 'info/exclude', '--show-prefix'],
      { cwd: dir },
    );
    const lines = splitLines(String(revParse.stdout));
    // More lines than paths: a git folder outside `dir` has a line break in its path, and what is left of it is another place.
    if (lines.length > 4) return false;
    const [bare, gitDir, excludeRel, prefix = ''] = lines;
    // Three checks on a planted repository: the option above refuses any bare one found from `dir`
    // (git 2.38 and later); the bare answer covers `core.bare=true` on an older git; a git folder
    // that is `dir` or a folder above it covers `core.bare=false` there.
    if (revParse.exitCode !== 0 || bare !== 'false' || !gitDir || !excludeRel) return false;
    // Both in the long form: git can answer with another name form of Windows than `dir` has.
    if (isContainedIn(realPathOf(dir), realPathOf(path.resolve(realDir, gitDir)))) return false;
    const exclude = path.resolve(realDir, excludeRel);
    // git drops a trailing space unless it is escaped.
    const name = escapeGitignore(filename).replace(/ +$/, (spaces) => '\\ '.repeat(spaces.length));
    const entry = `/${escapeGitignore(prefix)}${name}`;
    const existing = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (splitLines(existing).includes(entry)) return true;
    platformEnsureDir(path.dirname(exclude));
    platformAppendSync(exclude, (existing && !existing.endsWith('\n') ? '\n' : '') + entry + '\n');
    return true;
  } catch {
    // advisory: see the module header.
    return false;
  }
}

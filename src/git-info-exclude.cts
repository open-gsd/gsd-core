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
 */

import fs from 'node:fs';
import path from 'node:path';
import { execGit } from './shell-command-projection.cjs';
import { splitLines } from './text-lines.cjs';

/** Escape gitignore metacharacters so a directory or file name matches literally. */
function escapeGitignore(s: string): string {
  return s.replace(/[\\*?[]/g, '\\$&');
}

/**
 * Whether git ignores `<dir>/<filename>`, by every rule it reads: a later pattern can take back what
 * `excludeFromGit` wrote, and an entry left behind can hide a path it was not written for (#7521).
 * False when git cannot answer.
 */
export function isIgnoredByGit(dir: string, filename: string): boolean {
  try {
    return execGit(['check-ignore', '-q', '--', filename], { cwd: dir }).exitCode === 0;
  } catch {
    return false;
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
    const revParse = execGit(['rev-parse', '--git-path', 'info/exclude', '--show-prefix'], { cwd: dir });
    const [excludeRel, prefix = ''] = splitLines(String(revParse.stdout));
    if (revParse.exitCode !== 0 || !excludeRel) return false;
    const exclude = path.resolve(realDir, excludeRel);
    // git drops a trailing space unless it is escaped.
    const name = escapeGitignore(filename).replace(/ +$/, (spaces) => '\\ '.repeat(spaces.length));
    const entry = `/${escapeGitignore(prefix)}${name}`;
    const existing = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (splitLines(existing).includes(entry)) return true;
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, (existing && !existing.endsWith('\n') ? '\n' : '') + entry + '\n');
    return true;
  } catch {
    // advisory: see the module header.
    return false;
  }
}

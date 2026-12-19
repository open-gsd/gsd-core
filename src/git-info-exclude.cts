/**
 * Keep a machine-local file out of `git status`: append an anchored entry to the
 * enclosing repo's `info/exclude` (#5551), and write its committed counterpart, a
 * `/<file>` line in the `.gitignore` beside it (#5505).
 *
 * Used for per-machine files GSD writes under `.planning/` (the milestone claim, the
 * per-session record and the derived `state.json`, #5505). `excludeFromGit` is the per-clone fallback and holds
 * the one ownership gate for every caller: a repo that merely encloses the project is
 * left alone. It never untracks a tracked copy; the state.json publisher does that in
 * `state-contract.cts`. `ignoreInTree` is the rule a new project commits from the start.
 *
 * Best-effort by contract: never throws, so no failure here may perturb the caller.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execGit } from './shell-command-projection.cjs';
import { splitLines } from './text-lines.cjs';
import { probeGitTopLevel } from './project-context.cjs';
import { isContainedIn } from './security.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5505 `export =` module, as above
import worktreeSafetyMod = require('./worktree-safety.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5505 CJS interop import, as in the sibling config modules
import configFileReadMod = require('./config-file-read.cjs');
const { readConfigFileBounded } = configFileReadMod;

// The one bound for the git calls on a boundary command's hot path (exclude, ownership probe, check-ignore,
// state.json migration). It mirrors DEFAULT_GIT_TIMEOUT_MS (worktree-safety.cts, 10 000 ms). Evidence: worst
// observed git spawn 4669 ms on win32 (tests/helpers/timeouts.cjs, GIT_TIMEOUT_MS), margin 2.14x.
export const GIT_PROBE_TIMEOUT_MS: number = worktreeSafetyMod.DEFAULT_GIT_TIMEOUT_MS;

/** Escape gitignore metacharacters so a directory or file name matches literally. */
function escapeGitignore(s: string): string {
  return s.replace(/[\\*?[]/g, '\\$&');
}

/** True when the repo that git-ignores via info/exclude owns the project: its work tree root is the project root or below it (git's own answer, `toplevel`), else a tracked file sits under the project. */
function repoOwnsProject(projectRoot: string, toplevel: string): boolean {
  const root = path.resolve(projectRoot);
  // `.native` on both: git prints `C:/Users/runneradmin/...` where the plain realpath keeps `\` and an 8.3 `RUNNER~1`, so the plain forms never contain each other on Windows.
  if (isContainedIn(fs.realpathSync.native(toplevel), fs.realpathSync.native(root))) return true;
  // `-s` output starts with the mode digits, never a character `execGit` trims, so one byte of stdout means a tracked path. git is killed at
  // that byte (maxBuffer 1), so a large repo costs one entry, not a listing. Stderr has the same cap: only stdout counts, or a user's GIT_TRACE would read as ownership.
  const r = execGit(['ls-files', '-s', '-z', '--', '.'], { cwd: root, timeout: GIT_PROBE_TIMEOUT_MS, maxBuffer: 1 });
  return r.stdout.length > 0;
}

/**
 * The ignore files are repository content (a hostile clone can commit `.gitignore` as a symlink to a file
 * outside the tree, a FIFO or a huge file), so both writers check them with these two helpers: `lstat` sees
 * the entry itself, so a symlink or any non-regular file is refused, and the read is bounded (#5505, #5759).
 */
function plainEntry(p: string, kind: 'file' | 'dir'): boolean {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  return st === undefined || (kind === 'file' ? st.isFile() : st.isDirectory());
}

/** The text of an ignore file, '' when absent. Throws on a symlink, a non-regular file or one over the config size cap. */
function readIgnoreFile(file: string): string {
  if (!plainEntry(file, 'file')) throw new Error(`not a regular file: ${file}`);
  return readConfigFileBounded(file) ?? '';
}

/**
 * Ask git who decides about `<dir>/<filename>` today. 'ignored': a rule already hides it.
 * 'negated': the last matching rule is a `!` pattern, the user chose to track it (any
 * spelling or glob, git reads them all). 'open': no rule speaks. 'unknown': git failed or timed out
 * (exit 0 matches, 1 matches nothing), so nothing may be decided from it.
 */
function ignoreVerdict(dir: string, filename: string): 'ignored' | 'negated' | 'open' | 'unknown' {
  const r = execGit(['check-ignore', '--no-index', '-v', '--', filename], { cwd: dir, timeout: GIT_PROBE_TIMEOUT_MS });
  if (r.timedOut || (r.exitCode !== 0 && r.exitCode !== 1)) return 'unknown';
  // `-v` prints the deciding rule as `<source>:<line>:<pattern>\t<path>` and exits 0 for a `!` rule too.
  const rule = /:\d+:([^\t]{0,4096})\t/.exec(String(r.stdout));
  // exit 0 with no readable rule (over the bound) is a match whose kind is unknown, not an absence
  if (!rule) return r.exitCode === 0 ? 'unknown' : 'open';
  return rule[1].startsWith('!') ? 'negated' : 'ignored';
}

/**
 * Exclude `<dir>/<filename>` from git via the repo-local `info/exclude`, for a project rooted at
 * `projectRoot`. `dir` must already exist (it is the spawn cwd). Returns true when the file is now
 * hidden by a rule (the entry was appended or a rule already hides it), false when nothing hides it
 * (the repo does not own the project, the user negated it, or a git call failed).
 */
export function excludeFromGit(projectRoot: string, dir: string, filename: string): boolean {
  try {
    // gitignore cannot express a newline in a pattern, and git's line output could not be split.
    if (/[\r\n]/.test(dir)) return false;
    // The prefix goes last: stdout is trimmed, and a non-empty prefix ends in `/`, so only an
    // empty prefix (dir is the git root) loses its line; a leading space survives.
    const revParse = probeGitTopLevel(dir, execGit, { timeout: GIT_PROBE_TIMEOUT_MS, queries: ['--git-path', 'info/exclude', '--show-prefix'] });
    // LF only: an empty prefix is an empty line between the two paths, which a line splitter would drop
    const [excludeRel, prefix = '', toplevel] = String(revParse.stdout).split('\n');
    if (revParse.exitCode !== 0 || !excludeRel || !toplevel) return false;
    if (!repoOwnsProject(projectRoot, toplevel)) return false;
    // git resolves the path (a linked worktree uses the shared file); nothing here builds a `.git/...` path by hand.
    const exclude = path.resolve(dir, excludeRel);
    const entry = `/${escapeGitignore(prefix)}${escapeGitignore(filename)}`;
    // git decides first: our own entry reads as 'ignored', and a later `!` rule (in-tree or global) still wins over a stale entry.
    const verdict = ignoreVerdict(dir, filename);
    if (verdict !== 'open') return verdict === 'ignored';
    // linked worktrees share this file: two racing publishes may both append the entry, and git reads a duplicated line as one
    if (!plainEntry(path.dirname(exclude), 'dir')) return false;
    const existing = readIgnoreFile(exclude);
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, (existing && !existing.endsWith('\n') ? '\n' : '') + entry + '\n');
    return true;
  } catch {
    // advisory: see the module header.
    return false;
  }
}

/** The anchored rule line `ignoreInTree` writes: the one builder, so a reader of the rule file (cmdCommit's migration carry) cannot drift from the writer. */
export function ignoreRuleLine(filename: string, subpath = ''): string {
  return `/${subpath}${escapeGitignore(filename)}`;
}

/**
 * How the ignore file `rel` (relative to `cwd`) differs from the index, or from HEAD with `staged`:
 * 'none', 'ours' (the one added `ignoreRuleLine` and nothing else) or 'edited' (anything else, or a git
 * failure). The one reader of that diff, so the migration's gate and cmdCommit's carry cannot disagree
 * about what counts as the user's edit. The diff, unlike `git show` output, survives execGit's trimming of
 * a trailing blank line and an empty file; whitespace edits stay visible. `--no-color --no-ext-diff
 * --no-textconv --text`: the text is parsed, so the user's color.ui=always, diff.external, textconv driver
 * or `-diff`/`binary` attribute must not reach it.
 */
export function ruleFileChange(cwd: string, rel: string, filename: string, staged: boolean): 'none' | 'ours' | 'edited' {
  const diff = execGit(['--literal-pathspecs', 'diff', ...(staged ? ['--cached'] : []), '--no-color', '--no-ext-diff', '--no-textconv', '--text', '-U0', '--', rel], { cwd, timeout: GIT_PROBE_TIMEOUT_MS });
  if (diff.exitCode !== 0) return 'edited';
  // split on LF only: `splitLines` would strip the `\r` of a CRLF-only edit of a rule line and hide the user's change
  const body = diff.stdout.split('\n');
  const hunk = body.findIndex((l) => l.startsWith('@@'));
  const changed = hunk < 0 ? [] : body.slice(hunk).filter((l) => /^[+-]/.test(l));
  // a last line without its newline shows as the same line removed and added: that pair is the append itself, not an edit
  if (changed.length === 3 && changed[0].slice(1) === changed[1].slice(1) && changed[0][0] === '-' && changed[1][0] === '+') changed.splice(0, 2);
  if (changed.length === 0) return 'none';
  return changed.length === 1 && changed[0] === `+${ignoreRuleLine(filename)}` ? 'ours' : 'edited';
}

/**
 * Write the committed counterpart of `excludeFromGit`: an anchored `/<filename>` line in
 * `<dir>/.gitignore`, created or extended once (idempotent). `subpath` is a raw glob prefix below
 * `dir` (`workstreams/* /` without the space), for copies the file has in nested directories. A `!`
 * line the user wrote for the file is kept as their decision. Returns true when the rule is in place.
 */
export function ignoreInTree(dir: string, filename: string, subpath = ''): boolean {
  try {
    const rule = inspectIgnoreRule(dir, filename, subpath);
    if (rule.state === 'present') return true;
    if (rule.state !== 'absent') return false;
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, '.gitignore'), (rule.existing && !rule.existing.endsWith('\n') ? '\n' : '') + rule.line + '\n');
    return true;
  } catch {
    return false;
  }
}

/**
 * What `<dir>/.gitignore` says about the file, without writing: 'present' (our rule is there), 'negated' (the
 * user's `!` line names it), 'absent' (the rule may be written) or 'unsafe' (the file or its directory is a
 * symlink or not a regular file, or is over the size cap: never touched). `existing` is the text read. The
 * migration asks before it untracks, so a copy it cannot ignore is never taken out of the index.
 */
export function inspectIgnoreRule(dir: string, filename: string, subpath = ''): { state: 'present' | 'negated' | 'absent' | 'unsafe'; line: string; existing: string } {
  const line = ignoreRuleLine(filename, subpath);
  try {
    if (!plainEntry(dir, 'dir')) return { state: 'unsafe', line, existing: '' };
    const existing = readIgnoreFile(path.join(dir, '.gitignore'));
    const present = splitLines(existing);
    // Git decides what a negation is: `!state.json`, an `info/exclude` line or a parent `.gitignore` all count, not only our literal spelling.
    if (present.includes(`!${line}`)) return { state: 'negated', line, existing };
    if (present.includes(line)) return { state: 'present', line, existing };
    const verdict = subpath === '' ? ignoreVerdict(dir, filename) : 'open';
    // a failed probe cannot rule out a user's negation: the copy stays tracked
    if (verdict === 'unknown') return { state: 'unsafe', line, existing };
    return { state: verdict === 'negated' ? 'negated' : 'absent', line, existing };
  } catch {
    return { state: 'unsafe', line, existing: '' };
  }
}

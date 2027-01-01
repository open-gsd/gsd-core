/**
 * Evaluation-scope resolver (#5164, epic #5056, ADR-5057 §4 second bullet): the ONE answer to
 * "which commits and which file set does this gate or workflow step evaluate for this plan,
 * phase or quick task".
 *
 * Before this module every consumer derived its own answer — `HEAD~1..HEAD`, `DIFF_BASE..HEAD`,
 * `git log --all --grep` — and all of them disagreed with each other and with the work they
 * meant to scope. Three constraints from the design lock hold here:
 *
 *   1. The scope is the UNION of each commit's own file set, never a range. A range keeps every
 *      interleaved non-phase commit in its window (measured on a 9,676-commit repo: the range
 *      held 23, 194 and 602 files where the union of the phase's commits held 9, 42 and 69).
 *   2. Only commits reachable from the evaluated ref count (`git log --all` is gone). A commit
 *      that lives only on another branch is NAMED in `unreachable` and contributes nothing.
 *   3. An empty union never becomes an empty scope that reviews nothing and reports success. It
 *      degrades to wider evidence (the phase-directory range) and SAYS so (`status: 'degraded'`,
 *      `reason`). What the union drops is named by path, not counted: `outsideUnion` (range
 *      minus union) and `missingOnDisk` (scoped paths that no longer exist).
 *
 * A phase's commits are the `## Task Commits` rows of its SUMMARY files (path-anchored: no commit
 * message grep, the class re-fixed in #2989/#3191/#3503/#3995). A plan's commits are the
 * reachable commits whose SUBJECT is `<type>(<phase>-<plan>):`, anchored and zero-padding
 * tolerant (#4003). The row parse is a port of the byte-parity model from the closed PR #4127.
 *
 * Every git call goes through the `execGit` seam, which bounds each subprocess (its default
 * budget); a timeout or a missing git is `unresolvable`, never a throw and never an empty scope.
 *
 * A gate module: imports no io module and writes nothing; `evaluateEvaluationScope` returns a
 * `GateResult` the command router formats (`check evaluation-scope`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { execGit as execGitSeam } from './shell-command-projection.cjs';
import type { SpawnResultOutput } from './shell-command-projection.cjs';
import { gateVerdict, gateUnreadable, gateUsageFailure, isGateUsageFailure, GATE_FAILURE_CODE } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import { readGateArgs } from './gate-args.cjs';
import { resolveContainedPath, resolvePhaseDir } from './gate-phase-context.cjs';
import { escapeEre } from './pattern.cjs';
import { tryWithinRoot, tryWithinRootLexical, tryWithinOnDisk, isSameOnDisk, isSameEntry, PathAcceptance } from './security.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspaceMod = require('./planning-workspace.cjs');
const { readScopedConfigValue } = planningWorkspaceMod;
import { readPlanScanEvidence, statEvidence, lstatEvidence } from './gate-evidence.cjs';
import { requireProjectContext, probeGitTopLevel, probeOwnRepository, readOwnGitEntry, readRootGitEntry, resolveProjectContext, type ProjectContext } from './project-context.cjs';
import { withGitConfig } from './read-only-git-env.cjs';
import { NO_PLANTED_REPOSITORY } from './git-info-exclude.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

/** What is being evaluated. A plan id is `<phase>-<plan>` ("03-01", "3-1", "03A-02"). */
export type ScopeUnit =
  | { kind: 'phase'; phase: string; /** An already-resolved absolute phase directory (skips the phase lookup). */ phaseDir?: string }
  | { kind: 'plan'; planId: string }
  | { kind: 'quick'; id: string };

export interface ScopeOptions {
  /** The ref the scope is evaluated on. Default `HEAD`. */
  ref?: string;
  /** Commits that are ancestors of (or equal to) this commit are excluded — wave scoping (#3661). */
  since?: string;
  /** Git pathspecs: only commits touching one of these count (plan/quick units). */
  pathspecs?: readonly string[];
  /** Bound a plan/quick lookup at the latest reachable tag (`<tag>..<ref>`). Default false. */
  milestoneBound?: boolean;
  /** Carry each commit's body in `commits[].body`. Default false. */
  includeBody?: boolean;
  /** Carry each commit's own file list in `commits[].files`. Default true for phase, false otherwise. */
  includeFiles?: boolean;
  /** Maximum commits a subject lookup returns. Default 200. */
  maxCommits?: number;
  /** Plan/quick units only: answer "which commits" and skip the per-commit file lookups. */
  commitsOnly?: boolean;
  /** Plan/quick units only: only commits made since this git date ("1 hour ago", "2026-10-01"). */
  committedSince?: string;
  /**
   * Plan/quick units only: look the commits up across every local branch instead of the ones reachable from `ref`,
   * and report the newest commit's time as `latestCommitTime` (#6117). For a progress probe: a worktree executor's
   * commits sit on its own unmerged agent branch until the wave merges. The gates keep the reachable-from-ref
   * contract (#5164); only this explicit opt-in widens the lookup.
   */
  allBranches?: boolean;
  /** Git runner. Default: `execGit` from shell-command-projection. */
  execGit?: GitRunner;
  /** Shas per git argv chunk (default 400, safely under the Windows 32,767-char limit). A test seam. */
  shaChunk?: number;
}

export type GitRunner = (args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => SpawnResultOutput;

export interface ScopeCommit {
  sha: string;
  subject: string;
  body?: string;
  files?: string[];
}

export type ScopeSource = 'task-commits' | 'plan-subjects' | 'quick-subjects' | 'phase-range' | 'none';

/**
 * `resolved`      the scope is exactly what the unit's own commits touched.
 * `degraded`      the preferred evidence was absent or empty; `files` come from WIDER evidence and
 *                 `reason` says why. A consumer must surface this, never treat it as a clean scope.
 * `unresolvable`  git or the phase could not be read; `files` is empty and means "could not look".
 */
export type ScopeStatus = 'resolved' | 'degraded' | 'unresolvable';

export interface EvaluationScope {
  unit: ScopeUnit;
  status: ScopeStatus;
  source: ScopeSource;
  /**
   * Present whenever `status` is not `resolved`, and for a plan/quick unit that matched no commits
   * (`no-matching-commits`: git was read and the answer is "none" — not an unread scope).
   */
  reason: string | null;
  commits: ScopeCommit[];
  /** Only with `allBranches`: the committer time (unix seconds) of the newest matching commit, or null when none matched. */
  latestCommitTime?: number | null;
  /** Every path the scope touched, deleted ones included. */
  changedFiles: string[];
  /** `changedFiles` that exist on disk — the reviewable set. */
  files: string[];
  /** `changedFiles` that no longer exist on disk, by name. */
  missingOnDisk: string[];
  /**
   * Range minus union: files changed in the phase window by commits that are not the unit's. What a
   * listed catch-up merge brought in from the base branch is base work, and is not named here.
   */
  outsideUnion: string[];
  /** Listed commit ids not reachable from the ref (other branch, dropped by a rebase), by name. */
  unreachable: string[];
  /**
   * Phase units: the live SUMMARY files that have a `## Task Commits` section from which no commit id could be read, by
   * name. Their work is not in the scope, so a reviewer must be told rather than left to assume the scope is complete (#6215).
   */
  unparsedSummaries: string[];
  /** The phase-start anchor (parent of the commit that first added the phase dir); null if none. */
  rangeBase: string | null;
}

/** The most code points `toMessageText` returns. */
export const MESSAGE_VALUE_MAX = 200;

/**
 * A configured `sub_repos` name or a file name as it may stand inside a gate `message` (#7317): every run of control
 * characters, format characters (bidirectional controls and tags included), line and paragraph separators, variation
 * selectors and spaces is one space, and the text is cut to `MESSAGE_VALUE_MAX`. The structured fields of a payload
 * keep the value as it is.
 */
export function toMessageText(value: string): string {
  const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]+/gu, ' ');
  const points = Array.from(flat);
  return points.length > MESSAGE_VALUE_MAX ? `${points.slice(0, MESSAGE_VALUE_MAX - 1).join('')}\u2026` : flat;
}

/**
 * The sentence a phase-scoped gate adds to a finding made without the phase's commits (#7317): its
 * verdict stands, but what only a commit could show was not seen. "Could not be determined" covers
 * both a failed git call and a phase whose history has no start point (`…:no-phase-start-anchor`),
 * where git did answer.
 */
export function unreadCommitsNote(reason: string): string {
  return `The phase's commits could not be determined (${toMessageText(reason)}), so evidence in them was not seen.`;
}

/** #7888: the same note for the files that the summaries list. */
export function unreadListedFilesNote(reason: string): string {
  return `The files that the summaries list were not read (${toMessageText(reason)}), so evidence in them was not seen.`;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** Paths that are never part of a code-review or UI scope (planning artifacts, lockfiles). */
export const SCOPE_EXCLUSION_PATHSPECS: readonly string[] = Object.freeze([
  ':!.planning/', ':!ROADMAP.md', ':!STATE.md',
  ':!*-SUMMARY.md', ':!*-VERIFICATION.md', ':!*-PLAN.md',
  ':!package-lock.json', ':!yarn.lock', ':!Gemfile.lock', ':!poetry.lock',
]);

/** 41 chars per sha; 400 of them stay well under the 28K Windows-safe argv chunk. */
const SHA_CHUNK = 400;
const DEFAULT_MAX_COMMITS = 200;
const MAX_PATHSPECS = 20;
const MAX_SUB_REPOS = 64;
const MAX_ID_LOOKUPS = 1024;

// ─── SUMMARY `## Task Commits` extraction (port of the #4127 model) ───────────

const TASK_COMMITS_HEADING = /^## Task Commits[ \t\r]*$/;
const NEXT_HEADING = /^## /;
// `**Task N:` with an optional qualifier between the number and the colon (`**Task 1 (tracer):**`, `**Task 1 RED:**`, #6215).
const TASK_ROW_PREFIX = /^[ \t]*(?:(?:[0-9]+\.|[-*])[ \t]*)?\*\*Task[ \t]+[0-9]+(?:[^0-9:*\r\n][^:*\r\n]*)?:/;
// A task row the strict label does not recognise (`**Task 1 - tracer**`, `**Task 1 (x)**:`): counted as an unread row.
const TASK_ROW_LOOSE = /^[ \t]*(?:(?:[0-9]+\.|[-*])[ \t]*)?\*\*Task[ \t]+[0-9]+/;
// A list item nested under a task row (`  - RED \`<sha>\``): the TDD commits gsd-executor writes under the task (#6215).
const SUB_BULLET = /^([ \t]+)(?:[-*+]|[0-9]+\.)[ \t]/;
const PLAN_METADATA_LINE = /\*\*Plan metadata:?\*\*/;
const HEX_TOKEN = /`[0-9a-f]{7,40}`/g;

/** Indentation width in columns, a tab advancing to the next multiple of 4. */
function indentWidth(line: string): number {
  let width = 0;
  for (const ch of /^[ \t]*/.exec(line)?.[0] ?? '') width = ch === '\t' ? width + 4 - (width % 4) : width + 1;
  return width;
}

/**
 * The commit ids a SUMMARY names, in document order, duplicates included. Section-scoped (every
 * `## Task Commits` section), row-scoped (an optional list marker, the `**Task N:` label closed by
 * its FIRST `**`) and backtick-anchored: only backticked lowercase hex AFTER that closing bold
 * counts, so a sha quoted in prose or on the `**Plan metadata:**` line is not a task commit.
 */
export function extractTaskCommitRefs(text: string): string[] {
  return scanTaskCommits(text).refs;
}

/**
 * `extractTaskCommitRefs` plus whether the text has a `## Task Commits` section and how many task rows yielded no id.
 * A task row may carry a qualifier before its colon, and the backticked ids on the first list level nested under a task
 * row (deeper than the row; wrapped continuation lines allowed, a blank line or an unindented line ends the row) belong
 * to that row, so a TDD task's RED and GREEN sub-bullets are read (#6215).
 */
function scanTaskCommits(text: string): { refs: string[]; sectionFound: boolean; unreadRows: number } {
  const refs: string[] = [];
  let inside = false;
  let sectionFound = false;
  let unreadRows = 0;
  let rowIndent = -1; // column of the task row whose sub-bullets are being read; -1 when none
  let rowIds = 0;
  let subIndent = -1; // column of the first nested list level under that row
  const tokens = (from: string): void => {
    const found = from.match(HEX_TOKEN) ?? [];
    for (const token of found) refs.push(token.slice(1, -1));
    rowIds += found.length;
  };
  const endRow = (): void => {
    if (rowIndent !== -1 && rowIds === 0) unreadRows += 1;
    rowIndent = -1; rowIds = 0; subIndent = -1;
  };
  for (const line of text.split('\n')) {
    if (TASK_COMMITS_HEADING.test(line)) { endRow(); inside = true; sectionFound = true; continue; }
    if (NEXT_HEADING.test(line)) { endRow(); inside = false; continue; }
    if (!inside) continue;
    const row = TASK_ROW_PREFIX.exec(line);
    if (row) {
      endRow();
      rowIndent = indentWidth(line);
      const rest = line.slice(row[0].length);
      const close = rest.indexOf('**');
      if (close !== -1) tokens(rest.slice(close + 2));
      continue;
    }
    if (TASK_ROW_LOOSE.test(line)) { endRow(); unreadRows += 1; continue; }
    if (rowIndent === -1) continue;
    if (line.trim() === '' || indentWidth(line) <= rowIndent) { endRow(); continue; }
    const nested = SUB_BULLET.exec(line);
    if (!nested) continue; // a wrapped continuation of the row's description
    const width = indentWidth(line);
    if (subIndent === -1 || width < subIndent) subIndent = width;
    if (width === subIndent && !PLAN_METADATA_LINE.test(line)) tokens(line);
  }
  endRow();
  return { refs, sectionFound, unreadRows };
}

// ─── Plan-id → anchored subject pattern ───────────────────────────────────────

/**
 * Tolerate zero padding in the leading integer of a phase or plan segment (#4003, #4619, #4748);
 * everything after the integer (`A`, `.1.2`) is matched literally.
 */
function paddedPattern(value: string): string {
  const m = /^(\d+)(.*)$/.exec(value);
  if (!m) return escapeEre(value);
  const intPart = (m[1] ?? '').replace(/^0+(?=\d)/, '');
  return `0*${escapeEre(intPart)}${escapeEre(m[2] ?? '')}`;
}

/**
 * The `<phase>-<plan>` fragment of a plan subject pattern, or null when `id` is not that shape.
 *
 * Zero-padding tolerant in both halves: `03-01` yields `0*3-0*1`, so `feat(03-01):`, `test(3-1):`
 * and `fix(03-01)!:` match while `feat(03-010):` does not (#4003, #4619, #4748).
 */
function phasePlanPattern(id: string): string | null {
  const dash = id.indexOf('-');
  const phasePart = dash > 0 ? id.slice(0, dash) : '';
  const planPart = dash > 0 ? id.slice(dash + 1) : '';
  if (/^[0-9A-Za-z.]+$/.test(phasePart) && /^[0-9A-Za-z.]+$/.test(planPart)) {
    return `${paddedPattern(phasePart)}-${paddedPattern(planPart)}`;
  }
  return null;
}

/**
 * The anchored subject pattern for a `<phase>-<plan>` ERE fragment, optionally behind one scope
 * qualifier as the group `(<qualifier>-)?`.
 *
 * Every spelling of a plan id goes through this one builder: the bare id, the id carrying the
 * configured project code (#5271), and the workstream-qualified id `<ws>-<phase>-<plan>` that #5177
 * proposes. The qualifier is ERE-escaped, so a workstream name (a path segment, not a project-code
 * token) is matched literally. The group is a real capture group, never `(?:…)`: the pattern goes
 * to `git log --extended-regexp`, and POSIX ERE has no non-capturing group.
 */
export function qualifiedPlanSubjectPattern(fragment: string, qualifier: string | null = null): string {
  const group = qualifier === null ? '' : `(${escapeEre(qualifier)}-)?`;
  return `^[a-z]+\\(${group}${fragment}\\)!?:`;
}

/**
 * The `<CODE>-` prefix of `planId` when it is EXACTLY the project's configured `project_code`
 * followed by a dash — the separator included — else null.
 *
 * The match is CASE-SENSITIVE and anchored to the configured value. The phase-id module's
 * `stripProjectCodePrefix` grammar (case-insensitive, any code before a digit) recognises ANY
 * letter prefix, which is deliberately wider than the project: `AUTH-01-02` and `setup-1-2` are
 * ids this project never assigned a code to, and stripping their prefixes made them resolve
 * another plan's commits (#5271). Only the code the project actually configures may be
 * stripped, so an id that merely LOOKS coded keeps its literal-match guarantee.
 */
function configuredCodePrefix(planId: string, projectCode: string | null): string | null {
  if (projectCode === null || !isUsableProjectCode(projectCode)) return null;
  const prefix = `${projectCode}-`;
  return planId.startsWith(prefix) ? prefix : null;
}

/**
 * The anchored subject pattern for a plan id, or null when `planId` is empty, over-long or carries a
 * control / whitespace character.
 *
 * A `<phase>-<plan>` id (`03-01`) is zero-padding tolerant: `feat(03-01):`, `test(3-1):` and
 * `fix(03-01)!:` match, `feat(03-010):` does not. An id carrying the CONFIGURED project code
 * (`PRJ-01-01` with `project_code: "PRJ"`, #5271) matches either spelling of the SAME plan —
 * `feat(PRJ-01-01):` and `feat(01-01):` — because the two init verbs hand out different phase
 * tokens for one plan. The code is stripped ONLY when it is the configured one: an id like
 * `AUTH-01-02` or `setup-1-2`, which merely looks coded, is matched LITERALLY — every ERE
 * metacharacter escaped — so it can only match a commit naming that exact id and never widens the
 * pattern to another plan's commits. Any other id (a plan FILE NAME that does not follow the
 * numbering) is matched literally for the same reason.
 *
 * `projectCode` is the project's configured `project_code`; with none (no config, no `planningDir`),
 * every id is matched literally, which is the pre-#5271 behaviour.
 */
export function planSubjectPattern(planId: string, projectCode: string | null = null): string | null {
  if (planId.length === 0 || planId.length > 200 || /[\s\x00-\x1f\x7f]/.test(planId)) return null;
  const direct = phasePlanPattern(planId);
  if (direct) return qualifiedPlanSubjectPattern(direct);
  // #5271: `init.execute-phase` returns `phase_number: "PRJ-01"` where `init.plan-phase` returns
  // `padded_phase: "01"`, and every gate builds its `--plan` from the former. Splitting `PRJ-01-01`
  // at its FIRST dash leaves `01-01` as the plan half, which is not a plan number, so the id fell
  // through to the literal pattern that no executor commit can ever carry — an empty scope at exit
  // 0, which is the correct answer for a plan that has NOT started and the wrong one for one that
  // has. Retry on the CONFIGURED project-code-stripped id, with the code OPTIONAL so the commit the
  // executor actually wrote still matches.
  //
  // The `(PRJ-)?` group comes from `qualifiedPlanSubjectPattern`, and it rides ONLY on a remainder
  // that could be a plan number, so an empty or non-numeric remainder keeps the whole id literal —
  // never WIDER than the pre-#5271 pattern.
  const prefix = configuredCodePrefix(planId, projectCode);
  if (prefix !== null) {
    const stripped = planId.slice(prefix.length);
    const coded = phasePlanPattern(stripped);
    // The only remainder `phasePlanPattern` cannot split is the N-segment milestone shape
    // (`01-02-03`), so require that whole shape: a bare `1`, `01-` or a trailing dash would
    // otherwise widen the optional group onto `feat(1):`.
    const planShaped = coded !== null || /^\d[0-9A-Za-z.]*(-[0-9A-Za-z.]+){2,}$/.test(stripped);
    if (!planShaped) return qualifiedPlanSubjectPattern(escapeEre(planId));
    return qualifiedPlanSubjectPattern(coded ?? escapeEre(stripped), projectCode);
  }
  return qualifiedPlanSubjectPattern(escapeEre(planId));
}

/**
 * Whether a configured `project_code` can safely be stripped from a plan id and put in a pattern.
 *
 * `config-set` stores `project_code` unvalidated and docs/CONFIGURATION.md calls it "any short
 * string", so this is a SAFETY check, not the phase-id module's uppercase grammar: a letter first,
 * then letters, digits, `_`, `.` or `-`, at most 32 characters. That admits `gsd` and `AUTH-X`
 * (which the uppercase grammar left in the #5271 symptom) while excluding whitespace, control
 * characters and anything long enough to be a sentence. The value is ERE-escaped by the pattern
 * builder, so no metacharacter it admits can change the pattern.
 */
function isUsableProjectCode(code: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/.test(code);
}

/**
 * The project's configured `project_code`, or null when it is absent, non-string or unusable
 * (`isUsableProjectCode`). An unusable value reads as ABSENT: the coded id keeps its LITERAL
 * spelling, which is never WIDER than the pre-#5271 pattern, since a literal id can only match a
 * subject naming that exact id.
 */
function configuredProjectCode(ctx: ProjectContext): string | null {
  const { present, value } = readScopedConfigValue(ctx, ['project_code']);
  if (!present || typeof value !== 'string') return null;
  return isUsableProjectCode(value) ? value : null;
}

// ─── Git plumbing ─────────────────────────────────────────────────────────────

class ScopeUnreadable extends Error {
  readonly reason: string;
  /** git's exit status when the failure was a plain non-zero exit (not a timeout, a missing git or a call that did not finish). */
  readonly exitCode: number | null;
  constructor(reason: string, exitCode: number | null = null) {
    super(reason);
    this.reason = reason;
    this.exitCode = exitCode;
  }
}

type Git = (args: string[], cwd?: string) => string;

/** The git subcommand of `args`: the first argument after any leading `-c <key=value>` pairs and a leading `--no-literal-pathspecs` (a top-level option, so it precedes the subcommand). */
function gitSubcommand(args: readonly string[]): string {
  let index = 0;
  while (args[index] === '-c') index += 2;
  if (args[index] === '--no-literal-pathspecs') index += 1;
  return args[index] ?? '';
}

/**
 * git settings that hold over a `planning.sub_repos` workspace's own `.git/config`, on every git call of the
 * sub_repos path, root included:
 * - `core.fsmonitor`, `log.showSignature`, `gpg.program`: a read-only command starts no program for them.
 * - `merge.renormalize`: a merge that is made again runs no content filter.
 * Covered in another way: a fetch of a missing object by `localObjectsOnly`; a merge driver of the sub-repo's own
 * config by `driverOverrideEnv`, because each has its own name; the settings that change a list of names by
 * `LISTING_SETTINGS`, on each path.
 * Bounded by construction: at most MAX_SUB_REPOS + 1 repos, each a fixed number of calls, each
 * bounded by the runner's timeout.
 */
const SUB_REPO_GIT_HARDENING: readonly string[] = [
  '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'gpg.program=false', '-c', 'merge.renormalize=false',
];

/**
 * git's defaults for the settings of a user that change the names that `log`, `show` and `diff` list, in every
 * repository: `diff.relative` (strips the folder's prefix), `diff.renames` and the rename limits, the merge rename
 * settings (a merge that is made again), `log.showRoot` (no names for the first commit) and `log.diffMerges` (`-m`
 * makes a merge again with `remerge`). `core.quotepath` keeps a name as it is. The rename limit of a diff is 1000
 * and that of a merge 7000, as in git. `diff.ignoreSubmodules=none` leaves out no submodule for the user's sake; a
 * `submodule.<name>.ignore` still counts, so the project's `.gitmodules` does.
 */
const LISTING_SETTINGS: readonly string[] = [
  'core.quotepath=off', 'diff.relative=false', 'diff.renames=true', 'diff.renameLimit=1000', 'merge.renames=true',
  'merge.renameLimit=7000', 'merge.directoryRenames=conflict', 'log.showRoot=true', 'log.diffMerges=separate',
  'diff.ignoreSubmodules=none',
].flatMap((setting) => ['-c', setting]);

/** The same for `diff.orderFile`, which only an option overrides: one that is not there stops git. */
const LISTING_OPTIONS: readonly string[] = ['-O/dev/null'];

/**
 * The environment in which git's own merge stands in for the merge driver of each name of `names`, after the config
 * entries that `given` already has. In the environment a name may hold `=`; git itself refuses a line break in a
 * name. A driver that fails, as `git merge-file` does on a binary file, is a conflict that keeps our side, which is
 * what git does for such a file. Drivers in the workspace root's own config still run: the root is the user's own
 * repository.
 */
export function driverOverrideEnv(
  names: readonly string[], given: Record<string, string | undefined> = process.env,
): Record<string, string> {
  let added: Record<string, string> = {};
  for (const name of names) {
    // `union` and `binary` are git's own drivers under these names.
    const union = name === 'union' ? ' --union' : '';
    const merge = name === 'binary' ? 'exit 1' : `git merge-file${union} --marker-size=%L %A %O %B || exit 1`;
    added = { ...added, ...withGitConfig({ ...given, ...added }, `merge.${name}.driver`, merge) };
  }
  return added;
}

/**
 * A lookup never fetches a missing object (#7888). `GIT_NO_LAZY_FETCH` says so to git. A git that does not know it
 * obeys `GIT_ALLOW_PROTOCOL`: the empty list allows no transport. Used for every call of the sub_repos path and for
 * the commit lookups in the project folder. The history reads of the single-repo path keep the user's setup.
 */
function localObjectsOnly(runner: GitRunner): GitRunner {
  // `LC_ALL`: git's words for a missing object are read below.
  return (args, opts) => runner(args, { ...opts, env: { ...opts?.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C' } });
}

/** What git prints when it needs an object that a partial clone does not hold and it cannot fetch it. */
const MISSING_OBJECT_RE = /could not fetch [0-9a-f]+ from promisor remote|lazy fetching disabled/;

/**
 * A listing of file names detects renames as git does by default. To compare edited contents git needs both files, and
 * a partial clone may not hold the old one. The listing is then made again with renames of equal content only, which git
 * reads from the object ids: a rename with an edit lists both names there, and the old one is in `missingOnDisk`.
 */
function listNames(list: (renames: readonly string[]) => string): string {
  try {
    return list([]);
  } catch (error) {
    if (!(error instanceof ScopeUnreadable && error.reason.endsWith(NOT_IN_CLONE))) throw error;
    return list(['-M100%']);
  }
}
const NOT_IN_CLONE = ':a needed object is not in this clone';

/**
 * #6272: every `git log` and `git show` whose output this module parses (a sha, a time, a name list) states
 * `--no-show-signature`.
 * The single-repo path keeps the user's git config, and with `log.showSignature=true` a signed commit's `gpg:` lines
 * land before its record, so the parser read the first field as something other than a sha and dropped the commit
 * silently, and a `git show --name-only` listed the `gpg:` text as file names. The flag is also stated on the sub_repos
 * path, where `SUB_REPO_GIT_HARDENING` already sets the config. The name-listing calls likewise state
 * `LISTING_SETTINGS` and `LISTING_OPTIONS`.
 */
const NO_SHOW_SIGNATURE = '--no-show-signature';

// `dir` is a directory per call (the project root, or one sub-repo of a `planning.sub_repos` workspace), not a project root.
function stdoutOrThrow(result: SpawnResultOutput, args: readonly string[]): string {
  if (result.timedOut) throw new ScopeUnreadable('git-timeout');
  if (result.exitCode === 127) throw new ScopeUnreadable('git-unavailable');
  // A spawn error or a signal kill: `execGit` reports exit 1 for it, which is also git's "no". It carries no exit
  // status here, so no caller can read it as an answer (#7317).
  if (result.error || result.signal) throw new ScopeUnreadable(`git-failed:${gitSubcommand(args)}:did-not-finish`);
  if (result.exitCode !== 0) {
    const missing = MISSING_OBJECT_RE.test(result.stderr) ? NOT_IN_CLONE : '';
    throw new ScopeUnreadable(`git-failed:${gitSubcommand(args)}${missing}`, result.exitCode);
  }
  return result.stdout;
}

function makeGit(dir: string, runner: GitRunner, leading: readonly string[] = []): Git {
  return (args, cwd = dir) => stdoutOrThrow(runner([...leading, ...args], { cwd }), args);
}

/** The top level of the work tree that owns `dir`, asked through the seam's probe (ADR-4908 §6) and judged like every other git answer here. */
function topLevelOf(dir: string, runner: GitRunner, leading: readonly string[] = []): string {
  return stdoutOrThrow(probeGitTopLevel(dir, runner, { leading, whole: true }), ['rev-parse']);
}

/**
 * Run a git question whose exit status 1 is a legitimate "no" (`merge-base --is-ancestor`,
 * `rev-parse --verify --quiet`). Exit 1 returns `null`; every other failure — a timeout, a missing
 * git, a call that did not finish, a bad object (exit 128) — still rethrows, so a hung or broken git is `unresolvable`, never a
 * silent "no".
 */
function gitOrNo(git: Git, args: string[], cwd?: string): string | null {
  try {
    return git(args, cwd);
  } catch (error) {
    if (error instanceof ScopeUnreadable && error.exitCode === 1) return null;
    throw error;
  }
}

function splitNul(output: string): string[] {
  return output.split('\0').filter((entry) => entry.length > 0);
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function uniqueSorted(items: Iterable<string>): string[] {
  return [...new Set(items)].sort();
}

/** True when `candidate` cannot be read as a git option and carries no whitespace or control byte. */
export function isSafeRefArgument(candidate: string): boolean {
  return candidate.length > 0 && candidate.length <= 256 && !candidate.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(candidate);
}

/** A git approxidate: words, digits and `- : . ,` only, so it can never read as an option or a pathspec. */
export function isSafeDateArgument(candidate: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 .,:+-]{0,63}$/.test(candidate);
}

function isAncestor(git: Git, sha: string, of: string): boolean {
  return gitOrNo(git, ['merge-base', '--is-ancestor', sha, of]) !== null;
}

/**
 * Whether commit `sha` is an ancestor of commit `of` (#5275): ancestry, never log position or commit
 * date, so a history merged from worktree branches is judged by what it descends from. `null` means
 * git could not answer (missing, hung, a bad object): the caller must not read that as "no".
 */
export function commitIsAncestor(ctx: ProjectContext, sha: string, of: string, execGit?: GitRunner): boolean | null {
  requireProjectContext(ctx, 'commitIsAncestor');
  return createAncestryCheck(ctx, execGit)(sha, of);
}

/**
 * The `commitIsAncestor` question for one check run. The check looks at the root and at each listed folder
 * once, at the first question that needs it, and keeps what it found. It lives no longer than the run:
 * a later command looks again. A call that git did not answer is not kept.
 */
export function createAncestryCheck(ctx: ProjectContext, execGit?: GitRunner): (sha: string, of: string) => boolean | null {
  requireProjectContext(ctx, 'createAncestryCheck');
  const projectDir = ctx.projectRoot;
  // Ancestry is a commit lookup, so it never fetches a missing object, in the project folder or in a sub-repo.
  const runner = localObjectsOnly(execGit ?? execGitSeam);
  let names: string[] | undefined;
  let root: { git: Git | null } | undefined;
  // What each listed folder is: its git, `skip` (no `.git` entry), or `unanswered`.
  const folders = new Map<string, Git | 'skip' | 'unanswered'>();

  const rootRepository = (): Git | null => {
    if (root !== undefined) return root.git;
    let git: Git | null = null;
    try {
      const rootTop = topLevelOf(projectDir, runner, SUB_REPO_GIT_HARDENING);
      if (realDir(rootTop) === realDir(projectDir)) git = makeGit(projectDir, runner, SUB_REPO_GIT_HARDENING);
    } catch (error) {
      if (!(error instanceof ScopeUnreadable && error.exitCode === 128)) throw error;
    }
    root = { git };
    return git;
  };

  const folderRepository = (dir: string): Git | 'skip' | 'unanswered' => {
    const known = folders.get(dir);
    if (known !== undefined) return known;
    // A folder that is missing or cannot be read leaves the whole question unanswered.
    const stat = statEvidence(dir);
    if (stat.kind !== 'found' || !stat.value.isDirectory()) return 'unanswered';
    const own = probeOwnRepository(dir, runner, { leading: SUB_REPO_GIT_HARDENING });
    if (own.kind === 'no-answer') return 'unanswered';
    // #8113: a folder with no `.git` entry is skipped. One with an entry that is not a repository of its
    // own (cannot be read, not accepted, no answer) can hide the answer, so the question is unanswered.
    const found = own.kind === 'no-entry' ? 'skip' : own.kind === 'own' ? makeGit(dir, runner, SUB_REPO_GIT_HARDENING) : 'unanswered';
    folders.set(dir, found);
    return found;
  };

  return (sha, of) => {
    if (!isSafeRefArgument(sha) || !isSafeRefArgument(of)) return null;
    try {
      names ??= readSubRepoNames(ctx);
      if (names.length === 0) return isAncestor(makeGit(projectDir, runner), sha, of);
      // #5867: the commits of a `planning.sub_repos` workspace live in the sub-repos (and the
      // workspace root, when it is a repo itself). A repo that does not hold the commit cannot answer
      // (exit 128 -> unanswered). The first repo that holds both commits is authoritative (a clone's
      // answer is the same).
      const rootGit = rootRepository();
      const dirs = names.map((name) => containedSubRepoDir(ctx, name));
      // The root first (null stands for it), then each listed folder.
      for (const dir of [...(rootGit === null ? [] : [null]), ...dirs]) {
        const git = dir === null ? rootGit : folderRepository(dir);
        if (git === 'unanswered') return null;
        if (git === 'skip' || git === null) continue;
        try {
          return isAncestor(git, sha, of);
        } catch (error) {
          // Only "this repo does not hold the commit" (exit 128) is unanswered; a timeout or a missing
          // git is not an answer and must not let another repo's "no" stand for it.
          if (!(error instanceof ScopeUnreadable && error.exitCode === 128)) throw error;
        }
      }
      return null;
    } catch (error) {
      if (error instanceof ScopeUnreadable) return null;
      throw error;
    }
  };
}

// ─── The resolver ─────────────────────────────────────────────────────────────

function emptyScope(unit: ScopeUnit): EvaluationScope {
  return {
    unit, status: 'resolved', source: 'none', reason: null, commits: [],
    changedFiles: [], files: [], missingOnDisk: [], outsideUnion: [], unreachable: [], unparsedSummaries: [], rangeBase: null,
  };
}

// ─── planning.sub_repos (#5867) ───────────────────────────────────────────────

/**
 * The configured `planning.sub_repos` names (a legacy top-level `sub_repos` is honored in a file
 * without the nested key). A workstream file with either spelling wins over the root file, the order
 * of layers `loadConfig` applies. Empty when none are configured. Read with the scope-aware config
 * reader (no `loadConfig`: it rewrites config.json and spawns git). A blank string is dropped like
 * `detectSubRepos` drops it; any other non-string is `unresolvable`, never silently skipped, because
 * a skipped repo narrows the scope. `tolerant` is for a verb that judges only the folders it uses:
 * no cap, and a non-string names no folder.
 */
export function readSubRepoNames(ctx: ProjectContext, { tolerant = false }: { tolerant?: boolean } = {}): string[] {
  const raw = readScopedConfigValue(ctx, ['planning', 'sub_repos'], undefined, [['sub_repos']]).value;
  if (!Array.isArray(raw)) return [];
  // Each repo costs several bounded git spawns; refuse rather than amplify.
  if (!tolerant && raw.length > MAX_SUB_REPOS) throw new ScopeUnreadable('sub-repo-too-many');
  const names: string[] = [];
  raw.forEach((entry: unknown, index: number) => {
    if (typeof entry !== 'string' && tolerant) return;
    if (typeof entry !== 'string') throw new ScopeUnreadable(`sub-repo-invalid:${index}`);
    const trimmed = entry.trim().replace(/\\/g, '/');
    if (trimmed === '') return;
    // Canonical spelling (`./x`, `a/../b`, `x/`): it prefixes the paths the scope reports.
    const name = path.posix.normalize(trimmed).replace(/\/+$/, '');
    if (name !== '.' && !names.includes(name)) names.push(name);
  });
  return names;
}

/** A sub-repo's directory, which must stay inside the project (realpath containment, symlinks included). */
function containedSubRepoDir(ctx: ProjectContext, name: string): string {
  const projectDir = ctx.projectRoot;
  const contained = tryWithinRoot(name, projectDir, PathAcceptance.RelativeOnly);
  if (contained === null) throw new ScopeUnreadable(`sub-repo-escapes-root:${name}`);
  return contained;
}

// ─── Commit lookups (#7888) ───────────────────────────────────────────────────

/** One repository that commits are looked up in. */
export interface CommitRepository {
  /** The folder of the repository, with symlinks resolved. */
  dir: string;
  git(args: readonly string[]): SpawnResultOutput;
}

function commitRepository(dir: string, leading: readonly string[] = []): CommitRepository {
  const runner = localObjectsOnly(execGitSeam);
  return {
    // As the disk names it (#7888): a message shows it beside the folders that git names.
    dir: tryWithinOnDisk(dir, dir) ?? dir,
    git: (args) => runner([...leading, ...args], { cwd: dir }),
  };
}

/** What a `planning.sub_repos` folder is (`probeOwnRepository`, #8113); git may run there only when `own`. */
const probeSubRepo = (dir: string) =>
  probeOwnRepository(dir, localObjectsOnly(execGitSeam), { leading: SUB_REPO_GIT_HARDENING }).kind;

/** A repository that cannot be asked: the project folder or the folder of the shell (`name` ''), or a listed one. */
export interface SilentRepository {
  name: string;
  folder: string;
  realPath: string;
  /** `not-a-folder`: missing, a file or not readable, so git was not started there. */
  reason: 'not-a-folder' | 'unreadable' | 'other-top-level' | 'no-answer';
}

/** How `text` of a refusal names the silent repositories; `show` formats one folder. Null for none. */
export function silentText(silent: readonly SilentRepository[], show: (dir: string) => string): string | null {
  // For the project folder (`name` '') git answered, and it named another top level.
  const astray = (repo: SilentRepository): boolean => repo.name === '' && repo.reason === 'other-top-level';
  const named = (keep: (repo: SilentRepository) => boolean): string => silent
    .filter(keep)
    .map((repo) => show(repo.realPath))
    .join(' and ');
  const asked = named((repo) => repo.reason !== 'not-a-folder' && !astray(repo));
  const other = named((repo) => repo.reason === 'not-a-folder');
  const elsewhere = named(astray);
  const parts = [
    ...(elsewhere ? [`git reports another top level for ${elsewhere} (see core.worktree)`] : []),
    ...(asked ? [`git did not answer in ${asked}`] : []),
    ...(other ? [`${other} is no folder that can be read (git was not started there)`] : []),
  ];
  return parts.length === 0 ? null : parts.join(' and ');
}

/**
 * Each `planning.sub_repos` folder and what it is, by the rule of `commitIsAncestor` (#8113). A list that cannot be
 * read is a `ScopeUnreadable`.
 */
function listedRepositories(ctx: ProjectContext) {
  const names = readSubRepoNames(ctx).map((name) => ({ name, realPath: containedSubRepoDir(ctx, name) }));
  return names.map(({ name, realPath }) => {
    const stat = statEvidence(realPath);
    const kind = stat.kind === 'found' && stat.value.isDirectory() ? probeSubRepo(realPath) : 'not-a-folder' as const;
    return { name, folder: path.join(ctx.projectRoot, name), realPath, kind };
  });
}

/** The listed folders that cannot be asked: all but a repository of its own and a folder without a `.git` entry. */
const silentOf = (listed: ReturnType<typeof listedRepositories>): SilentRepository[] =>
  listed.flatMap(({ kind, ...repo }) => (kind === 'own' || kind === 'no-entry' ? [] : [{ ...repo, reason: kind }]));

/**
 * The project folder as a silent repository: its `.git` entry cannot be read, git does not answer from it, or git
 * takes the entry and names a top level above it (`other-top-level`). Null without an entry, and without git, which
 * the lookups report themselves. A `.git` file (linked worktree, submodule) names another folder than itself, so
 * there the reason stays `no-answer`.
 */
function silentProject(root: string): SilentRepository | null {
  const entry = readRootGitEntry(root);
  if (entry.kind === 'none') return null;
  const silent = (reason: SilentRepository['reason']): SilentRepository => ({ name: '', folder: root, realPath: root, reason });
  if (entry.kind === 'unreadable') return silent('unreadable');
  // A prefix says that git answered from a folder above: it passed over the entry, or the top level is above. It ends
  // in `/`. The git folder is asked first, since an empty last line is lost when the output is trimmed.
  const query = [...NO_PLANTED_REPOSITORY, 'rev-parse', '--absolute-git-dir', '--show-prefix'];
  const answer = localObjectsOnly(execGitSeam)(query, { cwd: root });
  if (answer.exitCode === 127 || (answer.exitCode === 0 && !answer.stdout.trimEnd().endsWith('/'))) return null;
  if (answer.exitCode !== 0) return silent('no-answer');
  // A folder name can hold a line break: the git folder has as many lines as the path of the entry.
  const dotGit = path.join(realDir(root), '.git');
  const gitDir = answer.stdout.split('\n').slice(0, dotGit.split('\n').length).join('\n');
  return silent(isInside(gitDir, dotGit) && isInside(dotGit, gitDir) ? 'other-top-level' : 'no-answer');
}

/**
 * The repositories that can hold a commit of the project: the project folder, then each `planning.sub_repos` folder
 * that is a repository of its own. A list of sub-repos that cannot be read leaves the project folder alone.
 * `unanswered` lists the repositories that cannot say whether they hold a commit.
 */
export function commitRepositories(ctx: ProjectContext): { repositories: CommitRepository[]; unanswered: SilentRepository[] } {
  requireProjectContext(ctx, 'commitRepositories');
  const project = silentProject(ctx.projectRoot);
  const repositories = project ? [] : [commitRepository(ctx.projectRoot)];
  const unanswered = project ? [project] : [];
  try {
    const listed = listedRepositories(ctx);
    for (const repo of listed) {
      if (repo.kind === 'own') repositories.push(commitRepository(repo.realPath, SUB_REPO_GIT_HARDENING));
    }
    unanswered.push(...silentOf(listed));
  } catch (error) {
    if (!(error instanceof ScopeUnreadable)) throw error;
  }
  return { repositories, unanswered };
}

/** Whether `dir` is `outer` or below it, as the disk names them: one of the two can be an answer of git. */
const isInside = (outer: string, dir: string): boolean => tryWithinOnDisk(dir, outer) !== null;

/** Why `planning.sub_repos` cannot be read, or null when it can. */
export function subReposProblem(ctx: ProjectContext): string | null {
  requireProjectContext(ctx, 'subReposProblem');
  try {
    for (const name of readSubRepoNames(ctx)) containedSubRepoDir(ctx, name);
    return null;
  } catch (error) {
    if (error instanceof ScopeUnreadable) return error.reason;
    throw error;
  }
}

/** The nearest folder from `dir` up to, but not including, `root` that has a `.git` entry (`readRootGitEntry`). */
function repositoryBelow(root: string, dir: string): string | null {
  for (let at = path.resolve(dir); !isInside(at, root); at = path.dirname(at)) {
    if (readRootGitEntry(at).kind !== 'none') return at;
    if (path.dirname(at) === at) break;
  }
  return null;
}

/**
 * One rule for all layouts: where a repository answers for a folder, its top level contains the folder, is a
 * repository of its own, or bare and without one, and has the same common git folder. Null where that holds, and
 * without git, which the lookups report themselves.
 */
function topFault(gitCommonDir: string | null, top: string, folder: string): 'other-top-level' | 'no-answer' | null {
  if (gitCommonDir === null) return null;
  // `core.worktree` can name a linked worktree of the same repository, which only this tells apart.
  if (!isInside(top, folder)) return 'other-top-level';
  const of = resolveProjectContext(top, { explicit: top }).gitCommonDir;
  // No repository is found at the top level: git can still name it (`core.worktree` on the folder above).
  if (of === null) return isTopOf(top, folder) ? 'other-top-level' : 'no-answer';
  if (!isInside(of, gitCommonDir) || !isInside(gitCommonDir, of)) return 'other-top-level';
  const own = probeOwnRepository(top, localObjectsOnly(execGitSeam), { leading: SUB_REPO_GIT_HARDENING });
  if (own.kind === 'own' || (own.kind === 'no-answer' && own.result.exitCode === 127)) return null;
  const bare = localObjectsOnly(execGitSeam)(['rev-parse', '--is-bare-repository'], { cwd: top }).stdout.trim() === 'true';
  if (bare) return null;
  return own.kind === 'no-answer' || own.kind === 'unreadable' ? 'no-answer' : 'other-top-level';
}

/** What `workingCheckout` answers. `dir` is where git runs; `folder` and `realPath` are the listed sub-repo. */
export type WorkingCheckout =
  | { kind: 'project'; dir: string; leading: readonly string[] }
  | { kind: 'sub-repo'; dir: string; leading: readonly string[]; name: string; folder: string; realPath: string }
  | OtherCheckout
  | { kind: 'unanswered'; silent: SilentRepository };

/**
 * A repository of its own in which the shell works and that is neither the project folder's nor a listed one that
 * answered. It has no `dir`: no commit of a batch is read or recorded there. `beside` is the silent repository below or
 * beside which it stands, or null when it is only not listed.
 */
export interface OtherCheckout {
  kind: 'other';
  folder: string;
  realPath: string;
  beside: SilentRepository | null;
  /** Whether `planning.sub_repos` names a folder. */
  listed: boolean;
}

/** How a refusal of a batch command names an `other` checkout; `show` formats one folder. */
export function otherText(checkout: OtherCheckout, show: (dir: string) => string): string {
  const shell = `the shell is in ${show(checkout.realPath)}, a repository that is not in planning.sub_repos`;
  const { beside, listed } = checkout;
  const why = beside === null ? shell : `${shell}, and ${silentText([beside], show)}`;
  // `name` is '' for the project folder.
  if (beside?.name === '') return listed ? `${why} (go to a listed folder)` : why;
  return `${why} (go to ${listed ? 'a listed folder or ' : ''}the project folder)`;
}

/** `folder` with its links resolved, or as it is where that cannot be done. */
const realOf = (folder: string): string => tryWithinRoot(folder, folder, PathAcceptance.AbsoluteInsideRoot) ?? folder;

/**
 * Why git's answer for the top level of the checkout of the shell (`topFault`) cannot be used, as the silent repository
 * to name; null where it can. `core.worktree` can move the top to another folder.
 */
function faultOfShell(ctx: ProjectContext): SilentRepository | null {
  const startDir = realOf(ctx.startDir ?? ctx.worktreeRoot);
  const fault = topFault(ctx.gitCommonDir, ctx.worktreeRoot, startDir);
  if (fault === null) return null;
  const folder = (startDir && repositoryBelow(ctx.projectRoot, startDir)) || ctx.projectRoot;
  return { name: '', folder, realPath: realOf(folder), reason: fault };
}

/**
 * The checkout in which the user works, where HEAD and names are read, and where the git verbs and a merge of a batch
 * run. It is the checkout of the shell when its repository is that of a configured sub-repo, linked worktrees included.
 * The project folder is an answer only when it is proven, in one of two ways: git answers for the shell from its nearest
 * `.git` entry, and that repository (the common git folder) is the one of the project folder; or there is no `.git`
 * entry from the folder of the shell up to the project folder. A shell in any other repository of its own
 * (`probeOwnRepository`) is `other`. A shell for which git does not answer is `unanswered`, as is a shell in a listed
 * folder that does not answer. A `planning.sub_repos` list that cannot be read is a `ScopeUnreadable`. A shell whose
 * git reports a top level that is not one of its repository (`core.worktree`) proves nothing for the project folder.
 */
export function workingCheckout(ctx: ProjectContext): WorkingCheckout {
  requireProjectContext(ctx, 'workingCheckout');
  const { projectRoot, worktreeRoot, repoRoot } = ctx;
  // The real path: a link into another repository shows no `.git` entry on its own way up.
  const startDir = realOf(ctx.startDir ?? worktreeRoot);
  const listed = listedRepositories(ctx);
  const silent = silentOf(listed);
  const isOfShell = (dir: string): boolean => {
    if (!worktreeRoot || !repoRoot) return false;
    const of = resolveProjectContext(dir, { explicit: dir }).repoRoot;
    return isInside(of, repoRoot) && isInside(repoRoot, of);
  };
  const own = listed.find((repo) => repo.kind === 'own' && isOfShell(repo.realPath));
  const stands = startDir ? silent.find((repo) => isInside(repo.realPath, startDir)) : undefined;
  // Asked once, before a branch below can answer with a folder: the comparisons below take git's top as read.
  const astray = faultOfShell(ctx);
  if (astray !== null) return { kind: 'unanswered', silent: stands ?? astray };
  // A `.git` entry below `root` that git passed over: it did not answer for the folder of the shell.
  const passedOver = (root: string): string | null => {
    const entry = startDir ? repositoryBelow(root, startDir) : null;
    return entry === null || (isInside(entry, worktreeRoot) && isInside(worktreeRoot, entry)) ? null : entry;
  };
  const unanswered = (folder: string): WorkingCheckout =>
    ({ kind: 'unanswered', silent: { name: '', folder, realPath: realOf(folder), reason: 'no-answer' } });
  // Git answers for the shell from its nearest `.git` entry, and that checkout is a repository of its own.
  const other = (beside: SilentRepository | null): WorkingCheckout | null => {
    const entry = startDir ? repositoryBelow(projectRoot, startDir) : null;
    if (ctx.gitCommonDir === null || entry === null || passedOver(projectRoot) !== null) return null;
    return probeSubRepo(worktreeRoot) === 'own'
      ? { kind: 'other', folder: worktreeRoot, realPath: realOf(worktreeRoot), beside, listed: listed.length > 0 }
      : null;
  };
  // A sub-repo of the shell that is inside the silent folder answers for the shell.
  if (stands && !(own && isInside(stands.realPath, own.realPath))) {
    return other(stands) ?? { kind: 'unanswered', silent: stands };
  }
  if (own) {
    const broken = passedOver(own.realPath);
    if (broken !== null) return unanswered(broken);
    const { name, folder, realPath } = own;
    return { kind: 'sub-repo', dir: worktreeRoot, leading: SUB_REPO_GIT_HARDENING, name, folder, realPath };
  }
  const project = silentProject(projectRoot);
  const below = startDir ? repositoryBelow(projectRoot, startDir) : null;
  const isProjectRepository = (): boolean => {
    const { gitCommonDir } = ctx;
    if (gitCommonDir === null || passedOver(projectRoot) !== null) return false;
    const of = resolveProjectContext(projectRoot, { explicit: projectRoot }).gitCommonDir;
    return of !== null && isInside(of, gitCommonDir) && isInside(gitCommonDir, of);
  };
  const ofShell = !project && isProjectRepository();
  if (ofShell || (!project && below === null && startDir && isInside(projectRoot, startDir))) {
    return { kind: 'project', dir: ofShell ? worktreeRoot : projectRoot, leading: [] };
  }
  const first = silent[0] ?? project;
  return other(first) ?? (first ? { kind: 'unanswered', silent: first } : unanswered(below ?? worktreeRoot));
}

/** Whether the repository of the shell is that of a configured sub-repo. A list that cannot be read names none. */
export function isSubRepoShell(ctx: ProjectContext): boolean {
  requireProjectContext(ctx, 'isSubRepoShell');
  try {
    return workingCheckout(ctx).kind === 'sub-repo';
  } catch (error) {
    if (error instanceof ScopeUnreadable) return false;
    throw error;
  }
}

/** `workingCheckout`, or null for a `planning.sub_repos` list that cannot be read: `subReposProblem` names it. */
function readableCheckout(ctx: ProjectContext): WorkingCheckout | null {
  try {
    return workingCheckout(ctx);
  } catch (error) {
    if (error instanceof ScopeUnreadable) return null;
    throw error;
  }
}

/**
 * #7888: the linked worktree of a listed sub-repo in which the shell works (`dir`), and the folder of that sub-repo
 * (`subRepo`, a real path; `folder`, as `planning.sub_repos` names it). Null elsewhere, also for a folder that is no
 * repository of its own (#8113).
 */
export function subRepoWorktree(ctx: ProjectContext): { dir: string; subRepo: string; folder: string } | null {
  requireProjectContext(ctx, 'subRepoWorktree');
  const checkout = readableCheckout(ctx);
  if (checkout?.kind !== 'sub-repo' || realDir(checkout.dir) === realDir(checkout.realPath)) return null;
  return { dir: checkout.dir, subRepo: realDir(checkout.realPath), folder: checkout.folder };
}

/** The repository that does not answer and in which the user works, or null. */
export function silentCheckout(ctx: ProjectContext): SilentRepository | null {
  requireProjectContext(ctx, 'silentCheckout');
  const checkout = readableCheckout(ctx);
  return checkout?.kind === 'unanswered' ? checkout.silent : null;
}

/** The place of `dir` below itself and below each folder above it: `''` first, then ever longer paths. */
function placesBelow(dir: string): string[] {
  const places: string[] = [];
  for (let at = dir; ; at = path.dirname(at)) {
    places.push(path.relative(at, dir));
    if (path.dirname(at) === at) return places;
  }
}

/**
 * The `planning.sub_repos` folders that do not answer, as a commit in the checkout of the shell meets them. Each is
 * probed where it is.
 *
 * In a checkout that holds the project folder, each listed folder counts at its own place, also when it is not there.
 * In a checkout that does not (a linked worktree without the project folder, or a repository of its own), these places
 * count for each name: the listed folder's own place when it lies inside that checkout, judged as above; and
 * `<top>/<below>/<name>`, where `below` is the place of the project folder below itself or below any folder above it. No
 * one top of the project is chosen, and no `.git` entry is asked for on the way up, since a planted one would decide
 * the place. Such a folder is silent when it has a `.git` entry and does not answer; a folder without one, or none,
 * holds only files of the checkout itself.
 *
 * A list that cannot be read is `subReposProblem`'s to report.
 */
export function silentListedRepositories(ctx: ProjectContext): SilentRepository[] {
  requireProjectContext(ctx, 'silentListedRepositories');
  try {
    const listed = listedRepositories(ctx);
    const { worktreeRoot, projectRoot } = ctx;
    if (listed.length === 0 || isInside(worktreeRoot, projectRoot)) return silentOf(listed);
    const own = listed.filter((repo) => isInside(worktreeRoot, repo.realPath));
    // As the disk names them, since `realDir` below does; a folder that cannot be resolved stays as it is.
    const probed = new Set<string>(own.map((repo) => tryWithinOnDisk(repo.realPath, repo.realPath) ?? repo.realPath));
    const there = placesBelow(realDir(projectRoot)).flatMap((below) => listed.flatMap(({ name, folder }) => {
      // The place of the name in the project folder: a name can go out of that folder and back in, and joined to
      // another checkout as written it would leave that one.
      const inside = tryWithinRootLexical(folder, projectRoot);
      if (inside === null) return [];
      const dir = path.join(worktreeRoot, below, path.relative(projectRoot, inside));
      const stat = statEvidence(dir);
      if (stat.kind !== 'found' || !stat.value.isDirectory()) return [];
      // git names the files by the place of the folder, which is another path where `dir` is a link.
      const realPath = realDir(dir);
      if (probed.has(realPath)) return [];
      probed.add(realPath);
      return [{ name, folder: dir, realPath, kind: probeSubRepo(dir) }];
    }));
    return silentOf([...own, ...there]);
  } catch (error) {
    if (error instanceof ScopeUnreadable) return [];
    throw error;
  }
}

/** The `other` repository in which the user works, or null. */
export function otherCheckout(ctx: ProjectContext): OtherCheckout | null {
  requireProjectContext(ctx, 'otherCheckout');
  const checkout = readableCheckout(ctx);
  return checkout?.kind === 'other' ? checkout : null;
}

/** The repository of the checkout in which a batch reads commits; null for an `other` or `unanswered` one. */
export function checkoutRepository(ctx: ProjectContext): CommitRepository | null {
  requireProjectContext(ctx, 'checkoutRepository');
  const checkout = workingCheckout(ctx);
  return checkout.kind === 'unanswered' || checkout.kind === 'other' ? null : commitRepository(checkout.dir, checkout.leading);
}

/**
 * Whether a `.git` entry (`readRootGitEntry`) is at `dir` or above it, so that git has a repository to read or to
 * refuse there.
 */
function hasGitEntryAtOrAbove(dir: string): boolean {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (readRootGitEntry(at).kind !== 'none') return true;
    if (path.dirname(at) === at) return false;
  }
}

/** The present commit; `no-commit` for no repository or one before its first commit; `no-answer` for anything else. */
export type HeadCommit = { id: string } | 'no-commit' | 'no-answer';

/** The present commit of the checkout in which the user works. */
export function headCommit(ctx: ProjectContext): HeadCommit {
  requireProjectContext(ctx, 'headCommit');
  try {
    const checkout = workingCheckout(ctx);
    if (checkout.kind === 'unanswered' || checkout.kind === 'other') return 'no-answer';
    const { dir, leading } = checkout;
    const git = makeGit(dir, localObjectsOnly(execGitSeam), leading);
    try {
      return { id: git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).trim() };
    } catch (error) {
      if (!(error instanceof ScopeUnreadable)) throw error;
      if (error.exitCode === 1 && headIsUnborn(git, dir)) return 'no-commit';
      return error.exitCode === 128 && !hasGitEntryAtOrAbove(dir) ? 'no-commit' : 'no-answer';
    }
  } catch (error) {
    if (error instanceof ScopeUnreadable) return 'no-answer';
    throw error;
  }
}

/** Whether the history of the checkout ends at a shallow boundary. */
export function isShallowCheckout(ctx: ProjectContext): boolean {
  return checkoutRepository(ctx)?.git(['rev-parse', '--is-shallow-repository']).stdout.trim() === 'true';
}

interface RepoSource {
  /** '' for the workspace root; otherwise the sub-repo name, which prefixes its paths. */
  prefix: string;
  git: Git;
  repoRoot: string;
}

/** The real path of a directory git or the config named; one that cannot be resolved is unreadable. */
function realDir(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    throw new ScopeUnreadable('sub-repo-realpath-failed');
  }
}

/** Git's "no" for a question it answers with exit 0 or fails with 1 or 128. A timeout or a call that did not finish rethrows. */
function gitRefuses(error: unknown): boolean {
  return error instanceof ScopeUnreadable && (error.exitCode === 1 || error.exitCode === 128);
}

/** Whether `.git` at a root without a work tree is a bare repository (the `.bare` plus worktrees layout). */
function isBareRepository(git: Git): boolean {
  try {
    return git(['rev-parse', '--is-bare-repository']) === 'true';
  } catch (error) {
    if (gitRefuses(error)) return false;
    throw error;
  }
}

/**
 * Whether HEAD names a branch that does not exist yet. `rev-parse --verify HEAD^{commit}` also exits 1 for a detached
 * HEAD or a branch whose ref file is garbage or whose object is missing: those repositories have history (#7317).
 */
function headIsUnborn(git: Git, dir: string): boolean {
  let branch: string;
  try {
    branch = git(['symbolic-ref', '--quiet', 'HEAD']);
  } catch (error) {
    if (gitRefuses(error)) return false; // detached (1), or a ref git cannot read (128)
    throw error;
  }
  if (!isSafeRefArgument(branch) || gitOrNo(git, ['rev-parse', '--verify', '--quiet', branch]) !== null) return false;
  // A directory there is no ref either: `feature` while `feature/x` exists, or an empty leftover.
  const entry = lstatEvidence(path.resolve(dir, git(['rev-parse', '--git-path', branch])));
  return entry.kind === 'none' || (entry.kind === 'found' && entry.value.isDirectory());
}

/** False when the repo lacks `ref` and so holds nothing to scope; a HEAD that is broken rather than unborn throws. */
function holdsRef(git: Git, dir: string, ref: string): boolean {
  if (gitOrNo(git, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== null) return true;
  if (ref === 'HEAD' && !headIsUnborn(git, dir)) throw new ScopeUnreadable('broken-head');
  return false;
}

/**
 * The first folder from `start` up to `stop` with its own `.git` entry (`readOwnGitEntry`), or null. An entry
 * that git passes over does not count, and one that cannot be read throws. Both paths are real paths.
 */
function nearestGitEntryDir(name: string, start: string, stop: string): string | null {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const entry = readOwnGitEntry(dir);
    if (entry.kind === 'unreadable') throw new ScopeUnreadable(`sub-repo-unreadable:${name}:${entry.reason}`);
    if (entry.kind === 'found') return dir;
    if (dir === stop || path.dirname(dir) === dir) return null;
  }
}

/**
 * Every repo a `planning.sub_repos` workspace's history lives in: the workspace root when it is
 * itself a repo (its own toplevel), then each configured sub-repo. A configured sub-repo that
 * cannot be read, or is not a repository of its own (`probeOwnRepository`, #8113),
 * makes the whole scope `unresolvable` and names the repo.
 */
function openSources(ctx: ProjectContext, names: readonly string[], given: GitRunner, ref: string, rootDir: string): RepoSource[] {
  // Every call of the sub_repos path: the root and each sub-repo, through `source.git` too.
  const runner = localObjectsOnly(given);
  const projectDir = ctx.projectRoot;
  const sources: RepoSource[] = [];
  const seen = new Set<string>();
  const rootEntry = readRootGitEntry(projectDir);
  // git passes over an entry that cannot be read and can answer from a parent, so it is not asked.
  if (rootEntry.kind === 'unreadable') throw new ScopeUnreadable(`workspace-root-unreadable:${rootEntry.reason}`);
  // #7888: the history of the root is read in `rootDir` (`historyFolder`).
  const rootGit = makeGit(rootDir, runner, SUB_REPO_GIT_HARDENING);
  if (rootDir !== projectDir) otherCheckoutGits.add(rootGit);
  let rootTop: string | null = null;
  try {
    rootTop = topLevelOf(rootDir, runner, SUB_REPO_GIT_HARDENING);
  } catch (error) {
    // Exit 128 with no `.git` entry: the root is not a repo and contributes nothing, as does a bare one, which has
    // no work tree. Otherwise git refuses the repository (dubious ownership) or its `.git` is broken (#7317).
    if (!(error instanceof ScopeUnreadable && error.exitCode === 128)) throw error;
    if (rootEntry.kind === 'found' && !isBareRepository(rootGit)) {
      throw new ScopeUnreadable(`workspace-root-unreadable:${error.reason}`, error.exitCode);
    }
  }
  if (rootTop !== null && realDir(rootTop) === realDir(rootDir)) {
    seen.add(realDir(projectDir));
    try {
      if (holdsRef(rootGit, rootDir, ref)) sources.push({ prefix: '', git: rootGit, repoRoot: rootTop });
    } catch (error) {
      if (error instanceof ScopeUnreadable && error.reason === 'broken-head') throw new ScopeUnreadable(`workspace-root-unreadable:${error.reason}`);
      throw error;
    }
  }
  const rootCovers = seen.has(realDir(projectDir));
  // #7888: the sub-repo of a linked worktree in which the shell works is read there.
  const worktree = subRepoWorktree(ctx);
  for (const name of names) {
    const dir = containedSubRepoDir(ctx, name);
    const stat = statEvidence(dir);
    if (stat.kind === 'unreadable') throw new ScopeUnreadable(`sub-repo-unreadable:${name}:${stat.reason}`);
    if (stat.kind === 'none' || !stat.value.isDirectory()) throw new ScopeUnreadable(`sub-repo-unreadable:${name}:not-a-directory`);
    const at = worktree !== null && worktree.subRepo === realDir(dir) ? worktree.dir : dir;
    const git = makeGit(at, runner, SUB_REPO_GIT_HARDENING);
    if (at !== dir) otherCheckoutGits.add(git);
    subRepoMergeGits.set(git, () => {
      const env = driverOverrideEnv(ownDriverNames(git));
      return makeGit(at, (args, opts) => runner(args, { ...opts, env }), SUB_REPO_GIT_HARDENING);
    });
    const own = probeOwnRepository(dir, runner, { leading: SUB_REPO_GIT_HARDENING });
    // Never covered by the root: git would pass over the entry and answer from a parent.
    if (own.kind === 'unreadable') throw new ScopeUnreadable(`sub-repo-unreadable:${name}:${own.reason}`);
    if (own.kind === 'no-entry') {
      // A plain folder of the workspace root's own repo is already covered by the root source. Decided
      // from the filesystem: git is not started in a folder that is not a repository of its own (#8113).
      if (rootCovers && nearestGitEntryDir(name, realDir(dir), realDir(projectDir)) === realDir(projectDir)) continue;
      throw new ScopeUnreadable(`sub-repo-unreadable:${name}:not-a-repo-root`);
    }
    // A folder with its own `.git` entry is never covered by the root: git passed over the entry.
    if (own.kind === 'other-top-level') throw new ScopeUnreadable(`sub-repo-unreadable:${name}:not-a-repo-root`);
    let top: string;
    try {
      top = own.kind === 'no-answer' ? stdoutOrThrow(own.result, ['rev-parse']) : own.topLevel;
      if (at !== dir) top = topLevelOf(at, runner, SUB_REPO_GIT_HARDENING);
    } catch (error) {
      if (error instanceof ScopeUnreadable) throw new ScopeUnreadable(`sub-repo-unreadable:${name}:${error.reason}`, error.exitCode);
      throw error;
    }
    if (seen.has(realDir(dir))) continue;
    seen.add(realDir(dir));
    // An empty repo, or a ref only another repo has, holds nothing to scope.
    try {
      if (!holdsRef(git, at, ref)) continue;
    } catch (error) {
      if (error instanceof ScopeUnreadable) throw new ScopeUnreadable(`sub-repo-unreadable:${name}:${error.reason}`, error.exitCode);
      throw error;
    }
    sources.push({ prefix: name, git, repoRoot: top });
  }
  // No repo could answer for the ref: the same "could not look" the single-repo path gives.
  if (sources.length === 0) throw new ScopeUnreadable('git-failed:rev-parse', 1);
  return sources;
}

const withPrefix = (prefix: string, file: string): string => (prefix === '' ? file : `${prefix}/${file}`);

/** Committer time (unix seconds) per sha, for ordering commits that come from different repos. */
function commitTimes(git: Git, shas: readonly string[]): Map<string, number> {
  const times = new Map<string, number>();
  for (const group of chunk(shas, SHA_CHUNK)) {
    for (const line of git(['log', NO_SHOW_SIGNATURE, '--no-walk=unsorted', '--format=%H%x1f%ct', ...group, '--']).split('\n')) {
      const [sha, time] = line.split('\x1f');
      if (sha && time !== undefined && /^[0-9]+$/.test(time)) times.set(sha, Number(time));
    }
  }
  return times;
}

interface SinceSplit {
  /** The repos that hold the `since` commit; it filters those by ancestry. */
  holders: Set<RepoSource>;
  /** The `since` commit's committer time: every OTHER repo drops commits made at or before it. */
  time: number | null;
}

function splitSince(options: ScopeOptions, sources: readonly RepoSource[]): SinceSplit {
  const split: SinceSplit = { holders: new Set(), time: null };
  const since = options.since;
  if (since === undefined) return split;
  for (const source of sources) {
    const sha = gitOrNo(source.git, ['rev-parse', '--verify', '--quiet', `${since}^{commit}`]);
    if (sha === null) continue;
    split.holders.add(source);
    split.time ??= commitTimes(source.git, [sha]).get(sha) ?? null;
  }
  if (split.holders.size === 0) throw new ScopeUnreadable('since-not-found');
  if (split.time === null) throw new ScopeUnreadable('since-time-unreadable');
  return split;
}

/** `options` for one source: a repo that does not hold the `since` commit is filtered by its time instead. */
function optionsForSource(options: ScopeOptions, source: RepoSource, split: SinceSplit): ScopeOptions {
  if (options.since === undefined || split.holders.has(source)) return options;
  const { since: _since, ...rest } = options;
  void _since;
  return rest;
}

function withSourcePrefix(commit: ScopeCommit, prefix: string): ScopeCommit {
  return commit.files === undefined ? commit : { ...commit, files: commit.files.map((f) => withPrefix(prefix, f)) };
}

function resolveAcrossSources(ctx: ProjectContext, unit: ScopeUnit, options: ScopeOptions, sources: readonly RepoSource[], ref: string): EvaluationScope {
  if (unit.kind === 'phase') return resolvePhaseAcrossSources(ctx, unit, options, sources, ref);
  const scope = emptyScope(unit);
  const max = clampMaxCommits(options.maxCommits);
  type Found = { source: RepoSource; opts: ScopeOptions; lookup: SubjectLookup; times: Map<string, number> };
  const split = splitSince(options, sources);
  const found: Found[] = sources.map((source) => {
    const opts = optionsForSource(options, source, split);
    const lookup = lookupSubjectCommits(ctx, unit, emptyScope(unit), source.git, ref, opts);
    const times = commitTimes(source.git, lookup.commits.map((c) => c.sha));
    if (split.time !== null && !split.holders.has(source)) {
      const boundary = split.time;
      lookup.commits = lookup.commits.filter((c) => (times.get(c.sha) ?? 0) > boundary);
    }
    return { source, opts, lookup, times };
  });
  scope.source = unit.kind === 'plan' ? 'plan-subjects' : 'quick-subjects';
  // Newest first across repos: a k-way merge that keeps each repo's own log order (a stable pick:
  // ties go to the earlier source); one entry per sha.
  const seenShas = new Set<string>();
  const queues = found.map((entry) => entry.lookup.commits.filter((commit) => {
    if (seenShas.has(commit.sha)) return false;
    seenShas.add(commit.sha);
    return true;
  }));
  const kept: Array<{ index: number; commit: ScopeCommit }> = [];
  const heads = queues.map(() => 0);
  while (kept.length < max) {
    let best = -1;
    let bestTime = -1;
    queues.forEach((queue, index) => {
      const head = queue[heads[index] ?? 0];
      if (head === undefined) return;
      const time = found[index]?.times.get(head.sha) ?? 0;
      if (best === -1 || time > bestTime) { best = index; bestTime = time; }
    });
    if (best === -1) break;
    const commit = queues[best]?.[heads[best] ?? 0];
    if (commit === undefined) break;
    kept.push({ index: best, commit });
    heads[best] = (heads[best] ?? 0) + 1;
  }

  const finished = found.map((entry, index) => {
    const part = emptyScope(unit);
    // The newest time is taken across the repos below; the per-repo part must not look the times up again.
    const partOptions = entry.opts.allBranches === true ? { ...entry.opts, allBranches: false } : entry.opts;
    finishSubjectScope(part, entry.source.git, kept.filter((k) => k.index === index).map((k) => k.commit), entry.lookup.parentsOf, partOptions, entry.source.repoRoot);
    return part;
  });
  const byRepo = new Map<string, ScopeCommit>();
  finished.forEach((part, index) => {
    const prefix = found[index]?.source.prefix ?? '';
    for (const commit of part.commits) byRepo.set(commit.sha, withSourcePrefix(commit, prefix));
  });
  scope.commits = kept.map((k) => byRepo.get(k.commit.sha) ?? k.commit);
  if (options.allBranches === true) {
    const keptTimes = kept.flatMap((k) => {
      const time = found[k.index]?.times.get(k.commit.sha);
      return time === undefined ? [] : [time];
    });
    if (kept.length > 0 && keptTimes.length === 0) throw new ScopeUnreadable('commit-time-unreadable');
    scope.latestCommitTime = kept.length === 0 ? null : Math.max(...keptTimes);
  }
  const gather = (pick: (part: EvaluationScope) => string[]): string[] =>
    uniqueSorted(finished.flatMap((part, index) => pick(part).map((f) => withPrefix(found[index]?.source.prefix ?? '', f))));
  scope.changedFiles = gather((part) => part.changedFiles);
  scope.files = gather((part) => part.files);
  scope.missingOnDisk = gather((part) => part.missingOnDisk);
  if (scope.commits.length === 0) scope.reason = 'no-matching-commits';
  else if (options.commitsOnly !== true && scope.changedFiles.length === 0) {
    scope.reason = finished.every((part) => part.commits.length === 0 || part.reason === 'merge-only') ? 'merge-only' : 'empty-after-exclusions';
  }
  return scope;
}

function resolvePhaseAcrossSources(
  ctx: ProjectContext, unit: { kind: 'phase'; phase: string; phaseDir?: string }, options: ScopeOptions,
  sources: readonly RepoSource[], ref: string,
): EvaluationScope {
  const gathered = gatherPhase(ctx, unit);
  const primary = sources[0];
  if (primary === undefined) throw new ScopeUnreadable('no-sources');
  // A task commit id belongs to the repo that holds it: an id only another repo has is not
  // "unreachable" here. An id no repo holds goes to the primary source, which names it unreachable.
  const ids = [...new Set(gathered.refs)];
  // One lookup per id per repo: bound the aggregate, not just the repo count.
  if (ids.length * sources.length > MAX_ID_LOOKUPS) throw new ScopeUnreadable('sub-repo-too-many-lookups');
  const holders = ids.map((id) => sources.filter((source) => {
    try {
      return gitOrNo(source.git, ['rev-parse', '--verify', '--quiet', `${id}^{commit}`]) !== null;
    } catch (error) {
      // exit 128 = an ambiguous short id: that repo owns it, and names it unreachable below.
      if (error instanceof ScopeUnreadable && error.exitCode === 128) return true;
      throw error;
    }
  }));
  const assigned = new Map<RepoSource, string[]>();
  ids.forEach((id, i) => {
    const owners = holders[i] ?? [];
    for (const owner of owners.length > 0 ? owners : [primary]) assigned.set(owner, [...(assigned.get(owner) ?? []), id]);
  });
  const active = sources.filter((source) => assigned.has(source));
  // The workspace root (when it is a repo) always takes part: it may hold the phase-start anchor a
  // sub-repo cannot, so a phase whose task commits add nothing still degrades to its range.
  const run = sources.filter((source) => assigned.has(source) || source.prefix === '');
  if (run.length === 0) run.push(primary);
  const split = splitSince(options, sources);

  const parts = run.map((source) => {
    const part = emptyScope(unit);
    const subset = { ...gathered, refs: assigned.get(source) ?? (active.length === 0 ? gathered.refs : []) };
    const notAfter = split.time !== null && !split.holders.has(source) ? split.time : undefined;
    resolvePhase(ctx, unit, part, source.git, ref, optionsForSource(options, source, split), source.repoRoot, subset, source.prefix === '', true, notAfter);
    return { source, part };
  });

  const merged = emptyScope(unit);
  merged.unreachable = uniqueSorted(parts.flatMap(({ part }) => part.unreachable));
  merged.rangeBase = parts.map(({ part }) => part.rangeBase).find((base) => base !== null) ?? null;
  const taken = parts.filter(({ part }) => part.source === 'task-commits');
  const degraded = parts.find(({ part }) => part.status === 'degraded');
  const pick = taken.length > 0 ? taken : degraded ? [degraded] : [];
  if (pick.length === 0) {
    // Every repo was read and none has task commits for the phase, and a sub-repo has no phase-start
    // anchor to widen to: a loud, empty `degraded` scope, never a pass-shaped empty one and never
    // `unresolvable` (nothing was unreadable).
    merged.status = 'degraded';
    merged.source = 'phase-range';
    merged.reason = `${parts[0]?.part.reason ?? 'no-task-commits'}:no-phase-start-anchor`;
    merged.unparsedSummaries = [...gathered.unparsed].sort();
    return merged;
  }
  merged.status = taken.length > 0 ? 'resolved' : 'degraded';
  merged.source = taken.length > 0 ? 'task-commits' : 'phase-range';
  merged.reason = taken.length > 0 ? null : (parts.find(({ source, part }) => source.prefix !== '' && part.reason !== null)?.part.reason ?? degraded?.part.reason ?? null);
  const seenShas = new Set<string>();
  for (const { source, part } of pick) {
    for (const commit of part.commits) {
      if (seenShas.has(commit.sha)) continue;
      seenShas.add(commit.sha);
      merged.commits.push(withSourcePrefix(commit, source.prefix));
    }
  }
  const gather = (pickFiles: (part: EvaluationScope) => string[]): string[] =>
    uniqueSorted(pick.flatMap(({ source, part }) => pickFiles(part).map((f) => withPrefix(source.prefix, f))));
  merged.changedFiles = gather((part) => part.changedFiles);
  merged.files = gather((part) => part.files);
  merged.missingOnDisk = gather((part) => part.missingOnDisk);
  merged.outsideUnion = gather((part) => part.outsideUnion);
  // The unparsed SUMMARYs belong to the workspace's phase directory, not to a repo: no prefix.
  merged.unparsedSummaries = uniqueSorted(pick.flatMap(({ part }) => part.unparsedSummaries));
  return merged;
}

/** #7888: the `Git` of another checkout than that of the project folder; the start of its range is on its own branch. */
const otherCheckoutGits = new WeakSet<Git>();

/**
 * #7888: the folder in which git answers for the history of the project: the project folder, or the same folder of the
 * checkout in which the shell works, when that is another checkout of the repository. A shell in a sub-repo, or in a
 * repository that is not of the project, reads the project folder. A checkout that does not answer is a reason.
 */
function historyFolder(ctx: ProjectContext): { dir: string; top?: string } | { reason: string } {
  const checkout = workingCheckout(ctx);
  if (checkout.kind === 'unanswered') return { reason: `checkout-unanswered:${checkout.silent.reason}` };
  const own = { dir: ctx.projectRoot };
  if (checkout.kind !== 'project' || checkout.dir === ctx.projectRoot) return own;
  const top = realDir(resolveProjectContext(ctx.projectRoot, { explicit: ctx.projectRoot }).worktreeRoot);
  const shellTop = realDir(checkout.dir);
  if (top === shellTop) return own;
  // The same folder of the other checkout. For a project below the top of its repository this is a guard only: the
  // project of the main checkout is not found from such a worktree.
  const dir = path.join(shellTop, path.relative(top, realDir(ctx.projectRoot)));
  const stat = statEvidence(dir);
  // `core.worktree` can name another top for the project, and a folder can be a link: git must answer in `dir` for the
  // checkout of the shell.
  const proven = stat.kind === 'found' && stat.value.isDirectory()
    && topFault(ctx.gitCommonDir, shellTop, dir) === null && isTopOf(shellTop, dir);
  // `top` is set for another checkout only.
  return proven ? { dir, top: checkout.dir } : { reason: 'project-folder-not-in-checkout' };
}

/** Whether git reports `top` as the top level of `folder`. */
function isTopOf(top: string, folder: string): boolean {
  try {
    const of = topLevelOf(folder, localObjectsOnly(execGitSeam));
    return isInside(of, top) && isInside(top, of);
  } catch (error) {
    if (error instanceof ScopeUnreadable) return false;
    throw error;
  }
}

/**
 * #7888: where a file that a SUMMARY lists is read (`candidate`), and the folder that it must be in (`root`). The place
 * follows from the words of the path; the containment check of the caller resolves the links. A relative path starts at
 * the project folder. In a linked worktree, "the folder that the worktree stands for" is the project folder, or the
 * folder of its sub-repo: its real path, and the first listed name of it. Another link to it is not that folder, by the
 * words of the path.
 *   1. In the worktree of the shell: there.
 *   2. Else in the planning folder of the project: in the project folder.
 *   3. Else in the folder that the worktree stands for: the same place of the worktree.
 *   4. Else, and with no such worktree: in the project folder.
 */
export function historyFilePlaces(ctx: ProjectContext): { of: (file: string) => { candidate: string; root: string } } | { reason: string } {
  requireProjectContext(ctx, 'historyFilePlaces');
  let at: ReturnType<typeof historyFolder>;
  try {
    at = historyFolder(ctx);
  } catch (error) {
    if (error instanceof ScopeUnreadable) return { reason: error.reason };
    throw error;
  }
  if ('reason' in at) return at;
  const project = ctx.projectRoot;
  const realProject = realDir(project);
  // A folder is named as the context has it, or by its real path.
  const spellings = (folder: string): string[] => [folder, realDir(folder)];
  const planning = [path.join(project, '.planning'), path.join(realProject, '.planning')];
  /**
   * The path of `file` below the first spelling that holds it, by its words, or null. The letter case must match: on a
   * disk that ignores case, `API/a.js` for the folder `api` is read in the main folder. An absolute name (`typed`) can
   * also spell the folder itself otherwise (#7888): the folder on its way that is that entry of the disk counts, as in
   * `typedRoot` of git-base-branch.cts. Below it the words count all the same.
   */
  const below = (file: string, folders: string[], typed: boolean, entryOnly = false): string | null => {
    for (const folder of folders) {
      const inside = tryWithinRootLexical(file, folder);
      if (inside !== null) return path.relative(folder, inside);
    }
    if (!typed) return null;
    const above: string[] = [];
    for (let at = path.dirname(file); at !== path.dirname(at); at = path.dirname(at)) above.unshift(at);
    // The highest one, so that a link further down that leads back to the folder is not taken for it.
    // A name that is not there keeps its words in `isSameOnDisk`, and the words matched no folder above.
    // The `planning` list only takes the entry itself: a `.planning` that links to a folder inside the project
    // must not make that folder's files read as planning files (#7888, XX2).
    const same = entryOnly ? isSameEntry : isSameOnDisk;
    const found = above.find((at) => folders.some((folder) => same(at, folder)));
    return found === undefined ? null : path.relative(found, file);
  };
  // The worktree of the shell (`top`), what it stands for, and the folder of `top` that takes that place.
  let tree: { top: string; stands: string[]; place: string } | null = null;
  const worktree = at.top === undefined ? subRepoWorktree(ctx) : null;
  if (at.top !== undefined) tree = { top: at.top, stands: [project, realProject], place: at.dir };
  else if (worktree !== null) {
    const given = path.join(project, path.relative(realProject, worktree.subRepo));
    tree = { top: worktree.dir, stands: [given, worktree.subRepo, worktree.folder], place: worktree.dir };
  }
  return {
    of: (file) => {
      const full = path.resolve(project, file);
      const typed = path.isAbsolute(file);
      if (tree !== null) {
        if (below(full, spellings(tree.top), typed) !== null) return { candidate: full, root: tree.top };
        if (below(full, planning, typed, true) === null) {
          const rest = below(full, tree.stands, typed);
          if (rest !== null) return { candidate: path.join(tree.place, rest), root: tree.top };
        }
      }
      return { candidate: full, root: project };
    },
  };
}

export function resolveEvaluationScope(ctx: ProjectContext, unit: ScopeUnit, options: ScopeOptions = {}): EvaluationScope {
  requireProjectContext(ctx, 'resolveEvaluationScope');
  const scope = emptyScope(unit);
  const runner = options.execGit ?? execGitSeam;
  const git = makeGit(ctx.projectRoot, runner);
  const ref = options.ref ?? 'HEAD';
  try {
    if (!isSafeRefArgument(ref)) throw new ScopeUnreadable('unsafe-ref');
    if (options.since !== undefined && !isSafeRefArgument(options.since)) throw new ScopeUnreadable('unsafe-since');
    // #6117: the all-branches lookup is a plan/quick progress probe; a phase window is a range of one ref.
    if (options.allBranches === true && unit.kind === 'phase') throw new ScopeUnreadable('all-branches-needs-plan-or-quick');
    // #5867: a `planning.sub_repos` workspace keeps its history in the sub-repos, not at the root.
    const subRepoNames = readSubRepoNames(ctx);
    if (subRepoNames.length > 0) {
      const at = historyFolder(ctx);
      // A repository that cannot be read is named first, with its own reason.
      const sources = openSources(ctx, subRepoNames, runner, ref, 'dir' in at ? at.dir : ctx.projectRoot);
      if ('reason' in at) throw new ScopeUnreadable(at.reason);
      return resolveAcrossSources(ctx, unit, options, sources, ref);
    }
    const at = historyFolder(ctx);
    let history = git;
    if ('dir' in at && at.dir !== ctx.projectRoot) {
      history = makeGit(at.dir, runner);
      otherCheckoutGits.add(history);
    }
    // `ref` is read where the history is: the main checkout can be on a branch without a commit. For a checkout that
    // does not answer, the project folder is asked first, so a project without git keeps its reason.
    history(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if ('reason' in at) throw new ScopeUnreadable(at.reason);
    const repoRoot = topLevelOf(at.dir, runner);

    if (unit.kind === 'phase') resolvePhase(ctx, unit, scope, history, ref, options, repoRoot);
    else resolveBySubject(ctx, unit, scope, history, ref, options, repoRoot);
    return scope;
  } catch (error) {
    const reason = error instanceof ScopeUnreadable ? error.reason : 'resolver-error';
    return { ...emptyScope(unit), status: 'unresolvable', reason, unparsedSummaries: scope.unparsedSummaries };
  }
}

/** First git release with `show --remerge-diff` (#5751). */
const REMERGE_DIFF_MIN_GIT: readonly [number, number] = [2, 36];

/**
 * The first `<major>.<minor>` in `git --version` output ("git version 2.45.1.windows.1",
 * "2.36.0-rc0", "2.54.0 (Apple Git-157)"), or null when there is none.
 */
export function parseGitVersion(output: string): { major: number; minor: number } | null {
  const match = /(\d+)\.(\d+)/.exec(output);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : null;
}

/** Whether `git --version` output names a git that has `show --remerge-diff`; unparseable reads as no. */
export function remergeDiffSupported(output: string): boolean {
  const version = parseGitVersion(output);
  if (version === null) return false;
  return version.major > REMERGE_DIFF_MIN_GIT[0]
    || (version.major === REMERGE_DIFF_MIN_GIT[0] && version.minor >= REMERGE_DIFF_MIN_GIT[1]);
}

/** Per-resolve cache of the `git --version` probe, keyed by the bound git function. */
const remergeSupportCache = new WeakMap<Git, boolean>();

/**
 * Whether this git can report a merge's own changes (`--remerge-diff`, git >= 2.36). Detected from
 * `git --version`, never from error output: an unknown option exits 128 or 129 depending on where
 * it is parsed. An unparseable version reads as unsupported, the safe side. A probe that
 * timed out or did not finish rethrows (unresolvable); any other probe failure reads as unsupported.
 */
function supportsRemergeDiff(git: Git): boolean {
  const cached = remergeSupportCache.get(git);
  if (cached !== undefined) return cached;
  let supported = false;
  try {
    supported = remergeDiffSupported(git(['--version']));
  } catch (error) {
    if (error instanceof ScopeUnreadable && (error.reason === 'git-timeout' || error.reason.endsWith(':did-not-finish'))) throw error;
  }
  remergeSupportCache.set(git, supported);
  return supported;
}

/** For the git function of a configured sub-repo: the git function that makes a merge again. */
const subRepoMergeGits = new WeakMap<Git, () => Git>();

/**
 * The names of the merge drivers that the repository's own config defines (local or worktree scope, includes too), the
 * empty name too. `merge.default` and `merge.<name>.recursive` only select a driver by its name: a selected driver of
 * this list is overridden like one that an attribute names, and any other is git's own or the user's.
 */
function ownDriverNames(git: Git): string[] {
  const fields = git(['config', '--includes', '--list', '--show-scope', '--name-only', '-z']).split('\0');
  const names = new Set<string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] !== 'local' && fields[i] !== 'worktree') continue;
    const name = /^merge\.([\s\S]*)\.driver$/.exec(fields[i + 1])?.[1];
    if (name !== undefined) names.add(name);
  }
  return [...names];
}

/**
 * A commit's own file set. A non-merge commit contributes what it changed. A merge commit
 * contributes only what the merge itself changed (conflict resolutions and edits, from
 * `--remerge-diff`), so a clean merge contributes nothing and both merge orientations agree (#5751).
 * `--first-parent` would report a catch-up merge's whole base branch. On a git without
 * `--remerge-diff`, or for an octopus merge (remerge covers two-parent merges), a merge contributes
 * nothing: it may under-report, and never reports the base branch's work. `parents` is the commit's
 * parent count, read from the log that listed it (no per-commit lookup).
 */
function commitFiles(git: Git, sha: string, parents: number): string[] {
  if (parents > 1) {
    if (parents !== 2 || !supportsRemergeDiff(git)) return [];
    // `--remerge-diff` makes the merge again.
    const merging = subRepoMergeGits.get(git)?.() ?? git;
    return splitNul(listNames((renames) => merging(
      [...LISTING_SETTINGS, '--no-literal-pathspecs', 'show', NO_SHOW_SIGNATURE, ...LISTING_OPTIONS, ...renames, '--remerge-diff', '--pretty=format:', '--name-only', '-z', sha, '--', '.', ...SCOPE_EXCLUSION_PATHSPECS],
    )));
  }
  const out = listNames((renames) => git(
    [...LISTING_SETTINGS, '--no-literal-pathspecs', 'show', NO_SHOW_SIGNATURE, ...LISTING_OPTIONS, ...renames, '--first-parent', '--pretty=format:', '--name-only', '-z', sha, '--', '.', ...SCOPE_EXCLUSION_PATHSPECS],
  ));
  return splitNul(out);
}

function rangeFiles(git: Git, base: string, tip: string): string[] {
  const out = listNames((renames) => git(
    [...LISTING_SETTINGS, '--no-literal-pathspecs', 'diff', ...LISTING_OPTIONS, ...renames, '--name-only', '-z', `${base}..${tip}`, '--', '.', ...SCOPE_EXCLUSION_PATHSPECS],
  ));
  return splitNul(out);
}

function finalizeFiles(scope: EvaluationScope, repoRoot: string, changed: Iterable<string>): void {
  scope.changedFiles = uniqueSorted(changed);
  const existing: string[] = [];
  const missing: string[] = [];
  for (const file of scope.changedFiles) {
    (fs.existsSync(path.join(repoRoot, file)) ? existing : missing).push(file);
  }
  scope.files = existing;
  scope.missingOnDisk = missing;
}

/** `%P` rides every log so a commit's parents come from the listing itself, never a per-commit lookup. */
function logFormat(withBody: boolean): string {
  return withBody ? '--format=%H%x1f%P%x1f%s%x1f%b%x1e' : '--format=%H%x1f%P%x1f%s%x1e';
}

/** Parent shas by commit sha, as read from the logs that listed the commits. */
type ParentMap = Map<string, string[]>;

function parseLog(out: string, withBody: boolean, parentsOut?: ParentMap): ScopeCommit[] {
  const commits: ScopeCommit[] = [];
  for (const record of out.split('\x1e')) {
    const trimmed = record.replace(/^\n+/, '');
    if (!trimmed) continue;
    const [sha, parents, subject, body] = trimmed.split('\x1f');
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) continue;
    const commit: ScopeCommit = { sha, subject: subject ?? '' };
    if (withBody) commit.body = (body ?? '').trim();
    commits.push(commit);
    parentsOut?.set(sha, (parents ?? '').split(' ').filter(Boolean));
  }
  return commits;
}

function subjectsFor(git: Git, shas: readonly string[], withBody: boolean, chunkSize: number, parentsOut: ParentMap): ScopeCommit[] {
  const out: ScopeCommit[] = [];
  for (const group of chunk(shas, chunkSize)) {
    out.push(...parseLog(git(['log', NO_SHOW_SIGNATURE, '--no-walk=unsorted', logFormat(withBody), ...group, '--']), withBody, parentsOut));
  }
  return out;
}

/**
 * Whether every merge-base of `p1` and `p2` is `rangeBase` or one of its ancestors: the second side
 * was forked from history that predates the phase, so it is base work. False when `rangeBase` is the
 * empty tree, when there is no merge-base, and when git cannot answer (a timeout or a failure): the
 * caller then subtracts nothing and the files stay in `outsideUnion`.
 */
function forkedAtOrBeforePhaseStart(git: Git, p1: string, p2: string, rangeBase: string): boolean {
  if (rangeBase === EMPTY_TREE) return false;
  try {
    const bases = (gitOrNo(git, ['merge-base', '--all', p1, p2]) ?? '').split('\n').filter(Boolean);
    return bases.length > 0 && bases.every((base) => isAncestor(git, base, rangeBase));
  } catch (error) {
    if (error instanceof ScopeUnreadable) return false;
    throw error;
  }
}

/**
 * The files a listed two-parent merge brought in from its SECOND parent's side: base work, not the
 * unit's. A merge contributes nothing when ANY of these holds, so unlisted phase work is never hidden:
 * a listed commit sits on that side (`<p2> ^<p1>`: a phase branch merged into its base); a listed
 * non-merge commit is an ancestor of `<p2>` after the phase start (`<p2> ^<rangeBase>`, one walk: a
 * branch forked from the phase, whose unlisted commits are phase work); the fork point
 * (`git merge-base <p1> <p2>`) is not at or before `rangeBase` (a side forked from phase work, or a
 * later catch-up whose fork point is an earlier catch-up's base commit: reported as an advisory
 * false positive, never hidden); `rangeBase` is the empty tree or there is no merge-base; any git
 * call for this merge fails or times out (this merge subtracts nothing, the others are unaffected);
 * or the file was touched by a commit of the phase window (`<rangeBase>..<tip>` minus what `<p2>`
 * reaches, listed or not, before or after the merge, other merge commits included through their own
 * changes against each parent, `git log -m`; the merge itself is not counted). Only files touched
 * solely by the second parent's side are subtracted.
 */
function phaseSideFiles(git: Git, tip: string, p2: string, rangeBase: string, mergeSha: string): Set<string> {
  const files = new Set<string>();
  const out = listNames((renames) => git([
    ...LISTING_SETTINGS, '--no-literal-pathspecs', 'log', NO_SHOW_SIGNATURE, ...LISTING_OPTIONS, ...renames, '-m', '--format=%x01%H', '--name-only', '-z', tip, `^${p2}`,
    ...(rangeBase === EMPTY_TREE ? [] : [`^${rangeBase}`]), '--', '.', ...SCOPE_EXCLUSION_PATHSPECS,
  ]));
  let own = false;
  for (const raw of out.split('\0')) {
    const token = raw.replace(/^\n+/, '');
    if (token.length === 0) continue;
    if (token.startsWith('\x01')) { own = token.slice(1) === mergeSha; continue; }
    if (!own) files.add(token);
  }
  return files;
}

function baseSideMergeFiles(
  git: Git, merges: readonly string[], parentsOf: ParentMap, listed: ReadonlySet<string>,
  listedNonMerge: readonly string[], rangeBase: string, tip: string,
): Set<string> {
  const files = new Set<string>();
  for (const sha of merges) {
    const parents = parentsOf.get(sha) ?? [];
    if (parents.length !== 2) continue;
    const [p1 = '', p2 = ''] = parents;
    try {
      const secondSide = git(['rev-list', p2, `^${p1}`, '--']).split('\n').filter(Boolean);
      if (secondSide.some((entry) => listed.has(entry))) continue;
      // One walk of the second parent's history after the phase start, intersected with the listed
      // non-merge commits (never one ancestry spawn per listed commit).
      const reachable = new Set(git([
        'rev-list', p2, ...(rangeBase === EMPTY_TREE ? [] : [`^${rangeBase}`]), '--',
      ]).split('\n').filter(Boolean));
      if (listedNonMerge.some((entry) => reachable.has(entry))) continue;
      if (!forkedAtOrBeforePhaseStart(git, p1, p2, rangeBase)) continue;
      // Every commit in the window `<rangeBase>..<tip>` the second parent does not reach, before AND
      // after this merge, minus this merge's own records (its first-parent diff is what is being
      // subtracted from). `-m` lists a merge commit's changes against each parent: another merge's
      // conflict resolution or edit is phase work. Over-inclusion only keeps a file in outsideUnion.
      const phaseSide = phaseSideFiles(git, tip, p2, rangeBase, sha);
      const brought = rangeFiles(git, `${sha}^1`, sha).filter((file) => !phaseSide.has(file));
      for (const file of brought) files.add(file);
    } catch (error) {
      // A merge whose check could not be answered subtracts nothing (its files stay named).
      if (!(error instanceof ScopeUnreadable)) throw error;
    }
  }
  return files;
}

/**
 * The tip of `shas`: topological order lists a descendant before its ancestors, so the first
 * commit of a walk started at all of them is one no other listed commit descends from. (Commit
 * DATES are not used — commits made within one second tie, and a tie picks an arbitrary tip.)
 */
function newestOf(git: Git, shas: readonly string[], chunkSize: number): string {
  // More shas than fit one argv chunk are reduced chunk by chunk: the chunks' tips are themselves a
  // (shorter) list, until one chunk holds them all. Nothing is silently dropped.
  if (shas.length > chunkSize) {
    const tips = chunk(shas, chunkSize).map((group) => newestOf(git, group, chunkSize));
    return newestOf(git, tips, chunkSize);
  }
  const tip = git(['rev-list', '--topo-order', '-n', '1', ...shas, '--']).split('\n').filter(Boolean)[0];
  return tip ?? shas[0] ?? 'HEAD';
}

/** One clamp for every commit cap, so the CLI limit and the resolver's ceiling cannot diverge. */
export const MAX_COMMITS_CEILING = 1000;
function clampMaxCommits(requested: number | undefined): number {
  return Math.max(1, Math.min(requested ?? DEFAULT_MAX_COMMITS, MAX_COMMITS_CEILING));
}

/** git's empty tree (SHA-1 repositories): the base a range needs to include a root commit's own files. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * The phase-start anchor on `ref`: the parent of the commit that first added anything under the
 * phase dir. A phase directory that arrived with the repository's root commit has no parent, so the
 * anchor is the empty tree — `<empty>..<ref>` then includes the root commit's own files.
 */
function phaseRangeBase(git: Git, phaseDir: string, ref: string): string | null {
  // #7888: where the checkout of the folder has no commit at `ref`, unborn or broken, no commit there dates the folder.
  const here = (args: string[]): string => git(args, phaseDir);
  if (otherCheckoutGits.has(git) && gitOrNo(here, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) === null) return null;
  const first = listNames((renames) => git(
    [...LISTING_SETTINGS, 'log', NO_SHOW_SIGNATURE, ...LISTING_OPTIONS, ...renames, ref, '--format=%H', '--diff-filter=A', '--', '.'], phaseDir))
    .split('\n').filter(Boolean).pop();
  if (!first) return null;
  return gitOrNo(git, ['rev-parse', '--verify', '--quiet', `${first}^`]) ?? EMPTY_TREE;
}

interface PhaseGather {
  phaseDir: string;
  /** Every `## Task Commits` id of the live SUMMARY set, in document order, duplicates included. */
  refs: string[];
  summaryCount: number;
  /** The live SUMMARYs whose `## Task Commits` section yielded no id (#6215). */
  unparsed: string[];
}

function gatherPhase(ctx: ProjectContext, unit: { kind: 'phase'; phase: string; phaseDir?: string }): PhaseGather {
  let phaseDir = unit.phaseDir ?? '';
  if (unit.phaseDir === undefined) {
    const located = resolvePhaseDir(ctx, unit.phase);
    if (located.kind === 'unreadable') throw new ScopeUnreadable(`phase-dir-lookup-failed:${located.reason}`);
    if (located.kind === 'found') phaseDir = located.value;
  }
  if (!phaseDir) throw new ScopeUnreadable('phase-dir-not-found');

  const refs: string[] = [];
  const unparsed: string[] = [];
  let summaryCount = 0;
  // The canonical LIVE summary set (root + nested, superseded excluded) from its single owner. A scan
  // that did not see every summary (an existing nested plans/ that could not be read) is "could not
  // look": a short summary set would narrow the phase's commits and report success (#5170).
  const planScan = readPlanScanEvidence(phaseDir);
  if (planScan.kind === 'unreadable') throw new ScopeUnreadable('phase-dir-unreadable');
  const entries = [...planScan.value.summaryFiles].sort();
  for (const name of entries) {
    try {
      const scanned = scanTaskCommits(fs.readFileSync(path.join(phaseDir, name), 'utf-8'));
      refs.push(...scanned.refs);
      if (scanned.sectionFound && (scanned.refs.length === 0 || scanned.unreadRows > 0)) unparsed.push(name.replace(/\p{Cc}/gu, '?'));
      summaryCount += 1;
    } catch {
      throw new ScopeUnreadable(`summary-unreadable:${name}`);
    }
  }
  return { phaseDir, refs, summaryCount, unparsed };
}

/**
 * `gathered` / `anchored` / `partial` serve a `planning.sub_repos` workspace (#5867): the ids are
 * read once and each repo resolves only the ids it holds (`gathered`); only the workspace root can
 * hold the phase directory's history, so a sub-repo has no phase-start anchor (`anchored` false); and
 * a repo whose own ids add nothing returns an empty `none` scope instead of degrading (`partial`),
 * because another repo may have the phase's files.
 */
function resolvePhase(
  ctx: ProjectContext, unit: { kind: 'phase'; phase: string; phaseDir?: string }, scope: EvaluationScope,
  git: Git, ref: string, options: ScopeOptions, repoRoot: string,
  gathered?: PhaseGather, anchored = true, partial = false, notAfter?: number,
): void {
  const { phaseDir, refs, summaryCount, unparsed } = gathered ?? gatherPhase(ctx, unit);
  scope.unparsedSummaries = [...unparsed].sort();

  // Resolve each listed id to a full sha reachable from the ref (and, for wave scoping, newer than `since`).
  const shas: string[] = [];
  const unreachable: string[] = [];
  let sinceDropped = 0;
  for (const id of [...new Set(refs)]) {
    // Exit 1 = no object answers to the id (rebased away); exit 128 = an ambiguous short id. Both
    // are named below, per id, and neither poisons the phase. A timeout still rethrows.
    let full = '';
    try {
      full = gitOrNo(git, ['rev-parse', '--verify', '--quiet', `${id}^{commit}`]) ?? '';
    } catch (error) {
      if (!(error instanceof ScopeUnreadable && error.exitCode === 128)) throw error;
    }
    if (!full || !isAncestor(git, full, ref)) { unreachable.push(id); continue; }
    if (options.since !== undefined && isAncestor(git, full, options.since)) { sinceDropped += 1; continue; }
    if (notAfter !== undefined && (commitTimes(git, [full]).get(full) ?? 0) <= notAfter) { sinceDropped += 1; continue; }
    shas.push(full);
  }
  scope.unreachable = unreachable.sort();
  let base = options.since ?? (anchored ? phaseRangeBase(git, phaseDir, ref) : null);
  // #7888: the phase folder and `since` can be of the main checkout, whose branch went on after the worktree left it.
  if (base !== null && base !== EMPTY_TREE && otherCheckoutGits.has(git)) base = gitOrNo(git, ['merge-base', base, ref]) ?? EMPTY_TREE;
  scope.rangeBase = base;

  const union = new Set<string>();
  const merges: string[] = [];
  const parentsOf: ParentMap = new Map();
  const commits: ScopeCommit[] = [];
  const withFiles = options.includeFiles ?? true;
  // At least 2: a chunk of one never shrinks the list `newestOf` reduces.
  const chunkSize = Math.max(2, options.shaChunk ?? SHA_CHUNK);
  for (const meta of subjectsFor(git, [...new Set(shas)], options.includeBody === true, chunkSize, parentsOf)) {
    const parentCount = parentsOf.get(meta.sha)?.length ?? 0;
    const files = commitFiles(git, meta.sha, parentCount);
    if (parentCount > 1) merges.push(meta.sha);
    for (const file of files) union.add(file);
    commits.push(withFiles ? { ...meta, files: [...files].sort() } : meta);
  }

  // Every listed commit is a merge: a merge carries only its resolutions, so the union is not the
  // phase's work (a SUMMARY that lists just the phase-into-base merge sha). A listed task commit that
  // touched only excluded paths is still a task commit, so it keeps the pre-existing reasons.
  const mergeOnly = merges.length > 0 && merges.length === commits.length;
  if (union.size > 0 && !mergeOnly) {
    scope.source = 'task-commits';
    scope.commits = commits;
    finalizeFiles(scope, repoRoot, union);
    if (scope.rangeBase) {
      const listed = new Set(commits.map((c) => c.sha));
      const tip = newestOf(git, [...listed], chunkSize);
      const window = rangeFiles(git, scope.rangeBase, tip);
      // The window still holds what a listed catch-up merge brought in from the base; that is base
      // work the union deliberately omits, not phase work another commit did.
      const listedNonMerge = commits.filter((c) => (parentsOf.get(c.sha)?.length ?? 0) <= 1).map((c) => c.sha);
      const baseSide = baseSideMergeFiles(git, merges, parentsOf, listed, listedNonMerge, scope.rangeBase, tip);
      scope.outsideUnion = uniqueSorted(window.filter((f) => !union.has(f) && !baseSide.has(f)));
    }
    return;
  }

  // Empty union: the planning-only phase, a phase with no SUMMARY, or one whose ids are all gone.
  const reason =
    summaryCount === 0 ? 'no-summary'
      : refs.length === 0 ? 'no-task-commit-rows'
        : shas.length === 0 ? (sinceDropped > 0 ? 'no-task-commits-since' : 'no-reachable-task-commits')
          : mergeOnly ? 'merge-only-task-commits'
            : 'empty-after-exclusions';
  if (!scope.rangeBase) {
    if (partial) { scope.reason = reason; return; }
    throw new ScopeUnreadable(`${reason}:no-phase-start-anchor`);
  }
  scope.status = 'degraded';
  scope.reason = reason;
  scope.source = 'phase-range';
  const max = clampMaxCommits(options.maxCommits);
  scope.commits = parseLog(
    git(['log', NO_SHOW_SIGNATURE, `${scope.rangeBase}..${ref}`, logFormat(options.includeBody === true), '-n', String(max), '--']),
    options.includeBody === true,
  );
  finalizeFiles(scope, repoRoot, rangeFiles(git, scope.rangeBase, ref));
}

interface SubjectLookup {
  commits: ScopeCommit[];
  parentsOf: ParentMap;
}

/** The plan/quick unit's matching commits (newest first, subject-anchored, `since` applied). */
function lookupSubjectCommits(
  ctx: ProjectContext,
  unit: { kind: 'plan'; planId: string } | { kind: 'quick'; id: string }, scope: EvaluationScope,
  git: Git, ref: string, options: ScopeOptions,
): SubjectLookup {
  const withBody = options.includeBody === true;
  // Refuse rather than truncate: a silently dropped positive pathspec narrows the match.
  const pathspecs = options.pathspecs ?? [];
  if (pathspecs.length > MAX_PATHSPECS) throw new ScopeUnreadable('too-many-pathspecs');
  const max = clampMaxCommits(options.maxCommits);
  let range = ref;
  if (options.milestoneBound === true) {
    let tag = '';
    try {
      tag = git(['describe', '--tags', '--abbrev=0', ref]);
    } catch (error) {
      // Exit 128 = no reachable tag → unbounded; a timeout or a missing git still rethrows.
      if (!(error instanceof ScopeUnreadable && error.exitCode === 128)) throw error;
    }
    if (tag) range = `${tag}..${ref}`;
  }
  const grepArgs: string[] = [];
  let anchored: RegExp | null = null;
  if (unit.kind === 'plan') {
    const pattern = planSubjectPattern(unit.planId, configuredProjectCode(ctx));
    if (pattern === null) throw new ScopeUnreadable('invalid-plan-id');
    grepArgs.push('--extended-regexp', `--grep=${pattern}`);
    anchored = new RegExp(pattern);
    scope.source = 'plan-subjects';
  } else {
    if (!isSafeRefArgument(unit.id)) throw new ScopeUnreadable('invalid-quick-id');
    grepArgs.push('--fixed-strings', `--grep=${unit.id}`);
    scope.source = 'quick-subjects';
  }
  const sinceArgs: string[] = [];
  if (options.committedSince !== undefined) {
    if (!isSafeDateArgument(options.committedSince)) throw new ScopeUnreadable('unsafe-committed-since');
    sinceArgs.push(`--since=${options.committedSince}`);
  }
  const rangeArgs = options.allBranches === true ? ['--branches'] : [range];
  const out = git(
    ['--no-literal-pathspecs', 'log', NO_SHOW_SIGNATURE, ...rangeArgs, logFormat(withBody), '-n', String(max * 2), ...sinceArgs, ...grepArgs, '--', ...pathspecs],
  );
  // `--grep` matches ANY message line; a plan lookup is subject-anchored, so filter on the subject.
  const parentsOf: ParentMap = new Map();
  let commits = parseLog(out, withBody, parentsOf).filter((c) => anchored === null || anchored.test(c.subject)).slice(0, max);
  const since = options.since;
  if (since !== undefined) commits = commits.filter((c) => !isAncestor(git, c.sha, since));
  return { commits, parentsOf };
}

/** The scope (commits, file sets, reason) of the commits `lookupSubjectCommits` found. */
function finishSubjectScope(
  scope: EvaluationScope, git: Git, commits: readonly ScopeCommit[], parentsOf: ParentMap, options: ScopeOptions, repoRoot: string,
): void {
  if (options.allBranches === true) {
    const times = commitTimes(git, commits.map((c) => c.sha));
    const known = commits.flatMap((c) => (times.has(c.sha) ? [times.get(c.sha) as number] : []));
    // A commit whose time cannot be read is "could not look", never a time of 0 beside non-empty commits.
    if (commits.length > 0 && known.length === 0) throw new ScopeUnreadable('commit-time-unreadable');
    scope.latestCommitTime = commits.length === 0 ? null : Math.max(...known);
  }
  if (options.commitsOnly === true) {
    scope.commits = [...commits];
    if (commits.length === 0) scope.reason = 'no-matching-commits';
    return;
  }
  const withFiles = options.includeFiles ?? false;
  const union = new Set<string>();
  const result: ScopeCommit[] = [];
  let mergeCount = 0;
  for (const meta of commits) {
    const parentCount = parentsOf.get(meta.sha)?.length ?? 0;
    if (parentCount > 1) mergeCount += 1;
    const files = commitFiles(git, meta.sha, parentCount);
    for (const file of files) union.add(file);
    result.push(withFiles ? { ...meta, files: [...files].sort() } : meta);
  }
  scope.commits = result;
  finalizeFiles(scope, repoRoot, union);
  // Found nothing: a truthful "none" (status stays `resolved` — git was read), said out loud so a
  // caller can tell "no such commits" from "an empty scope that was never computed". Commits whose
  // every path is excluded (planning-only) are an empty scope too, and say so; so are matches that
  // are all merges (a merge carries only its own resolutions, #5751).
  if (result.length === 0) scope.reason = 'no-matching-commits';
  else if (scope.changedFiles.length === 0) scope.reason = mergeCount === result.length ? 'merge-only' : 'empty-after-exclusions';
}

function resolveBySubject(
  ctx: ProjectContext,
  unit: { kind: 'plan'; planId: string } | { kind: 'quick'; id: string }, scope: EvaluationScope,
  git: Git, ref: string, options: ScopeOptions, repoRoot: string,
): void {
  const { commits, parentsOf } = lookupSubjectCommits(ctx, unit, scope, git, ref, options);
  finishSubjectScope(scope, git, commits, parentsOf, options, repoRoot);
}

// ─── The `check evaluation-scope` verb ────────────────────────────────────────

function parseScopeArgs(args: readonly string[]): { unit: ScopeUnit; options: ScopeOptions } | string {
  const read = readGateArgs('evaluation-scope', args);
  if ('failure' in read) return read.failure.message;
  const { flags } = read;
  // The first value of a repeated flag wins; --pathspec is the one that collects them all.
  const one = (name: string): string | undefined => {
    const value = flags[name];
    return typeof value === 'string' ? value : undefined;
  };
  const phase = one('phase');
  const phaseDir = one('phase-dir');
  const plan = one('plan');
  const quick = one('quick');
  const given = [phase, phaseDir, plan, quick].filter((v) => v !== undefined).length;
  if (given !== 1) return 'exactly one of --phase <phase>, --phase-dir <dir>, --plan <phase>-<plan> or --quick <id> is required';
  let unit: ScopeUnit;
  if (quick !== undefined) unit = { kind: 'quick', id: quick };
  else if (plan !== undefined) unit = { kind: 'plan', planId: plan };
  else if (phaseDir !== undefined) unit = { kind: 'phase', phase: '', phaseDir };
  else unit = { kind: 'phase', phase: phase ?? '' };
  const options: ScopeOptions = {};
  const ref = one('ref');
  const since = one('since');
  const pathspecs = flags['pathspec'] as string[];
  if (ref !== undefined) options.ref = ref;
  if (since !== undefined) options.since = since;
  if (pathspecs.length > 0) options.pathspecs = pathspecs;
  const committedSince = one('committed-since');
  if (committedSince !== undefined) options.committedSince = committedSince;
  const maxCommits = one('max-commits');
  if (maxCommits !== undefined) {
    if (!/^[1-9][0-9]{0,3}$/.test(maxCommits) || Number(maxCommits) > MAX_COMMITS_CEILING) {
      return `--max-commits must be an integer from 1 to ${MAX_COMMITS_CEILING}, got: ${maxCommits}`;
    }
    options.maxCommits = Number(maxCommits);
  }
  if (flags['milestone-bound'] === true) options.milestoneBound = true;
  if (flags['include-body'] === true) options.includeBody = true;
  if (flags['include-files'] === true) options.includeFiles = true;
  if (flags['commits-only'] === true) options.commitsOnly = true;
  if (flags['all-branches'] === true) {
    if (unit.kind === 'phase') return '--all-branches applies to --plan and --quick units only';
    if (flags['milestone-bound'] === true) return '--all-branches and --milestone-bound cannot be combined: the milestone range is a range of one ref';
    options.allBranches = true;
  }
  return { unit, options };
}

/** `check evaluation-scope` — argv after the verb. A resolver, not a policy: it never blocks. */
export function evaluateEvaluationScope(input: { ctx: ProjectContext; args: readonly string[]; execGit?: GitRunner }): GateResult {
  requireProjectContext(input.ctx, 'evaluateEvaluationScope');
  const ctx = input.ctx;
  const parsed = parseScopeArgs(input.args);
  if (typeof parsed === 'string') {
    return gateUsageFailure(GATE_FAILURE_CODE.USAGE, `check evaluation-scope: ${parsed}`);
  }
  const options: ScopeOptions = input.execGit ? { ...parsed.options, execGit: input.execGit } : parsed.options;
  let unit = parsed.unit;
  if (unit.kind === 'phase' && unit.phaseDir !== undefined) {
    // `--phase-dir` is caller-supplied: it must stay inside the project (realpath containment).
    const contained = resolveContainedPath(unit.phaseDir, ctx);
    if (isGateUsageFailure(contained)) return contained;
    unit = { kind: 'phase', phase: '', phaseDir: contained };
  }
  const scope = resolveEvaluationScope(ctx, unit, options);
  // An unresolvable scope is "could not look" (a missing git, a timeout): outcome `unreadable`, exit
  // UNAVAILABLE, never a pass-shaped exit 0 (#5170). The payload is unchanged.
  if (scope.status === 'unresolvable') return gateUnreadable(false, { ...scope });
  // `pass` only for a scope with nothing to explain; an empty-but-resolved scope (it carries a reason) is advisory.
  const outcome = scope.status === 'degraded' || scope.reason !== null ? 'advisory' : 'pass';
  return gateVerdict(outcome, false, { ...scope });
}

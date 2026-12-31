/**
 * Quick-task resume lookup (#6530, part 1: the `init.quick --resume` id and
 * slug fix, split from the `TASK.json` schema-2 / `executed_head` re-entry).
 * `/gsd-quick resume <slug>` used to glob `*-<slug>` (first listed wins) and
 * ran `init.quick` with no slug, minting a fresh clock id. `resolveQuickResume`
 * finds the one directory named `<quick_id>-<slug>` (or a legacy
 * `YYYYMMDD-<slug>` or `NNN-<slug>`) and returns that task's own ids; it never allocates an id
 * and never writes. Not here yet (they need `TASK.json`, #6533 / ADR-6178):
 * `task_json`, `task_json_error`, `executed_head_reachable`, `modes`, and the
 * mode-flag check against the recorded modes.
 * ADR-457 build-at-publish: compiled by tsc to gsd-core/bin/lib/quick-resume.cjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isFlagToken } from './command-arg-projection.cjs';
import { specFor } from './cli-surface.cjs';
import { collectSections } from './markdown-sectionizer.cjs';
import type { HeadingToken } from './markdown-sectionizer.cjs';
import { parseMarkdownTable, matchTableSchema } from './markdown-table.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6530 CJS interop import, as in the sibling modules
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6530 CJS interop import, as in the sibling modules
import coreUtils = require('./core-utils.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6530 CJS interop import, as in the sibling modules
import auditMod = require('./audit.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6530 CJS interop import, as in the sibling modules
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6530 CJS interop import, as in the sibling modules
import planDocument = require('./plan-document.cjs');

const { planningDir, quickDirFrom, QUICK_ID_RE } = planningWorkspace;
const { resolveQuickTaskPlanFile, resolveQuickTaskSummaryFile } = auditMod;
const { error, ERROR_REASON } = io;
const { toPosixPath } = coreUtils;

// The legacy directory form `YYYYMMDD-<slug>` that commands/gsd/quick.md once
// documented.
const LEGACY_DATE_RE = /^\d{8}$/;
// The legacy directory form `NNN-<slug>` the first quick workflow created
// (`printf "%03d"`, three digits) before the quick id replaced it (#1012).
// Its STATE.md row's `#` is that number, unique per task.
const LEGACY_NUMBER_RE = /^\d{3}$/;
// The slug rule commands/gsd/quick.md applies before any lookup: only
// [a-z0-9-], at most 60 characters, never a leading `-` (it would reach the
// CLI as a flag). `..` and `/` cannot pass it.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;

const RESUME_FAILURE = Object.freeze({
  INVALID_SLUG: 'invalid_slug',
  NOT_FOUND: 'not_found',
  AMBIGUOUS: 'ambiguous',
  UNREADABLE: 'unreadable',
});

type ResumeFailureReason = (typeof RESUME_FAILURE)[keyof typeof RESUME_FAILURE];

interface QuickResumeMatch {
  ok: true;
  /** The task's quick id, or null for a legacy `YYYYMMDD-<slug>` or `NNN-<slug>` directory. */
  quick_id: string | null;
  slug: string;
  /** The directory name's id prefix: the quick id, or a legacy directory's 8-digit date or 3-digit number. */
  id_prefix: string;
  dir_name: string;
  /** Absolute, POSIX separators (same form as `cmdInitQuick`'s `task_dir`). */
  task_dir: string;
  legacy: boolean;
  resume: {
    has_plan: boolean;
    has_summary: boolean;
    /**
     * The plan and summary the run reads and continues (absolute, POSIX), or
     * null: `resolveQuickTaskPlanFile` / `resolveQuickTaskSummaryFile`, where
     * a prefixed `*-PLAN.md` / `*-SUMMARY.md` wins over a bare one.
     */
    plan_file: string | null;
    summary_file: string | null;
    /**
     * The task's own plan, `<id prefix>-PLAN.md` (a path built from validated
     * values only), is a regular file holding at least one task. The quick
     * workflow executes only that file on resume, never a name found on disk.
     */
    plan_runnable: boolean;
    state_row: boolean;
    /**
     * The directory holds `<quick_id>-TASK.json` (#6533, ADR-6178 D3): the task scheduled annotated hooks, which a
     * resumed run does not dispatch. The file is never read here.
     */
    has_task_file: boolean;
  };
}

interface QuickResumeFailure {
  ok: false;
  reason: ResumeFailureReason;
  /** Sorted candidate directory names when `reason` is `ambiguous`. */
  matches?: string[];
  /** The filesystem error code when `reason` is `unreadable`. */
  code?: string;
}

type QuickResumeResult = QuickResumeMatch | QuickResumeFailure;

type IdForm = 'quick_id' | 'legacy_date' | 'legacy_number';

/** The id prefix a directory name carries for `slug`, or null when it is not that task's directory. */
function idPrefixFor(dirName: string, slug: string): { prefix: string; form: IdForm } | null {
  const suffix = '-' + slug;
  if (!dirName.endsWith(suffix)) return null;
  const prefix = dirName.slice(0, dirName.length - suffix.length);
  if (QUICK_ID_RE.test(prefix)) return { prefix, form: 'quick_id' };
  if (LEGACY_DATE_RE.test(prefix)) return { prefix, form: 'legacy_date' };
  if (LEGACY_NUMBER_RE.test(prefix)) return { prefix, form: 'legacy_number' };
  return null;
}

// A copy of src/quick-batch.cts's heading rule: that module is frozen for a
// branch that also edits the quick command and workflow (row 48 of
// tests/gsd-quick-batch-quick-regression.test.cjs), so the lookup cannot move
// there in this change. A parity property in tests/quick-resume.test.cjs fails
// if this copy and hasQuickTaskRow disagree on any generated STATE.md.
const QUICK_TASKS_HEADING_RE = /^quick tasks completed\b/i;

/**
 * `hasQuickTaskRow` (src/quick-batch.cts) for one task directory: the same
 * section and table resolution, and the row must also name `dirName` in its
 * `Directory` cell, as a whole `[0-9a-z-]` run (so `x-fix` never matches
 * `x-fix-login`). Named for the legacy date `#` it was written for, which two
 * same-day tasks share; `quickTaskRowExists` now uses it for every id form,
 * since two quick ids minted in one two-second block are equal too. A `—` or
 * empty cell is no answer, so false.
 */
function hasLegacyQuickTaskRow(stateContent: string, datePrefix: string, dirName: string): boolean {
  if (!stateContent) return false;
  const sections = collectSections(stateContent, (h: HeadingToken) => QUICK_TASKS_HEADING_RE.test(h.text.trim()));
  for (const section of sections) {
    const parsed = parseMarkdownTable(section.body);
    if (!parsed.ok) continue;
    const schema = matchTableSchema(parsed.value.columns);
    if (!schema || schema.id !== 'QuickTasks') continue;
    for (const row of parsed.value.rows) {
      if (row['#'] !== datePrefix) continue;
      if (String(row['Directory'] ?? '').split(/[^0-9a-z-]+/).includes(dirName)) return true;
    }
  }
  return false;
}

/**
 * Whether STATE.md already has this task's row: a row keyed `quickId` whose
 * `Directory` cell names the task directory `<quickId>-<slug>`. The id alone is
 * not enough for any form: a legacy date is shared by same-day tasks, and
 * `init.quick` mints quick ids from two-second clock blocks, so two tasks
 * started in one block share an id. No slug: no answer, so false (the caller
 * appends; a row is never lost). `state_row` and `quick-tasks-append`'s skip
 * share it.
 */
function quickTaskRowExists(stateContent: string, quickId: string, slug?: string): boolean {
  return typeof slug === 'string' && slug !== '' && hasLegacyQuickTaskRow(stateContent, quickId, `${quickId}-${slug}`);
}

/** `<idPrefix>-PLAN.md` under `taskDir` is a regular file whose plan holds a task (an empty or truncated plan does not). */
function isPlanRunnable(taskDir: string, idPrefix: string): boolean {
  const planPath = path.join(taskDir, `${idPrefix}-PLAN.md`);
  try {
    if (!fs.lstatSync(planPath).isFile()) return false;
    return planDocument.parsePlanDocument(fs.readFileSync(planPath, 'utf-8'), planPath).taskCount > 0;
  } catch {
    return false;
  }
}

function isRegularFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function readStateContent(ctx: ProjectContext): string {
  try {
    return fs.readFileSync(path.join(planningDir(ctx), 'STATE.md'), 'utf-8');
  } catch {
    return '';
  }
}

function resolveQuickResume(ctx: ProjectContext, slug: string): QuickResumeResult {
  requireProjectContext(ctx, 'resolveQuickResume');
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    return { ok: false, reason: RESUME_FAILURE.INVALID_SLUG };
  }

  const quickDir = quickDirFrom(planningDir(ctx));
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(quickDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, reason: RESUME_FAILURE.NOT_FOUND };
    }
    return { ok: false, reason: RESUME_FAILURE.UNREADABLE, code: code || 'UNKNOWN' };
  }

  // Real directories only: a file, or a symlink, named like a task is not a task.
  const matches: Array<{ name: string; prefix: string; form: IdForm }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = idPrefixFor(entry.name, slug);
    if (id) matches.push({ name: entry.name, ...id });
  }

  if (matches.length === 0) return { ok: false, reason: RESUME_FAILURE.NOT_FOUND };
  if (matches.length > 1) {
    return { ok: false, reason: RESUME_FAILURE.AMBIGUOUS, matches: matches.map((m) => m.name).sort() };
  }

  const match = matches[0];
  const taskDir = path.join(quickDir, match.name);
  const legacy = match.form !== 'quick_id';
  const quickId = legacy ? null : match.prefix;
  return {
    ok: true,
    quick_id: quickId,
    slug,
    id_prefix: match.prefix,
    dir_name: match.name,
    task_dir: toPosixPath(taskDir),
    legacy,
    resume: taskResumeFacts(ctx, taskDir, match.name, match.prefix, slug),
  };
}

/** What the task in `taskDir` already has: also read by `init.quick` of a run that goes on (#7888). */
function taskResumeFacts(
  ctx: ProjectContext,
  taskDir: string,
  dirName: string,
  idPrefix: string,
  slug: string,
): QuickResumeMatch['resume'] {
  requireProjectContext(ctx, 'taskResumeFacts');
  const planFile = resolveQuickTaskPlanFile(taskDir, dirName);
  const summaryFile = resolveQuickTaskSummaryFile(taskDir, dirName);
  return {
    has_plan: planFile !== null,
    has_summary: summaryFile !== null,
    plan_file: planFile === null ? null : toPosixPath(planFile),
    summary_file: summaryFile === null ? null : toPosixPath(summaryFile),
    plan_runnable: isPlanRunnable(taskDir, idPrefix),
    // The STATE.md row is keyed by the id prefix: the quick id, a legacy
    // number, or a legacy directory's date prefix (gsd-core/workflows/quick.md
    // Step 2), and it must also name this directory: same-day legacy tasks
    // share a date, and two quick ids minted in one two-second block are equal.
    state_row: quickTaskRowExists(readStateContent(ctx), idPrefix, slug),
    // #6533: only a task with a quick id has a task file; a legacy directory has none.
    has_task_file: QUICK_ID_RE.test(idPrefix) && isRegularFile(path.join(taskDir, `${idPrefix}-TASK.json`)),
  };
}

/**
 * `resolveQuickResume` for the `init.quick --resume` call site: a failure ends
 * the command with a typed reason, and the plain-text message names every
 * candidate itself, since the shipped `/gsd-quick resume` call does not ask
 * for `--json-errors`.
 */
function resolveQuickResumeOrExit(ctx: ProjectContext, slug: string): QuickResumeMatch {
  const result = resolveQuickResume(ctx, slug);
  if (result.ok) return result;
  switch (result.reason) {
    case RESUME_FAILURE.INVALID_SLUG:
      return error(
        `init.quick --resume: invalid slug "${io.printableArg(slug)}"; a slug is 1-60 characters of a-z, 0-9 and "-", not starting with "-"`,
        ERROR_REASON.USAGE,
      );
    case RESUME_FAILURE.NOT_FOUND:
      return error(`No quick task found with slug: ${slug}`, ERROR_REASON.QUICK_RESUME_NOT_FOUND, { slug });
    case RESUME_FAILURE.AMBIGUOUS: {
      const matches = result.matches ?? [];
      return error(
        `Quick task slug "${slug}" matches ${matches.length} task directories: ${matches.map((match) => io.printableArg(match)).join(', ')}. ` +
          'Rename or archive all but one, then resume again.',
        ERROR_REASON.QUICK_RESUME_AMBIGUOUS,
        { slug, matches },
      );
    }
    default:
      return error(
        `init.quick --resume: cannot read the quick task directory (${result.code ?? 'unknown error'})`,
        ERROR_REASON.UNKNOWN,
        { code: result.code ?? null },
      );
  }
}

/**
 * Splits `init quick` argv (after `init quick`) into the `--resume` occurrences
 * and the remaining description tokens. `parseNamedArgsOrExit` reads only the
 * first occurrence of a flag, so the count is what lets the router refuse a
 * second `--resume` (in either form) instead of silently taking the first.
 * A bare `--resume` consumes the next token as its value unless that token is
 * flag-shaped, matching the parser seam.
 */
function splitQuickResumeArgs(tokens: string[]): { resumeCount: number; descriptionTokens: string[] } {
  // The flags that name an existing task, as `init.quick` declares them.
  const resumeFlags = (specFor('init.quick').valueFlags ?? []).map((flag) => `--${flag}`);
  let resumeCount = 0;
  const descriptionTokens: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (resumeFlags.includes(tok)) {
      resumeCount++;
      const next = tokens[i + 1];
      if (next !== undefined && !isFlagToken(next)) i++;
      continue;
    }
    if (resumeFlags.some((flag) => tok.startsWith(`${flag}=`))) {
      resumeCount++;
      continue;
    }
    descriptionTokens.push(tok);
  }
  return { resumeCount, descriptionTokens };
}

/**
 * The `init quick` argv rules `parseNamedArgsOrExit` cannot state: one
 * `--resume` at most, and no description beside it.
 */
function assertQuickResumeArgs(resumeCount: number, description: string): void {
  if (resumeCount > 1) error('init quick: --resume given more than once', ERROR_REASON.USAGE);
  if (resumeCount > 0 && description !== '') {
    error('init quick: --resume takes no description; the task is named by its slug', ERROR_REASON.USAGE);
  }
}

/** The id prefix and the slug of a task directory name, or null when the name has neither. */
function splitTaskDirName(dirName: string): { id_prefix: string; slug: string } | null {
  const match = /^(\d{6}-[0-9a-z]{3}|\d{8}|\d{3})-(.*)$/.exec(dirName);
  return match ? { id_prefix: match[1], slug: match[2] } : null;
}

/** The branch of a task from `git.quick_branch_template`: `init.quick` and `@run:branch_name` share it (#7888). */
function quickBranchName(template: string, id: string, slug: string): string {
  return template
    .replace('{num}', id)
    .replace('{quick}', id)
    .replace('{slug}', slug || 'quick');
}

export = {
  splitTaskDirName,
  quickBranchName,
  assertQuickResumeArgs,
  // Exported for its direct rows and its parity property against hasQuickTaskRow (tests/quick-resume.test.cjs).
  hasLegacyQuickTaskRow,
  // The duplicate-row check `quick-tasks-append --quick-id` makes at append time (gsd-core/bin/gsd-tools.cjs).
  quickTaskRowExists,
  RESUME_FAILURE,
  resolveQuickResume,
  resolveQuickResumeOrExit,
  splitQuickResumeArgs,
  taskResumeFacts,
};

/**
 * Milestone next step (#6724): the one owner of "all phases are complete, what
 * comes next: audit, gap closure or close?". `milestone next-step <version>` reads `v{version}-MILESTONE-AUDIT.md` under the
 * active (workstream-aware) planning root: no audit, no parseable `status:`, an
 * unknown status or a stale audit -> audit; gaps_found -> gap-closure; passed or
 * tech_debt -> close. Stale: no parseable `audited:`, an `audited:` later than now,
 * or a phase VERIFICATION/SUMMARY file modified after it. Fails toward the audit
 * and emits only the closed route set; the four routers read it, none restates it.
 *
 * `audited:` is read as UTC, never in the machine's zone: a zoned ISO-8601
 * datetime is that instant, a datetime with NO zone is UTC, and a date-only value
 * is the start of that UTC day (so any phase artifact from that day makes it
 * stale). Anything else is unparseable.
 */

import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6724: frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6724: planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6724: planning-scope.cjs is an export= CommonJS module
import planningScopeMod = require('./planning-scope.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6724: phase-locator.cjs is an export= CommonJS module
import phaseLocatorMod = require('./phase-locator.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6724: io.cjs is an export= CommonJS module
import ioMod = require('./io.cjs');
import { formatGsdSlash, resolveRuntime } from './runtime-slash.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
import { sanitizeForDisplay } from './security.cjs';

const { extractFrontmatter, frontmatterBlock } = frontmatterMod;
const { planningPaths } = planningWorkspace;
const { listMilestonePhaseDirs } = phaseLocatorMod;
const { SCOPE } = planningScopeMod;
const { output, error } = ioMod;

/** The closed route set this query emits. */
export const MILESTONE_NEXT_ROUTE = Object.freeze({
  AUDIT: 'audit',
  GAP_CLOSURE: 'gap-closure',
  CLOSE: 'close',
} as const);

export type MilestoneNextRoute = (typeof MILESTONE_NEXT_ROUTE)[keyof typeof MILESTONE_NEXT_ROUTE];

/** The fs surface the query reads through — a test seam (mtimes and contents are controlled, never wall-clock). */
export interface MilestoneNextStepFs {
  readdirSync(dir: string): string[];
  readFileSync(filePath: string, encoding: 'utf-8'): string;
  statSync(filePath: string): { mtimeMs: number };
}

export interface MilestoneNextStepDeps {
  fs?: MilestoneNextStepFs;
  /** The current milestone's phase directory names; defaults to the phase-locator's windowed listing. */
  listPhaseDirs?: (phasesDir: string, ctx: ProjectContext) => string[];
  /** Runtime used to project slash commands; defaults to the project's resolved runtime. */
  runtime?: string;
  /** The clock a future-dated `audited:` is judged against; defaults to `Date`. */
  clock?: { now(): number };
}

export interface MilestoneNextStepResult {
  ok: boolean;
  version: string;
  route: MilestoneNextRoute;
  next_command: string;
  next_action: string;
  /** The audit's own `status:` as read (trimmed, lower-cased), or null when there is none. */
  audit_status: string | null;
  /**
   * Why an existing audit routes to `audit`. Values: `missing` (no audit file), `io_error`
   * (read failed), `no_audited_timestamp`, `future_audited`, `stale` (a newer phase artifact),
   * `unknown_status`. Absent on the gap-closure and close routes.
   */
  audit_reason?: string;
  /** The newer phase artifact that made the audit stale (phase-dir-relative); absent otherwise. */
  stale_artifact?: string;
  /** On the `close` route for `tech_debt`: the items to acknowledge, as the audit lists them (at most `TECH_DEBT_MAX_ITEMS`, each at most `TECH_DEBT_MAX_ITEM_CHARS` before entity-encoding). */
  tech_debt_items?: string[];
  /** On the `close` route for `tech_debt`: how many listed items were left out by the item cap; absent when none were. */
  tech_debt_omitted?: number;
  error?: string;
}

const defaultFs: MilestoneNextStepFs = {
  readdirSync: (dir) => fs.readdirSync(dir),
  readFileSync: (filePath, encoding) => fs.readFileSync(filePath, encoding),
  statSync: (filePath) => fs.statSync(filePath),
};

/** A version becomes a filename component: letters/digits/'.'/'-'/'_', leading alphanumeric, no separators. */
const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const PHASE_ARTIFACT = /(^|-)(VERIFICATION|SUMMARY)\.md$/;

/** The audit file name for a version; a leading `v` on the version is accepted and not doubled. */
export function auditFileName(version: string): string {
  return `v${version.replace(/^v/i, '')}-MILESTONE-AUDIT.md`;
}

export function isSafeMilestoneVersion(version: unknown): version is string {
  return typeof version === 'string' && SAFE_VERSION.test(version) && !version.includes('..');
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * `audited:` as the UTC instant it names, in milliseconds (the start of the
 * UTC day for a date-only value, so a phase artifact from that same day makes
 * the audit stale). Null when there is no parseable value.
 */
export function parseAudited(value: unknown): { startMs: number } | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  if (DATE_ONLY.test(raw)) {
    if (!isRealCalendarDay(raw)) return null;
    const startMs = Date.parse(`${raw}T00:00:00Z`);
    return Number.isNaN(startMs) ? null : { startMs };
  }
  const m = DATETIME.exec(raw);
  if (m === null || !isRealCalendarDay(m[1]) || !isRealClockTime(m[2])) return null;
  const startMs = Date.parse(`${m[1]}T${m[2]}${m[3] ?? 'Z'}`);
  return Number.isNaN(startMs) ? null : { startMs };
}

/** `YYYY-MM-DD` names a day that exists: the date round-trips through UTC instead of rolling over (`2026-02-30` is not 2026-03-02). */
function isRealCalendarDay(day: string): boolean {
  const [y, mo, d] = day.split('-').map(Number);
  const probe = new Date(0);
  probe.setUTCFullYear(y, mo - 1, d);
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === mo - 1 && probe.getUTCDate() === d;
}

/** `HH:MM[:SS[.fff]]` is a real wall-clock time: hour 00-23, minute and second 00-59 (no `24:00`, no leap second). */
function isRealClockTime(time: string): boolean {
  const [h, mi, s] = time.split(':');
  return Number(h) <= 23 && Number(mi) <= 59 && (s === undefined || Number.parseFloat(s) < 60);
}

function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

/** Most `tech_debt` items listed in `next_action` and `tech_debt_items`; the rest are counted in `tech_debt_omitted`. */
export const TECH_DEBT_MAX_ITEMS = 25;
/** Longest a `tech_debt` item may be, in UTF-16 code units before entity-encoding; a longer one ends in an ellipsis at exactly this length (one unit shorter when the cut would split a surrogate pair). */
export const TECH_DEBT_MAX_ITEM_CHARS = 200;

/**
 * An audit item is data shown to the user and embedded in `next_action` for the
 * agent, never an instruction. `sanitizeForDisplay` (security.cts, the one owner
 * of prompt-boundary neutralizing) strips invisible and bidi characters and
 * defuses role tags and bracketed system-role markers, and also drops a protocol-leak line;
 * it is the one that fits text that is both shown and embedded. The item is first
 * made one line (it must not break out of its list slot), then length-capped,
 * then `<` and `>` become entities, which the owner leaves alone.
 */
function neutralizeItem(text: string): string {
  const safe = String(sanitizeForDisplay(toOneLine(text))).replace(/ +/g, ' ').trim();
  return capItem(safe).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** An item over the cap keeps its first `TECH_DEBT_MAX_ITEM_CHARS - 1` characters (never half a surrogate pair) plus an ellipsis. */
function capItem(text: string): string {
  if (text.length <= TECH_DEBT_MAX_ITEM_CHARS) return text;
  let cut = text.slice(0, TECH_DEBT_MAX_ITEM_CHARS - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** Every control character and every Unicode line or space separator becomes one plain space. */
function toOneLine(text: string): string {
  return (
    text
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      .replace(/\s/g, ' ')
  );
}

/** The `tech_debt:` list items of an audit's frontmatter block, in order (quotes stripped, neutralized, uncapped; the caller applies the count cap). */
function techDebtItems(content: string): string[] {
  const block = frontmatterBlock(content);
  if (block === null) return [];
  const items: string[] = [];
  let inDebt = false;
  for (const rawLine of block.block.replace(/\r\n/g, '\n').split('\n')) {
    const line = toOneLine(rawLine);
    if (line.trim() === '' || /^-{3,}\s*$/.test(line)) continue;
    if (/^tech_debt\s*:/.test(line)) {
      inDebt = true;
      continue;
    }
    if (inDebt && /^\S/.test(line)) break;
    if (!inDebt) continue;
    const m = /^\s+-\s+(.*\S)\s*$/.exec(line);
    if (!m) continue;
    const text = m[1].replace(/^(["'])(.*)\1$/, '$2');
    if (/^(phase|items)\s*:/.test(text)) continue;
    const safe = neutralizeItem(text);
    if (safe !== '') items.push(safe);
  }
  return items;
}

/** The current milestone's phase directory names; an unreadable listing throws (the caller fails toward the audit). */
function defaultListPhaseDirs(phasesDir: string, ctx: ProjectContext): string[] {
  const listed = listMilestonePhaseDirs(phasesDir, { ctx });
  if (listed.scope === SCOPE.UNREADABLE) throw new Error(`phase directories under ${phasesDir} could not be listed`);
  return listed.value;
}

/** The first phase artifact newer than `auditedMs`, as `<phase-dir>/<file>`, or null. */
function newerPhaseArtifact(phasesDir: string, phaseEntries: readonly string[], auditedMs: number, fsImpl: MilestoneNextStepFs): string | null {
  for (const entry of phaseEntries) {
    const phaseDir = path.join(phasesDir, entry);
    for (const file of [...fsImpl.readdirSync(phaseDir)].sort()) {
      if (!PHASE_ARTIFACT.test(file)) continue;
      if (fsImpl.statSync(path.join(phaseDir, file)).mtimeMs > auditedMs) return `${entry}/${file}`;
    }
  }
  return null;
}

/**
 * Route the milestone-end step. Total: never throws; an IO failure yields
 * `ok:false` with the `audit` route (fail toward the audit).
 */
export function milestoneNextStep(
  ctx: ProjectContext,
  version: string,
  deps: MilestoneNextStepDeps = {},
): MilestoneNextStepResult {
  const fsImpl = deps.fs ?? defaultFs;
  const runtime = deps.runtime ?? String(resolveRuntime(ctx.projectRoot));
  const slash = (name: string): string => String(formatGsdSlash(name, runtime));
  const auditCmd = `${slash('audit-milestone')} ${version}`;
  const closeCmd = `${slash('complete-milestone')} ${version}`;
  const gapCmd = `${slash('phase')} --insert`;
  const toAudit = (extra: Partial<MilestoneNextStepResult>): MilestoneNextStepResult => ({
    ok: true,
    version,
    route: MILESTONE_NEXT_ROUTE.AUDIT,
    next_command: auditCmd,
    next_action: `Run the milestone audit for ${version} before closing it.`,
    audit_status: null,
    ...extra,
  });

  try {
    const paths = planningPaths(ctx);
    const auditPath = path.join(paths.planning, auditFileName(version));
    let content: string;
    try {
      content = fsImpl.readFileSync(auditPath, 'utf-8');
    } catch (err) {
      if (isNotFound(err)) return toAudit({ audit_reason: 'missing' });
      throw err;
    }

    const fm = extractFrontmatter(content) as Record<string, unknown>;
    const rawStatus = typeof fm['status'] === 'string' ? fm['status'].trim().toLowerCase() : '';
    const status = rawStatus === '' ? null : rawStatus;

    const audited = parseAudited(fm['audited']);
    if (audited === null) return toAudit({ audit_status: status, audit_reason: 'no_audited_timestamp' });
    if (audited.startMs > (deps.clock ?? Date).now()) {
      return toAudit({ audit_status: status, audit_reason: 'future_audited' });
    }

    const phaseEntries = (deps.listPhaseDirs ?? defaultListPhaseDirs)(paths.phases, ctx);
    const newer = newerPhaseArtifact(paths.phases, phaseEntries, audited.startMs, fsImpl);
    if (newer !== null) {
      return toAudit({
        audit_status: status,
        audit_reason: 'stale',
        stale_artifact: newer,
        next_action: `The audit for ${version} predates ${newer}; re-run the milestone audit.`,
      });
    }

    if (status === 'gaps_found') {
      return {
        ok: true,
        version,
        route: MILESTONE_NEXT_ROUTE.GAP_CLOSURE,
        next_command: gapCmd,
        next_action: `The audit for ${version} found gaps; insert closure phases (${gapCmd} <after-phase> "Close gap: ..."), then discuss, plan and execute them.`,
        audit_status: status,
      };
    }
    if (status === 'passed') {
      return {
        ok: true,
        version,
        route: MILESTONE_NEXT_ROUTE.CLOSE,
        next_command: closeCmd,
        next_action: `The audit for ${version} passed; close the milestone.`,
        audit_status: status,
      };
    }
    if (status === 'tech_debt') {
      const all = techDebtItems(content);
      const items = all.slice(0, TECH_DEBT_MAX_ITEMS);
      const omitted = all.length - items.length;
      const more = omitted > 0 ? `; +${omitted} more (see the tech_debt list in ${auditFileName(version)})` : '';
      return {
        ok: true,
        version,
        route: MILESTONE_NEXT_ROUTE.CLOSE,
        next_command: closeCmd,
        next_action:
          `The audit for ${version} found tech debt, no blockers; acknowledge these items, then close the milestone: ` +
          (items.length > 0 ? items.join('; ') + more : `see the tech_debt list in ${auditFileName(version)}`),
        audit_status: status,
        tech_debt_items: items,
        ...(omitted > 0 ? { tech_debt_omitted: omitted } : {}),
      };
    }
    return toAudit({ audit_status: status, audit_reason: 'unknown_status' });
  } catch (err) {
    return toAudit({ ok: false, audit_reason: 'io_error', error: err instanceof Error ? err.message : String(err) });
  }
}

/** `gsd-tools milestone next-step <version>`. */
export function cmdMilestoneNextStep(
  ctx: ProjectContext,
  version: string | undefined,
  raw: boolean,
  deps: MilestoneNextStepDeps = {},
): void {
  requireProjectContext(ctx, 'cmdMilestoneNextStep');
  if (!isSafeMilestoneVersion(version)) {
    error('milestone next-step requires a version (letters, digits, ".", "-", "_"; e.g. v1.2)');
    return;
  }
  const result = milestoneNextStep(ctx, version, deps);
  output(result, raw, result.route);
}

/**
 * Post-planning gap analysis (#2493).
 *
 * Reads REQUIREMENTS.md (planning-root) and CONTEXT.md (per-phase) and compares
 * each REQ-ID and D-ID against the concatenated text of all PLAN.md files in
 * the phase directory. Emits a unified `Source | Item | Status` report.
 *
 * Gated on workflow.post_planning_gaps (default true). When false, returns
 * { enabled: false } and does not scan.
 *
 * Coverage detection uses word-boundary regex matching to avoid false positives
 * (REQ-1 must not match REQ-10).
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/gap-checker.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only strict types are added.
 */

import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
const { output, error, formatDiagnosticToken } = io;
import { escapeRegex } from './pattern.cjs';
import { readTextEvidence, readPlanSetEvidence, evidenceFound, evidenceNone, evidenceFromError } from './gate-evidence.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- config-file-read.cjs is an export= CommonJS module
import configFileReadMod = require('./config-file-read.cjs');
const { readConfigFileBounded, jsonErrorMessage } = configFileReadMod;
import type { Evidence } from './gate-evidence.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const { planningPaths, findContextMdIn } = planningWorkspace;
import { parseDecisions, extractDecisions, citesDecisionId } from './decisions.cjs';
import { iterateBullets } from './markdown-sectionizer.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdMod = require('./phase-id.cjs');
const { scopeToPhase } = phaseIdMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningScopeMod = require('./planning-scope.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6090: cli-surface.cjs is an export= CommonJS module
import cliSurface = require('./cli-surface.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
const { SCOPE } = planningScopeMod;
type Scope = planningScopeMod.Scope;

// ─── Types ────────────────────────────────────────────────────────────────────

interface ReqItem {
  id: string;
  text: string;
}

interface RequirementItem extends ReqItem {
  source: string;
}

type DecisionItem = ReturnType<typeof parseDecisions>[number] & { source: string };

type Item = RequirementItem | DecisionItem;

interface CoverageRow {
  source: string;
  item: string;
  status: string;
}

interface GapCounts {
  total: number;
  covered: number;
  uncovered: number;
}

interface GapResult {
  enabled: boolean;
  rows: CoverageRow[];
  table: string;
  summary: string;
  counts: GapCounts;
  /**
   * #3885 (ADR-3473 §8.5): null when the phase directory is genuinely absent
   * (guarded by `fs.existsSync` before the read, so readdirSync is never even
   * attempted) or was read successfully. A message naming the phase directory
   * when it EXISTS but `readdirSync` failed (EACCES/EIO/...) — never
   * collapsed to the same `[]` an absent directory produces.
   *
   * #4014 (epic #3473 B4): kept additive — `phase_dir_scope` below is the
   * new, typed sibling signal; this field is now derived from it rather than
   * owning its own readdirSync.
   */
  phase_dir_read_error: string | null;
  /** #4014 (epic #3473 B4): the SCOPE this phase dir's listing resolved to —
   * SCOPE.UNREADABLE distinguishes a real read failure from a genuinely
   * empty/absent phase dir (SCOPE.COMPLETE). */
  phase_dir_scope: Scope;
  /**
   * #5170 (ADR-5057 §4): every file or directory the analysis needed that EXISTS but could not be
   * read (EACCES/EISDIR/EIO/encoding, a malformed config). Present only when non-empty, so a run
   * that read everything keeps the pre-existing wire shape. A non-empty list means the table above
   * was computed over evidence the analysis never saw; the gate reports outcome `unreadable`.
   */
  unreadable?: UnreadableRead[];
}

/** A file or directory the analysis needed and could not read (#5170): never an empty slice of the evidence. */
interface UnreadableRead {
  reason: string;
  span: string;
}

interface RunGapAnalysisOptions {
  phaseReqIds?: string | null | undefined;
}

/**
 * Parse REQ-IDs from REQUIREMENTS.md content.
 *
 * Supports both checkbox (`- [ ] **REQ-NN** ...`) and traceability table
 * (`| REQ-NN | ... |`) formats.
 */
function parseRequirements(reqMd: unknown): ReqItem[] {
  if (!reqMd || typeof reqMd !== 'string') return [];
  const out: ReqItem[] = [];
  const seen = new Set<string>();

  // Prefix-agnostic ID format: REQ-01, TST-01, BACK-07, INSP-04, etc.
  const ID_PATTERN = '[A-Z][A-Z0-9]*-[A-Za-z0-9_-]+';
  const idRe = new RegExp(`^(${ID_PATTERN})$`);

  // Checkbox-bullet path: migrate to seam's iterateBullets (checkbox markers).
  // The **ID** is extracted from the bullet text caller-side — the seam provides
  // the raw text; we parse the bold-ID prefix from it here.
  const boldIdRe = new RegExp(`^\\*\\*(${ID_PATTERN})\\*\\*\\s*(.*)$`);
  // The shipped template (gsd-core/templates/requirements.md) writes
  // `- [ ] **AUTH-01**: User can sign up` — a single separator delimiter
  // between the bold ID and the description. Strip AT MOST ONE leading
  // delimiter (plus its surrounding whitespace) before the final `.trim()`,
  // mirroring roadmap-parser.cts's `stripLeadingDelimiter` delimiter set
  // (em dash, en dash, colon, hyphen) — that helper is not exported, and its
  // own `+`-quantified strip removes an entire delimiter RUN, which would
  // also eat a second, meaningful marker (`**X-01**: -- weird` must keep the
  // `--`), so the set is mirrored here with a single-occurrence match instead
  // of reused verbatim.
  const ONE_LEADING_DELIMITER_RE = /^\s*[—–:-]\s*/;
  for (const bullet of iterateBullets(reqMd)) {
    if (bullet.marker !== 'checkbox-unchecked' && bullet.marker !== 'checkbox-checked') continue;
    const m = boldIdRe.exec(bullet.text);
    if (!m) continue;
    const id = m[1];
    if (!idRe.test(id)) continue;
    if (!seen.has(id)) {
      seen.add(id);
      const rawText = m[2] || '';
      out.push({ id, text: rawText.replace(ONE_LEADING_DELIMITER_RE, '').trim() });
    }
  }

  // Pipe-table-row path and separator-row skip stay caller-side
  // (table parsing is out of seam scope per ADR-1372 T3 spec).
  const tableFirstCellRe = new RegExp(`^\\s*\\|\\s*(${ID_PATTERN})\\s*\\|`);
  const separatorRowRe = /^\s*\|[\s:|-]+\|\s*$/;
  const lines = reqMd.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.includes('|')) continue;

    // Skip markdown table separator rows and header rows immediately preceding them.
    if (separatorRowRe.test(line)) continue;
    if (i + 1 < lines.length && separatorRowRe.test(lines[i + 1])) continue;

    const tm = tableFirstCellRe.exec(line);
    if (!tm) continue;
    const id = tm[1];
    if (!seen.has(id)) {
      seen.add(id);
      out.push({ id, text: '' });
    }
  }

  return out;
}

function detectCoverage(items: Item[], planText: string): CoverageRow[] {
  // #6700: CONTEXT.md decisions follow the gates' lettered-citation rule (D-08a cites D-08 unless D-08a is declared).
  const declaredDecisionIds = items.filter(it => it.source === 'CONTEXT.md').map(it => it.id);
  return items.map(it => {
    const re = new RegExp('\\b' + escapeRegex(it.id) + '\\b');
    const covered = it.source === 'CONTEXT.md'
      ? citesDecisionId(planText, it.id, declaredDecisionIds)
      : re.test(planText);
    return {
      source: it.source,
      item: it.id,
      status: covered ? 'Covered' : 'Not covered',
    };
  });
}

function naturalKey(s: unknown): string {
  return String(s).replace(/(\d+)/g, (_, n: string) => n.padStart(8, '0'));
}

function sortRows(rows: CoverageRow[]): CoverageRow[] {
  const sourceOrder: Record<string, number> = { 'REQUIREMENTS.md': 0, 'CONTEXT.md': 1 };
  return rows.slice().sort((a, b) => {
    const so = (sourceOrder[a.source] ?? 99) - (sourceOrder[b.source] ?? 99);
    if (so !== 0) return so;
    return naturalKey(a.item).localeCompare(naturalKey(b.item));
  });
}

function formatGapTable(rows: CoverageRow[]): string {
  if (rows.length === 0) {
    return '## Post-Planning Gap Analysis\n\nNo requirements or decisions to check.\n';
  }
  const header = '| Source | Item | Status |\n|--------|------|--------|';
  const body = rows.map(r => {
    const tick = r.status === 'Covered' ? '✓ Covered'
      : r.status === 'Missing from REQUIREMENTS.md' ? '⚠ Missing from REQUIREMENTS.md'
      : '✗ Not covered';
    return `| ${r.source} | ${r.item} | ${tick} |`;
  }).join('\n');
  return `## Post-Planning Gap Analysis\n\n${header}\n${body}\n`;
}

function parseJsonEvidence(text: string, span: string): Evidence<unknown> {
  try {
    return evidenceFound(JSON.parse(text) as unknown);
  } catch (err) {
    // #7417: the text is a config file, and the parser's message quotes it.
    return evidenceFromError<unknown>(new Error(jsonErrorMessage(err, 'file')), span);
  }
}

/**
 * Is the gap analysis enabled? An ABSENT config means the default (enabled). A config that exists
 * but cannot be read or parsed also runs the analysis (the conservative direction: the check is not
 * silently switched off), and is reported in `unreadable` so the verdict is never a clean pass
 * (#5170, ADR-5057 §4).
 */
function readGate(ctx: ProjectContext): { enabled: boolean; unreadable: UnreadableRead[] } {
  const cfgPath = planningWorkspace.projectConfigPath(ctx);
  // Bounded read (#5759): a FIFO/device/oversized config is `unreadable` (reported), never waited on.
  let text: Evidence<string>;
  try {
    const raw = readConfigFileBounded(cfgPath);
    text = raw === null ? evidenceNone<string>() : evidenceFound(raw);
  } catch (err) {
    text = evidenceFromError<string>(err, cfgPath);
  }
  if (text.kind === 'none') return { enabled: true, unreadable: [] };
  if (text.kind === 'unreadable') return { enabled: true, unreadable: [{ reason: text.reason, span: cfgPath }] };
  const parsed = parseJsonEvidence(text.value, cfgPath);
  if (parsed.kind === 'unreadable') return { enabled: true, unreadable: [{ reason: parsed.reason, span: cfgPath }] };
  if (parsed.kind === 'found') {
    const raw = parsed.value;
    if (raw && typeof raw === 'object' && 'workflow' in raw) {
      const wf = (raw as Record<string, unknown>)['workflow'];
      if (wf && typeof wf === 'object' && 'post_planning_gaps' in wf) {
        const val = (wf as Record<string, unknown>)['post_planning_gaps'];
        if (typeof val === 'boolean') return { enabled: val, unreadable: [] };
      }
    }
  }
  return { enabled: true, unreadable: [] };
}

/**
 * Same-prefix ascending numeric range, e.g. `SEL-01..SEL-03`. Both sides must
 * share an identical prefix and a numeric suffix. Captures are:
 *   1 low prefix, 2 low digits, 3 high prefix (compared to group 1 for equality), 4 high digits.
 */
const PHASE_REQ_RANGE_RE = /^(.+-)(\d+)\.\.(.+-)(\d+)$/;

/**
 * Maximum number of IDs a single range token may expand to. A range whose span
 * exceeds this cap stays literal (fail-closed) rather than expanding, guarding
 * against pathological input like `X-1..X-100000` ballooning the comparison set.
 */
const MAX_PHASE_REQ_RANGE = 1000;

/**
 * Shape filter applied to `--phase-req-ids` tokens AFTER range expansion
 * (#3189). ROADMAP `**Requirements:**` lines routinely carry prose trailing
 * the real ID list — locked-decision annotations, ambiguity scores,
 * prohibitions, dates — and the function's own contract says callers may pass
 * that roadmap value through verbatim. Without a shape filter every prose word
 * survives the whitespace split and is reported as an individually-missing
 * requirement, drowning the real coverage signal.
 *
 * The filter is intentionally wider than `ID_PATTERN` (which mandates a hyphen
 * and so would reject the hyphen-less `R1`..`R8` family real roadmaps use).
 * Three load-bearing details (#3189):
 *
 *   1. The digit lookahead `(?=.*\d)` matters. Without it ALL-CAPS prose tokens
 *      that appear in annotations (`LOCKED`, `TBD`-as-prose, `NONE`-as-prose)
 *      would pass and still reach the report as fake IDs. Every real
 *      requirement ID carries a digit (`R1`, `SEL-01`, `P1-P3`).
 *   2. It MUST run after `expandPhaseReqIdToken`. Filtering before would
 *      discard the range tokens themselves (`SEL-01..SEL-03` matches no
 *      single-ID shape), silently undoing the #1269 / #1419 range expansion.
 *   3. It is NOT reusable as `ID_PATTERN`. `ID_PATTERN` mandates a hyphen,
 *      so it rejects `R1`..`R8` and would leave only range-shaped tokens
 *      standing — a silently-empty report, which is worse.
 *
 * Accepts both hyphen-less digit-bearing IDs (`R1`, `R8`) and prefix-hyphen
 * IDs (`REQ-01`, `SEL-01`, `BACK-07`), including multi-segment prefixes
 * (`REQ2-01`). Rejects prose (`LOCKED`), punctuation (`—`, `##`, `+`),
 * dates, version-likes (`0.12;`), backtick fragments, and any token still
 * containing `.` (so invalid range tokens returned literal by
 * `expandPhaseReqIdToken` are dropped rather than surfaced as fake IDs).
 */
const PHASE_REQ_ID_SHAPE_RE = /^(?=.*\d)[A-Z][A-Z0-9]*(?:[-_][A-Za-z0-9]+)*$/;

/**
 * Expand a single `--phase-req-ids` token in place. If it is a valid ascending
 * same-prefix numeric range (`<PREFIX>-NN..<PREFIX>-MM`, identical prefix both
 * sides, numeric NN ≤ MM), return the individual IDs `<PREFIX>-NN … <PREFIX>-MM`
 * preserving the bounds' zero-pad width. Anything that does NOT cleanly match a
 * valid range stays literal (fail-closed) — returned as a single-element array.
 *
 * The two numeric bounds must share the same digit width; a range with
 * differing widths (e.g. `SEL-9..SEL-11`) is ambiguous (padding to the wider
 * width could invent IDs like `SEL-09` that never appear unpadded in
 * REQUIREMENTS) and is left literal. A range spanning more than
 * MAX_PHASE_REQ_RANGE IDs also stays literal.
 */
function expandPhaseReqIdToken(token: string): string[] {
  const m = PHASE_REQ_RANGE_RE.exec(token);
  if (!m) return [token];
  const [, prefixLow, lowDigits, prefixHigh, highDigits] = m;
  // Fail closed unless the prefixes are identical.
  if (prefixLow !== prefixHigh) return [token];
  // Fail closed unless the bounds share an identical digit width. Differing
  // widths are ambiguous: padding to the wider width could invent IDs that
  // never appear unpadded in REQUIREMENTS.
  if (lowDigits.length !== highDigits.length) return [token];
  const low = Number(lowDigits);
  const high = Number(highDigits);
  // Fail closed on descending ranges (NN > MM). NN == MM is a valid single-element range.
  if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) return [token];
  // Fail closed (DoS guard) on ranges spanning more than the cap.
  if (high - low + 1 > MAX_PHASE_REQ_RANGE) return [token];
  // Preserve the bounds' (shared) zero-pad width.
  const width = lowDigits.length;
  const out: string[] = [];
  for (let n = low; n <= high; n++) {
    out.push(`${prefixLow}${String(n).padStart(width, '0')}`);
  }
  return out;
}

/**
 * Normalize a raw `--phase-req-ids` argument into the scoping signal used by
 * runGapAnalysis (#447). Mirrors §13's null/TBD skip semantics.
 *
 *   undefined                  → flag absent: compare the whole REQUIREMENTS.md (back-compat)
 *   null | '' | TBD            → no requirements mapped to this phase: skip the comparison
 *   "REQ-01,REQ-02"            → restrict the comparison to these IDs
 *   "SEL-01..SEL-03"           → range form: expands in place to SEL-01, SEL-02, SEL-03 (#1269)
 *
 * Range form (#1269): a list element of the shape `<PREFIX>-NN..<PREFIX>-MM`
 * (identical prefix both sides, identical bound digit width, ascending numeric
 * NN ≤ MM) is expanded in place to the individual IDs, preserving the bounds'
 * zero-pad width; mixed lists expand in input order. Any element that does not
 * cleanly match a valid ascending same-prefix numeric range (mismatched
 * prefix, differing bound width, descending, non-numeric, missing bound, or
 * spanning more than MAX_PHASE_REQ_RANGE IDs) stays literal — no partial
 * expansion, no guessing.
 *
 * ID-shape filter (#3189): STRICTLY AFTER range expansion, every token is
 * filtered through `PHASE_REQ_ID_SHAPE_RE`. ROADMAP `**Requirements:**` lines
 * routinely carry prose trailing the real ID list (locked-decision annotations,
 * ambiguity scores, prohibitions, dates); without the filter every prose word
 * would be reported as an individually-missing requirement. Tokens that cannot
 * be requirement IDs (prose, punctuation, dates, invalid range tokens left
 * literal by `expandPhaseReqIdToken`) are dropped; an input whose every token
 * is dropped collapses to `null` (skip semantics).
 *
 * Tolerates JSON-array-ish input (`["REQ-01","REQ-02"]`) since callers may pass
 * the roadmap value through verbatim.
 */
function normalizePhaseReqIds(rawVal: unknown): string[] | null | undefined {
  if (rawVal === undefined) return undefined;
  if (rawVal === null) return null;
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  const v = String(rawVal).replace(/["'[\]()]/g, '').trim();
  if (v === '' || /^(null|tbd|none)$/i.test(v)) return null;
  // Tolerate comma-, space-, or newline-separated lists (callers may pass the
  // roadmap value verbatim, whose serialization is not guaranteed).
  const ids = v.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  // Expand range tokens (#1269) per-token AFTER the split, preserving input order.
  const expanded = ids.flatMap(expandPhaseReqIdToken);
  // #3189: drop tokens that cannot be requirement IDs (prose, punctuation,
  // dates, invalid range tokens left literal by expandPhaseReqIdToken). MUST
  // run after expand so valid ranges still expand (filtering before would
  // discard `SEL-01..SEL-03` itself, undoing #1269 / #1419).
  const filtered = expanded.filter(t => PHASE_REQ_ID_SHAPE_RE.test(t));
  return filtered.length === 0 ? null : filtered;
}

function runGapAnalysis(ctx: ProjectContext, phaseDir: string, options: RunGapAnalysisOptions = {}): GapResult {
  requireProjectContext(ctx, 'runGapAnalysis');
  const cwd = ctx.projectRoot;
  const phaseReqIds = normalizePhaseReqIds(options.phaseReqIds);
  const gate = readGate(ctx);
  const unreadable: UnreadableRead[] = [...gate.unreadable];
  const unreadableField = (): { unreadable?: UnreadableRead[] } => (unreadable.length > 0 ? { unreadable } : {});
  if (!gate.enabled) {
    return {
      enabled: false,
      rows: [],
      table: '',
      summary: 'workflow.post_planning_gaps disabled — skipping post-planning gap analysis',
      counts: { total: 0, covered: 0, uncovered: 0 },
      phase_dir_read_error: null,
      phase_dir_scope: SCOPE.COMPLETE,
    };
  }

  const absPhaseDir = path.isAbsolute(phaseDir) ? phaseDir : path.join(cwd, phaseDir);

  const reqPath = planningPaths(ctx).requirements;
  // An absent REQUIREMENTS.md has no requirements; one that exists but cannot be read is `unreadable`
  // (a thrown read used to crash, and `existsSync` said "absent" for an EACCES on a parent).
  const reqRead = readTextEvidence(reqPath);
  if (reqRead.kind === 'unreadable') unreadable.push({ reason: reqRead.reason, span: reqPath });
  const reqMd = reqRead.kind === 'found' ? reqRead.value : '';
  let reqItems: RequirementItem[] = parseRequirements(reqMd).map(r => ({ ...r, source: 'REQUIREMENTS.md' }));

  // Scope the requirements comparison to the phase's mapped REQ-IDs (#447).
  // A phase that maps no requirements (phase_req_ids null/TBD) must not report
  // every unrelated project REQ-ID as a gap — mirror §13's skip behavior.
  // CONTEXT.md decisions (below) are always in scope regardless.
  let ghostReqIds: string[] = [];
  if (phaseReqIds === null) {
    reqItems = [];
  } else if (Array.isArray(phaseReqIds)) {
    const wanted = new Set(phaseReqIds);
    const foundIds = new Set(reqItems.map(r => r.id));
    reqItems = reqItems.filter(r => wanted.has(r.id));
    // An unreadable REQUIREMENTS.md registers nothing, so "missing from REQUIREMENTS.md" would be a
    // false claim about every ID; the unreadable read is reported instead.
    ghostReqIds = reqRead.kind === 'unreadable' ? [] : phaseReqIds.filter(id => !foundIds.has(id));
  }

  // Read the phase directory once; reuse the listing for both context detection
  // and plan-file enumeration (avoids redundant readdirSync calls).
  //
  // #4014 (epic #3473 B4): findContextMdIn's directory-string form now owns
  // the listing + ENOENT-vs-other discrimination, retiring the local
  // existsSync-guarded readdirSync try/catch — ENOENT (genuinely absent)
  // and a successful-but-empty read both resolve to SCOPE.COMPLETE with an
  // empty listing, exactly like the existsSync guard's short-circuit did.
  const { files: phaseDirFiles, scope: phaseDirScope } = findContextMdIn(absPhaseDir);
  // #3885 (ADR-3473 §8.5): `phaseDirReadError` stays additive for the
  // shipped `phase_dir_read_error` JSON field — derived from `phaseDirScope`
  // rather than from its own caught error, since findContextMdIn's
  // directory-string form reports SCOPE, not the raw errno message.
  const phaseDirReadError = phaseDirScope === SCOPE.UNREADABLE
    ? `Could not read phase directory ${formatDiagnosticToken(absPhaseDir)}`
    : null;
  if (phaseDirScope === SCOPE.UNREADABLE) unreadable.push({ reason: 'the directory could not be listed', span: absPhaseDir });

  // #3511-class: scope the raw listing to this phase dir before the
  // phase-numbered -CONTEXT.md predicate. `phaseDirFiles` itself stays raw —
  // it is also reused below only as a `.length > 0` guard ahead of
  // scanPhasePlans's own plan-sequence-numbered enumeration, a different
  // grammar that must not be scoped by phase number.
  const scopedPhaseDirFiles = scopeToPhase(phaseDirFiles, path.basename(absPhaseDir));
  const ctxFile = findContextMdIn(scopedPhaseDirFiles);
  const ctxPath = ctxFile ? path.join(absPhaseDir, ctxFile) : null;
  const ctxRead = ctxPath ? readTextEvidence(ctxPath) : null;
  if (ctxPath && ctxRead && ctxRead.kind === 'unreadable') unreadable.push({ reason: ctxRead.reason, span: ctxPath });
  const ctxMd = ctxRead && ctxRead.kind === 'found' ? ctxRead.value : '';

  // Use extractDecisions so gap-checker can distinguish could-not-parse from none-present.
  const ctxExtraction = extractDecisions(ctxMd);
  // #6701: the same `trackable` predicate the decision-coverage gate uses (informational, folded, deferred,
  // Claude's Discretion are never reported as uncovered).
  const dItems: DecisionItem[] = ctxExtraction.decisions.filter(d => d.trackable).map(d => ({ ...d, source: 'CONTEXT.md' }));

  const items: Item[] = [...reqItems, ...dItems];

  let planText = '';
  if (phaseDirFiles.length > 0) {
    // #3183 (lint-plan-count-drift): source the live plan-file list from
    // the single owner (scanPhasePlans) instead of a local `-PLAN\.md$`
    // filter on the already-read listing — picks up bare PLAN.md, nested
    // plans/, and excludes superseded plans, none of which the prior
    // root-only exact-suffix filter did.
    // #5170: a scan that did not see every plan (an existing nested plans/ that could not be read,
    // SCOPE.TRUNCATED) is `unreadable`, never a short plan set that reports the missing plans' IDs
    // as "Not covered".
    const planSet = readPlanSetEvidence(absPhaseDir);
    if (planSet.kind === 'unreadable') {
      unreadable.push({ reason: planSet.reason, span: planSet.span ?? absPhaseDir });
    } else {
      planText = planSet.value.map(f => {
        const planPath = path.join(absPhaseDir, f);
        const plan = readTextEvidence(planPath);
        // A plan that exists but cannot be read is `unreadable`, never an empty slice of the text the
        // coverage is detected in (it would report every ID it holds as "Not covered").
        if (plan.kind === 'unreadable') unreadable.push({ reason: plan.reason, span: planPath });
        return plan.kind === 'found' ? plan.value : '';
      }).join('\n');
    }
  }

  // FIX D (#1365): surface decision could-not-parse independently of whether
  // requirements items exist. Without this, a could-not-parse on decisions is
  // silently masked whenever REQUIREMENTS.md has ≥1 item — the mismatch must
  // appear in the report regardless of the requirements row count.
  if (ctxExtraction.outcome === 'could-not-parse') {
    const mismatchMsg = '## Post-Planning Gap Analysis\n\nextracted 0 of N — possible format mismatch in CONTEXT.md decisions block.\n';
    // If there are also requirement items, include them in the return with the
    // mismatch summary appended, so the caller still sees requirement coverage.
    // #2334 HIGH 1: gate on `ghostReqIds.length > 0` too — identical defect to
    // the one fixed at #2316-6b (~34 lines below, at the `items.length === 0`
    // early return): a phase whose EVERY cited REQ-ID is unregistered has
    // `items.length === 0` (all its requirement items were filtered out at
    // ~line 297) but still has real ghost rows to report. Without this guard,
    // a single malformed `<decisions>` line in CONTEXT.md made an all-ghost
    // phase's ghost rows silently vanish (this could-not-parse branch fell
    // through to the bare `mismatchMsg`-only return below, dropping ghost
    // rows that the general path further down correctly surfaces).
    if (items.length > 0 || ghostReqIds.length > 0) {
      const rows = sortRows([
        ...detectCoverage(items, planText),
        ...ghostReqIds.map(id => ({ source: 'REQUIREMENTS.md', item: id, status: 'Missing from REQUIREMENTS.md' })),
      ]);
      const covered = rows.filter(r => r.status === 'Covered').length;
      const uncovered = rows.length - covered;
      const coverageSummary = uncovered === 0
        ? `✓ All ${rows.length} items covered by plans`
        : `⚠ ${uncovered} of ${rows.length} items not covered by any plan`;
      return {
        enabled: true,
        rows,
        table: formatGapTable(rows) + '\n' + coverageSummary + '\n\n' + mismatchMsg,
        summary: coverageSummary + '; extracted 0 of N — possible format mismatch',
        counts: { total: rows.length, covered, uncovered },
        phase_dir_read_error: phaseDirReadError,
        phase_dir_scope: phaseDirScope,
        ...unreadableField(),
      };
    }
    return {
      enabled: true,
      rows: [],
      table: mismatchMsg,
      summary: 'extracted 0 of N — possible format mismatch',
      counts: { total: 0, covered: 0, uncovered: 0 },
      phase_dir_read_error: phaseDirReadError,
      phase_dir_scope: phaseDirScope,
      ...unreadableField(),
    };
  }

  // #1365: if no items at all, surface a clean no-check message.
  // #2316-6b: this must NOT fire when `ghostReqIds` is non-empty — a phase
  // whose EVERY cited REQ-ID is unregistered has `items.length === 0` (all
  // its requirement items were filtered out at ~line 297) but still has real
  // ghost rows to report below. Without this guard, an all-orphan phase
  // reported LESS than a partially-orphan one (which falls through to the
  // general path further down and correctly surfaces its ghost rows).
  if (items.length === 0 && ghostReqIds.length === 0) {
    return {
      enabled: true,
      rows: [],
      table: '## Post-Planning Gap Analysis\n\nNo requirements or decisions to check.\n',
      summary: 'no requirements or decisions to check',
      counts: { total: 0, covered: 0, uncovered: 0 },
      phase_dir_read_error: phaseDirReadError,
      phase_dir_scope: phaseDirScope,
      ...unreadableField(),
    };
  }

  const rows = sortRows([
    ...detectCoverage(items, planText),
    ...ghostReqIds.map(id => ({ source: 'REQUIREMENTS.md', item: id, status: 'Missing from REQUIREMENTS.md' })),
  ]);
  const covered = rows.filter(r => r.status === 'Covered').length;
  const uncovered = rows.length - covered;

  const summary = uncovered === 0
    ? `✓ All ${rows.length} items covered by plans`
    : `⚠ ${uncovered} of ${rows.length} items not covered by any plan`;

  return {
    enabled: true,
    rows,
    table: formatGapTable(rows) + '\n' + summary + '\n',
    summary,
    counts: { total: rows.length, covered, uncovered },
    phase_dir_read_error: phaseDirReadError,
    phase_dir_scope: phaseDirScope,
    ...unreadableField(),
  };
}

function cmdGapAnalysis(ctx: ProjectContext, args: string[], raw: boolean): void {
  requireProjectContext(ctx, 'cmdGapAnalysis');
  const { flags } = cliSurface.readVerbArgs(['gap-analysis', ...args], 'gap-analysis', error, 1);
  const phaseDir = flags['phase-dir'] as string;
  if (!phaseDir) {
    error('Usage: gap-analysis --phase-dir <path-to-phase-directory>');
  }

  // Optional --phase-req-ids scopes the requirements comparison (#447).
  // Absent → compare the whole REQUIREMENTS.md (back-compat).
  const phaseReqIds = (flags['phase-req-ids'] as string | null) ?? undefined;

  const result = runGapAnalysis(ctx, phaseDir, { phaseReqIds });
  output(result, raw, result.table || result.summary);
}

export = {
  parseRequirements,
  detectCoverage,
  formatGapTable,
  sortRows,
  normalizePhaseReqIds,
  runGapAnalysis,
  cmdGapAnalysis,
};

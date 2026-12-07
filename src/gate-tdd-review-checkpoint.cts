/**
 * `check tdd-review-checkpoint` as a gate module (#5139, epic #5056, ADR-5057 §4 first bullet): it
 * returns a `GateResult`; the command router formats it. Imports no io module and performs no
 * direct console/stdout/stderr write (ESLint-enforced).
 *
 * End-of-phase advisory check: scans `type: tdd` plans for RED/GREEN/REFACTOR gate-sequence
 * compliance (`test(<plan>):` / `feat(<plan>):` or `fix(<plan>):` / `refactor(<plan>):` commits) and builds a review
 * table. `passed` is always true (advisory — never truly blocks); `block` is `violations > 0` so
 * the host loop can read one uniform field.
 *
 * `type: tdd` is detected by the Frontmatter Module's `frontmatterKeyHasValue` (the old
 * `^type:\s*tdd\s*$` multiline test over the fence owner's block, key and value escaped).
 *
 * A plan's commits come from the evaluation-scope resolver (#5164, ADR-5057 §4): the commits
 * reachable from HEAD whose SUBJECT is `<type>(<phase>-<plan>):`, anchored and zero-padding
 * tolerant. A plan id that is not `<phase>-<plan>` (a plan named `.*-PLAN.md`) matches nothing,
 * and a git failure is "no commits" exactly as before.
 *
 * Cross-plan GREEN (#4867): a gap closure is planned as a RED-only probe plan plus the plan that
 * `depends_on` it and carries the fix. A `type: tdd` plan with its own RED but no GREEN is credited
 * with a `feat(...)` or `fix(...)` commit under any plan that lists it in `depends_on`, directly or through a
 * chain; the row carries `greenFrom` and the report names the supplier. Its own RED is still
 * required, and a plan nothing depends on is scored on its own commits alone.
 *
 * Argv: `<phase>` and an optional `--record` (#5354), which WRITES `TDD-REVIEW-SEAL.json` (I/O in `gate-tdd-review-seal`).
 */

import path from 'node:path';
import { parseNamedArgs } from './command-arg-projection.cjs';
import { specFor } from './cli-surface.cjs';
import { gateVerdict, gateUnreadable, gateUsageFailure, isGateUsageFailure, GATE_FAILURE_CODE } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import { resolvePhaseDir, resolveContainedPath } from './gate-phase-context.cjs';
import { readDirEvidence, readPlanSetEvidence, readTextEvidence, evidenceNone } from './gate-evidence.cjs';
import { resolveEvaluationScope, commitIsAncestor, commitHistoryComplete, peeledObject } from './gate-evaluation-scope.cjs';
import { SEAL_FILE, readSeal, writeSeal, planDigest, sealCredit, isSealPair, keptSeal, summaryCommitsAllUnreachable, type SealEntry, type SealPlans } from './gate-tdd-review-seal.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module (#5354)
import frontmatterMod = require('./frontmatter.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
const { frontmatterKeyHasValue, extractFrontmatter, rawFrontmatterMapping } = frontmatterMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- config-file-read.cjs is an export= CommonJS module (#5354)
import configFileReadMod = require('./config-file-read.cjs');
const { printablePath } = configFileReadMod;

interface TddPlanRowBase {
  planId: string;
  red: boolean;
  green: boolean;
  refactor: boolean;
  /** Plans whose `feat(...)` or `fix(...)` commit supplied this plan's GREEN through `depends_on` (#4867). */
  greenFrom?: string[];
  /** Only set on a FAIL row released by a recorded, attributed acceptance in the phase's TDD-DEVIATIONS.md (#6451). */
  deviationAccepted?: true;
  /** Evidence this row could not use, named with the reason (ADR-3473 §4). */
  discarded?: { input: typeof TDD_DISCARDED[keyof typeof TDD_DISCARDED]; why: string }[];
}

export const TDD_ROW_STATUS = Object.freeze({ PASS: 'Pass', FAIL: 'FAIL', NOT_EVALUABLE: 'NotEvaluable' } as const);

export const TDD_DISCARDED = Object.freeze({ SEAL_ENTRY: 'seal_entry', SUMMARY: 'summary', SEAL_PAIR: 'seal_pair' } as const);
/** A `NotEvaluable` row always says why (#5354); `reason` on a FAIL row is set only on an order violation (#5275), a missing commit is told by `missing`. */
type TddRowVerdict =
  | { status: typeof TDD_ROW_STATUS.NOT_EVALUABLE; missing: string[]; reason: NotEvaluableReason }
  | { status: typeof TDD_ROW_STATUS.PASS; missing: string[] }
  | { status: typeof TDD_ROW_STATUS.FAIL; missing: string[]; reason?: typeof TDD_ROW_REASON.GREEN_BEFORE_RED };
type TddPlanRow = TddPlanRowBase & TddRowVerdict;

export const TDD_ROW_REASON = Object.freeze({
  GREEN_BEFORE_RED: 'green_before_red',
  /** NotEvaluable: a sealed plan, but a shallow clone lacks the sealed commits (#5354). */
  SEALED_SHALLOW_HISTORY: 'sealed_shallow_history',
  /** NotEvaluable: no seal entry, and every SUMMARY task commit is unreachable (#5354). */
  UNSEALED_SUMMARY_UNREACHABLE: 'unsealed_summary_unreachable',
} as const);
type NotEvaluableReason = typeof TDD_ROW_REASON.SEALED_SHALLOW_HISTORY | typeof TDD_ROW_REASON.UNSEALED_SUMMARY_UNREACHABLE;

/** The `Plan {id} not evaluable: {why}` text of each `NotEvaluable` reason; one entry per reason keeps the report and its test on one typed surface. */
export const TDD_NOT_EVALUABLE_WHY: Readonly<Record<NotEvaluableReason, string>> = Object.freeze({
  [TDD_ROW_REASON.SEALED_SHALLOW_HISTORY]: 'its sealed commits cannot be verified because the history is incomplete (shallow clone or git unavailable); fetch full history. Not counted as a violation.',
  [TDD_ROW_REASON.UNSEALED_SUMMARY_UNREACHABLE]: `its SUMMARY task commits are unreachable and no ${SEAL_FILE} entry exists (squashed?); not counted as a violation.`,
});

/**
 * True when the plan's frontmatter declares `type: tdd` (CRLF included, #2449). The block is the
 * one fence owner's, read as RAW text — not through the YAML parser — so a block the parser refuses
 * (a `--- x` line before `type:`) still classifies, exactly as under the old `^type:\s*tdd\s*$`
 * multiline regex, whose edge behaviour (a duplicate `type:` key, a value on the next line,
 * `type : tdd` NOT matching, `type: "tdd"` / `type: tdd # note` NOT matching) is preserved.
 */
function isTddPlan(content: string): boolean {
  return frontmatterKeyHasValue(content, 'type', 'tdd');
}

/** A `depends_on` token as a plan id: `01.1-20`, `01.1-20-PLAN` and `01.1-20-PLAN.md` all name plan `01.1-20`. */
function toPlanId(token: string): string {
  return token.trim().replace(/-PLAN(?:\.md)?$/i, '');
}

/**
 * The plan ids a plan lists in `depends_on` (#4867). A plan whose frontmatter does not parse, or has
 * no `depends_on`, depends on nothing: the pairing below only ever ADDS credit, so an unreadable
 * link can never turn a failing plan into a passing one.
 */
function dependsOnOf(content: string): string[] {
  // `extractFrontmatter` does not throw: an unparseable block is an empty result, so `depends_on` is absent.
  const value: unknown = extractFrontmatter(content)['depends_on'];
  const tokens = Array.isArray(value) ? value.map(String) : typeof value === 'string' ? value.split(',') : [];
  return tokens.map(toPlanId).filter((id) => id !== '');
}

/** Every plan that depends on `planId`, directly or through a chain (#4867); a cycle is walked once. */
function transitiveDependents(planId: string, dependents: ReadonlyMap<string, readonly string[]>): string[] {
  const seen = new Set<string>();
  const queue = [planId];
  while (queue.length > 0) {
    for (const next of dependents.get(queue.shift() as string) ?? []) {
      if (next !== planId && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return [...seen].sort();
}

interface PlanCommit {
  sha: string;
  kind: string;
}

/**
 * The plan's own commits (`test`, `feat`, `refactor`, …) — those that touched at least one path
 * (`pathspecs: ['.']`, as the old `git log -- .` lookup did) — with the sha the ordering check needs.
 * An unresolvable scope (git unavailable, an id that is not `<phase>-<plan>`) is "no commits".
 */
function planCommits(ctx: ProjectContext, planId: string): PlanCommit[] {
  const scope = resolveEvaluationScope(ctx, { kind: 'plan', planId }, { pathspecs: ['.'], commitsOnly: true });
  const commits: PlanCommit[] = [];
  for (const commit of scope.commits) {
    const kind = /^([a-z]+)\(/.exec(commit.subject)?.[1];
    if (kind) commits.push({ sha: commit.sha, kind });
  }
  return commits;
}

const shasOfKind = (commits: readonly PlanCommit[], kind: string): string[] =>
  commits.filter((c) => c.kind === kind).map((c) => c.sha);

/**
 * The first RED and GREEN pair in which the GREEN descends from the RED (#5275). Decided by ancestry only — never log
 * position or commit date — so a history merged from worktree branches is judged by what each commit descends from.
 * The pair as soon as one is in order (`--record` seals exactly that pair); `null` when git could not answer for a pair and
 * none was in order (an environment fault is not a violation, so the caller keeps the credit); else `false`.
 */
function orderedPair(ctx: ProjectContext, reds: readonly string[], greens: readonly string[]): LiveEvidence | null | false {
  let unanswered = false;
  for (const red of reds) {
    for (const green of greens) {
      const redIsAncestor = commitIsAncestor(ctx, red, green);
      if (redIsAncestor === true) return { red, green };
      if (redIsAncestor === null) unanswered = true;
    }
  }
  return unanswered ? null : false;
}

/** GREEN is a `feat` or a `fix` commit (#5274); `refactor`/`chore`/`docs` never satisfy it. */
const GREEN_KINDS: readonly string[] = ['feat', 'fix'];
const greenShas = (commits: readonly PlanCommit[]): string[] =>
  commits.filter((c) => GREEN_KINDS.includes(c.kind)).map((c) => c.sha);

interface UnreadableSource {
  source: string;
  reason: string;
}

/**
 * The verdict when the review could not read a plan or the phase directory. Advisory policy is
 * unchanged (`block: false`); the outcome is `unreadable` (exit UNAVAILABLE) and `passed` is false
 * because nothing was certified.
 */
function unreadableReview(
  phase: string,
  tddPlans: number,
  rawUnreadable: UnreadableSource[],
  reviewed?: { rows: TddPlanRow[]; violations: number; table: string },
): GateResult {
  // A plan name is repo-controlled: print it escaped, in the typed list and in the message alike.
  const unreadable = rawUnreadable.map((u) => ({ source: printablePath(u.source), reason: printablePath(u.reason) }));
  const names = unreadable.map((u) => `${u.source} (${u.reason})`).join(', ');
  // A failed `--record` write comes after the review ran: it keeps the review result and says nothing was sealed.
  const { rows, violations, table } = reviewed ?? { rows: [] as TddPlanRow[], violations: 0, table: '' };
  const message = reviewed
    ? `TDD review could not write: ${names}. Phase ${phase} was reviewed and nothing was sealed.\n\n${table}`
    : `TDD review could not read: ${names}. Phase ${phase} was not reviewed.`;
  return gateUnreadable(false, {
    block: false,
    passed: false,
    tddPlans,
    violations,
    table,
    rows,
    unreadable,
    message,
  });
}

/** The live RED and GREEN of a plan; `--record` adds the tip, tree and plan digest. A credit the seal supplied is a whole `SealEntry`. */
type LiveEvidence = Pick<SealEntry, 'red' | 'green'>;

/** One TDD plan's row, plus the evidence `--record` seals when it passes. */
function planRow(
  ctx: ProjectContext,
  phaseDir: string,
  planPath: string,
  seal: SealPlans,
  dependents: ReadonlyMap<string, string[]>,
  historyComplete: () => boolean,
  record: boolean,
): { row: TddPlanRow; evidence?: LiveEvidence | SealEntry } {
  const planId = path.basename(planPath, '-PLAN.md');
  const commits = planCommits(ctx, planId);
  const reds = shasOfKind(commits, 'test');
  // #5354: the seal stands in once the plan was squashed away (`sealCredit`: its commits exist, are in order and match the tip, the
  // tree and the plan file, and RED is off HEAD). A live `test(<plan>):` commit proves nothing, since a squash may carry that title or
  // be followed by one. A seal that does not check out credits nothing. It credits RED and GREEN together.
  const entry = Object.hasOwn(seal, planId) ? seal[planId] : undefined;
  const credit = sealCredit(ctx, planPath, entry, historyComplete);
  const sealed = credit.kind === 'found' ? credit.value : undefined;
  const red = reds.length > 0 || sealed !== undefined;
  const refactor = commits.some((c) => c.kind === 'refactor');

  // #5275: with a RED present, a GREEN counts only when it descends from a RED. Without one there is
  // nothing to order against and the plan is already missing RED, so a GREEN commit stays credited.
  // One ancestry walk per GREEN list: the verdict and `--record` read the same `pair`.
  const ordering = (greens: readonly string[]): { ok: boolean; pair: LiveEvidence | null | false } => {
    const pair = greens.length > 0 && reds.length > 0 ? orderedPair(ctx, reds, greens) : false;
    return { ok: greens.length > 0 && (reds.length === 0 || pair !== false), pair };
  };

  const ownGreens = greenShas(commits);
  const own = ordering(ownGreens);
  const ownOk = own.ok;

  // #4867: a RED-only probe plan is satisfied by the GREEN of a plan that (transitively) declares
  // `depends_on` it. Only a real `feat(...)` or `fix(...)` commit under such a plan counts, and it must follow the
  // RED too (#5275); the plan's own RED is still required, and a plan nothing depends on is scored
  // on its own commits alone.
  const dependentGreens = ownOk
    ? []
    : transitiveDependents(planId, dependents).map((id) => {
      const greens = greenShas(planCommits(ctx, id));
      return { id, greens, ...ordering(greens) };
    });
  const greenFrom = dependentGreens.filter((d) => d.ok).map((d) => d.id);
  // A sealed GREEN needs no ordering check against a live RED: `sealCredit` already proved the sealed RED precedes the sealed GREEN, which precedes the tip.
  const green = ownOk || greenFrom.length > 0 || sealed !== undefined;
  const anyGreenCommit = ownGreens.length > 0 || dependentGreens.some((d) => d.greens.length > 0) || sealed !== undefined;

  const missing: string[] = [];
  if (!red) missing.push('RED');
  if (!anyGreenCommit) missing.push('GREEN');
  // #5354: credit incomplete and no live plan commit: a plan squashed away. With nothing sealed, its SUMMARY's task commits
  // are all gone. With a complete-looking seal that did not apply, a shallow clone cannot tell (it lacks the sealed commits).
  const sealedPair = entry !== undefined && isSealPair(entry);
  const squashedAway = missing.length > 0 && commits.length === 0;
  const summary = squashedAway && entry === undefined ? summaryCommitsAllUnreachable(ctx, phaseDir, planPath, historyComplete) : undefined;
  const notEvaluableReason: NotEvaluableReason | undefined = !squashedAway ? undefined
    : entry !== undefined
      ? (sealedPair && !historyComplete() ? TDD_ROW_REASON.SEALED_SHALLOW_HISTORY : undefined)
      : (summary?.kind === 'found' && summary.value ? TDD_ROW_REASON.UNSEALED_SUMMARY_UNREACHABLE : undefined);
  // Both commit kinds exist but no GREEN follows a RED: its own reason. A row that fails for a
  // missing commit keeps the exact shape it always had (`missing` already says why).
  const verdict: TddRowVerdict = notEvaluableReason !== undefined ? { status: TDD_ROW_STATUS.NOT_EVALUABLE, missing, reason: notEvaluableReason }
    : missing.length === 0 && green ? { status: TDD_ROW_STATUS.PASS, missing }
      : { status: TDD_ROW_STATUS.FAIL, missing, ...(missing.length === 0 ? { reason: TDD_ROW_REASON.GREEN_BEFORE_RED } : {}) };
  // A credit the seal supplied is written back as the seal has it: a live `test(<plan>):` commit left by the squash is
  // reachable, and sealing it would make the next run read the plan as not squashed and drop the seal's GREEN.
  // It seals a RED and GREEN pair that git confirmed in order, so the seal never holds a pair `sealCredit` would refuse.
  const credited = dependentGreens.find((d) => d.ok && d.pair) ?? dependentGreens.find((d) => d.ok);
  const pair = ownOk ? own.pair : credited ? credited.pair : false;
  const sealEvidence = sealed ?? (pair && isSealPair(pair) ? ((record && keptSeal(ctx, planPath, entry, pair)) || pair) : undefined);

  const discarded: NonNullable<TddPlanRowBase['discarded']> = [];
  if (verdict.status !== TDD_ROW_STATUS.PASS) {
    if (credit.kind === 'unreadable') discarded.push({ input: TDD_DISCARDED.SEAL_ENTRY, why: credit.reason });
    if (summary?.kind === 'unreadable') discarded.push({ input: TDD_DISCARDED.SUMMARY, why: printablePath(`${summary.span ?? 'SUMMARY'}: ${summary.reason}`) });
  } else if (record && !sealEvidence && pair === null) {
    discarded.push({ input: TDD_DISCARDED.SEAL_PAIR, why: 'git could not confirm that GREEN descends from RED, so nothing was sealed' });
  }

  // Key order (status, missing, reason, greenFrom, discarded) is part of the payload contract.
  const head = { planId, red, green, refactor };
  const greenFromKey = greenFrom.length > 0 ? { greenFrom } : {};
  return {
    row: { ...head, ...verdict, ...greenFromKey, ...(discarded.length > 0 ? { discarded } : {}) },
    ...(sealEvidence ? { evidence: sealEvidence } : {}),
  };
}

/** The `unreadable` reason of a `--record` that could not read what it seals. */
export function sealReadFailure(planId: string, why: string): string {
  return `cannot read HEAD, its tree or ${planId} to seal it: ${why}`;
}

export function evaluateTddReviewCheckpoint(input: { ctx: ProjectContext; args: readonly string[] }): GateResult {
  requireProjectContext(input.ctx, 'evaluateTddReviewCheckpoint');
  const ctx = input.ctx;
  const phase = input.args[0] || '';
  if (!phase) {
    return gateUsageFailure(
      GATE_FAILURE_CODE.SDK_MISSING_ARG,
      'tdd.review-checkpoint requires a phase argument: check tdd.review-checkpoint <phase> [--record]',
    );
  }
  // The registry spec counts the verb tokens as positionals, so they prefix the argv. The seam rejects `--record=...` and
  // unknown flags; a flag-like phase fills the positional slot and stays a handler check.
  const parsed = parseNamedArgs(['check', 'tdd-review-checkpoint', ...input.args], specFor('check.tdd-review-checkpoint'));
  if (!parsed.ok || phase.startsWith('-')) {
    return gateUsageFailure(
      GATE_FAILURE_CODE.USAGE,
      `tdd.review-checkpoint ${parsed.ok ? 'takes <phase> first' : parsed.reason}: check tdd.review-checkpoint <phase> [--record]`,
    );
  }

  // #5170 (ADR-5057 §4): an ABSENT phase directory is `none` (no plans, the skip below); anything
  // that exists but cannot be read is `unreadable` and the verdict says so — an unreadable plan is
  // never "not a TDD plan".
  const located = resolvePhaseDir(ctx, phase);
  if (located.kind === 'unreadable') {
    return unreadableReview(phase, 0, [{ source: `phase ${phase}`, reason: located.reason }]);
  }
  const phaseDir = located.kind === 'found' ? located.value : '';

  // Find all PLAN.md files with type: tdd in frontmatter
  const tddPlanFiles: string[] = [];
  // #4867: plan id -> the plans that list it in `depends_on`, over EVERY plan of the phase (a
  // dependent GREEN plan is usually `type: execute`, not `tdd`).
  const dependents = new Map<string, string[]>();
  const unreadable: UnreadableSource[] = [];
  if (phaseDir) {
    const entries = readDirEvidence(phaseDir);
    if (entries.kind === 'unreadable') {
      unreadable.push({ source: phaseDir, reason: entries.reason });
    } else if (entries.kind === 'found') {
      // #3183: canonical plan set (root+nested, superseded-excluded) from the single owner. A scan
      // that did not see every plan (an unreadable nested plans/) is `unreadable`, never a short list.
      const planSet = readPlanSetEvidence(phaseDir);
      if (planSet.kind === 'unreadable') {
        unreadable.push({ source: planSet.span ?? phaseDir, reason: planSet.reason });
      } else {
        for (const file of planSet.value) {
          const planPath = path.join(phaseDir, file);
          const plan = readTextEvidence(planPath);
          if (plan.kind === 'unreadable') unreadable.push({ source: planPath, reason: plan.reason });
          else if (plan.kind === 'found') {
            if (isTddPlan(plan.value)) tddPlanFiles.push(planPath);
            const planId = path.basename(planPath, '-PLAN.md');
            for (const dep of dependsOnOf(plan.value)) dependents.set(dep, [...(dependents.get(dep) ?? []), planId]);
          }
        }
      }
    }
  }
  if (unreadable.length > 0) return unreadableReview(phase, tddPlanFiles.length, unreadable);

  if (tddPlanFiles.length === 0) {
    return gateVerdict('skip', false, {
      // Uniform gate contract: block = violations > 0 (advisory; never truly blocks).
      block: false,
      passed: true,
      tddPlans: 0,
      violations: 0,
      table: '',
      rows: [] as TddPlanRow[],
      message: `No type:tdd plans found in phase ${phase}. TDD review skipped.`,
    });
  }

  // #6451: a recorded, attributed acceptance can release a FAIL row. The record is read
  // through the evidence envelope: ABSENT = today's behavior byte-identical; UNREADABLE or
  // an unparseable frontmatter block = fail-closed `unreadable` verdict (an unreadable
  // acceptance is never an acceptance — #5170); entries lacking a specific reason or an
  // author are NOT acceptances and change nothing (no unrecorded bypass).
  // Keyed by plan id: an acceptance releases that plan's FAIL row whatever its violation shape (the issue
  // words the criterion "for each violating plan"); the entry's violation field is recorded context, not a match key.
  const acceptedDeviations = new Map<string, { reason: string; acceptedBy: string }>();
  if (phaseDir) {
    const recordPath = path.join(phaseDir, 'TDD-DEVIATIONS.md');
    const record = readTextEvidence(recordPath);
    if (record.kind === 'unreadable') {
      return unreadableReview(phase, tddPlanFiles.length, [{ source: recordPath, reason: record.reason }]);
    }
    if (record.kind === 'found') {
      const mapping = rawFrontmatterMapping(record.value);
      if (mapping === null) {
        return unreadableReview(phase, tddPlanFiles.length, [{ source: recordPath, reason: 'unparseable deviation record' }]);
      }
      if (Object.prototype.hasOwnProperty.call(mapping, 'deviations')) {
        const entries = mapping['deviations'];
        if (!Array.isArray(entries)) {
          return unreadableReview(phase, tddPlanFiles.length, [{ source: recordPath, reason: 'deviations is not a list' }]);
        }
        for (const entry of entries) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const e = entry as Record<string, unknown>;
          const plan = typeof e.plan === 'string' ? toPlanId(e.plan) : '';
          const reason = typeof e.reason === 'string' ? e.reason.trim() : '';
          const acceptedBy = typeof e.accepted_by === 'string' ? e.accepted_by.trim() : '';
          if (plan === '' || reason === '' || acceptedBy === '') continue;
          // One acceptance per plan: the first attributed entry wins; later entries for the same plan add nothing.
          if (!acceptedDeviations.has(plan)) acceptedDeviations.set(plan, { reason, acceptedBy });
        }
      }
    }
  }

  // For each TDD plan, extract the plan ID (e.g. "01-02-PLAN.md" → "01-02") and check git log
  const rows: TddPlanRow[] = [];
  // ADR-5057 §4: an unreadable seal is not an absent one; never fold it into "no entry".
  const sealRead = phaseDir ? readSeal(phaseDir) : evidenceNone<SealPlans>();
  if (sealRead.kind === 'unreadable') return unreadableReview(phase, tddPlanFiles.length, [{ source: sealRead.span ?? SEAL_FILE, reason: sealRead.reason }]);
  const seal: SealPlans = sealRead.kind === 'found' ? sealRead.value : {};
  // No prototype: a plan named `__proto__` must be its own key, as the seal read (`Object.hasOwn`) takes it.
  const evidence = Object.create(null) as Record<string, SealEntry>;
  // One shallow-clone probe per run: history completeness is the same for every plan.
  let complete: boolean | undefined;
  const historyComplete = (): boolean => complete ??= commitHistoryComplete(ctx);
  for (const planPath of tddPlanFiles) {
    const { row, evidence: sealEvidence } = planRow(ctx, phaseDir, planPath, seal, dependents, historyComplete, Boolean(parsed.data.record));
    rows.push(row.status === TDD_ROW_STATUS.FAIL && acceptedDeviations.has(row.planId) ? { ...row, deviationAccepted: true as const } : row);
    if (!sealEvidence || !parsed.data.record) continue;
    if ('tip' in sealEvidence) {
      evidence[row.planId] = sealEvidence;
      continue;
    }
    const tip = peeledObject(ctx, 'HEAD', 'commit', sealEvidence.green);
    const tree = tip.kind === 'found' ? peeledObject(ctx, tip.value, 'tree') : tip;
    const plan = planDigest(planPath);
    if (tip.kind !== 'found' || tree.kind !== 'found' || plan.kind !== 'found') {
      const why = [tip, tree, plan].flatMap((e) => (e.kind === 'unreadable' ? [e.reason] : []))[0] ?? 'not found';
      return unreadableReview(phase, tddPlanFiles.length, [{ source: SEAL_FILE, reason: sealReadFailure(row.planId, why) }]);
    }
    evidence[row.planId] = { ...sealEvidence, tip: tip.value, tree: tree.value, plan: plan.value };
  }

  const violations = rows.filter((r) => r.status === TDD_ROW_STATUS.FAIL && !r.deviationAccepted).length;

  // Build review table
  const statusWidth = Math.max(6, ...rows.map(r => r.status.length));
  const tableHeader = `| Plan | RED | GREEN | REFACTOR | ${'Status'.padEnd(statusWidth)} |`;
  const tableDivider = `|------|-----|-------|----------|${'-'.repeat(statusWidth + 2)}|`;
  const tableRows = rows.map(r =>
    `| ${r.planId.padEnd(4)} | ${r.red ? ' ✓ ' : ' ✗ '} | ${r.green ? '  ✓  ' : '  ✗  '} | ${r.refactor ? '   ✓    ' : '   —    '} | ${r.status.padEnd(statusWidth)} |`,
  );

  let table = [
    `### TDD REVIEW — Phase ${phase}`,
    '',
    `TDD Plans: ${tddPlanFiles.length} | Gate violations: ${violations}`,
    '',
    tableHeader,
    tableDivider,
    ...tableRows,
  ].join('\n');

  for (const r of rows.filter(row => row.greenFrom)) {
    table += `\n\nPlan ${r.planId} GREEN is supplied by dependent plan ${(r.greenFrom ?? []).join(', ')}.`;
  }

  const notEvaluable = rows.filter((r): r is Extract<TddPlanRow, { status: typeof TDD_ROW_STATUS.NOT_EVALUABLE }> => r.status === TDD_ROW_STATUS.NOT_EVALUABLE);
  for (const n of notEvaluable) {
    table += `\n\nPlan ${n.planId} not evaluable: ${TDD_NOT_EVALUABLE_WHY[n.reason]}`;
  }
  for (const r of rows) {
    for (const d of r.discarded ?? []) table += `\n\nPlan ${r.planId} ${d.input} not used: ${d.why}.`;
  }

  for (const r of rows.filter((row) => row.deviationAccepted)) {
    const a = acceptedDeviations.get(r.planId);
    if (a) table += `\n\nPlan ${r.planId} FAIL accepted as a recorded deviation (accepted_by ${a.acceptedBy}: "${a.reason}").`;
  }

  if (violations > 0) {
    table += '\n\n⚠ Gate violations are advisory — review before advancing.';
    for (const r of rows.filter((row): row is Extract<TddPlanRow, { status: typeof TDD_ROW_STATUS.FAIL }> => row.status === TDD_ROW_STATUS.FAIL && !row.deviationAccepted)) {
      table += r.reason === TDD_ROW_REASON.GREEN_BEFORE_RED
        ? `\n  Plan ${r.planId} GREEN precedes RED: no ${GREEN_KINDS.map((k) => `${k}(...)`).join(' or ')} commit descends from a test(...) commit.`
        : `\n  Plan ${r.planId} missing: ${r.missing.join(', ')} gate commit(s).`;
      table += `\n  Expected commit pattern: test(${r.planId}): ... → ${GREEN_KINDS.map((k) => `${k}(${r.planId}): ...`).join(' or ')}`;
    }
  }

  // #5354: --record seals every passing plan's evidence so it survives a squash merge.
  if (phaseDir && Object.keys(evidence).length > 0 && parsed.data.record) {
    // The write is the gate's only one: the phase directory must realpath inside the project (or its own `.planning`) first, so a symlinked phase directory cannot redirect it.
    const contained = resolveContainedPath(phaseDir, ctx);
    if (isGateUsageFailure(contained)) {
      return unreadableReview(phase, tddPlanFiles.length, [{ source: SEAL_FILE, reason: contained.failure.message }], { rows, violations, table });
    }
    const written = writeSeal(contained, evidence);
    if (written.kind === 'unreadable') {
      return unreadableReview(phase, tddPlanFiles.length, [{ source: SEAL_FILE, reason: written.reason }], { rows, violations, table });
    }
  }

  // Uniform gate contract: block = violations > 0. The gate is advisory (blocking:false in
  // capability.json), so block:true only surfaces as a warning, never halts. The human-readable
  // report is carried in `message` (and `table`) for the dispatch's advisory branch.
  return gateVerdict(violations > 0 || notEvaluable.length > 0 ? 'advisory' : 'pass', violations > 0, {
    block: violations > 0,
    passed: true,
    tddPlans: tddPlanFiles.length,
    violations,
    table,
    rows,
    message: table,
  });
}

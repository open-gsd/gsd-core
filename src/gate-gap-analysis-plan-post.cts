/**
 * `check gap-analysis-plan-post` as a gate module (#5139, epic #5056, ADR-5057 §4 first bullet):
 * it returns a `GateResult`; the command router formats it. Imports no io module and performs no
 * direct console/stdout/stderr write (ESLint-enforced).
 *
 * Non-blocking advisory check that runs the post-planning gap analysis after all PLAN.md files are
 * generated for a phase. Cross-references every REQ-ID and D-ID from REQUIREMENTS.md and CONTEXT.md
 * against the concatenated text of all *-PLAN.md files, emitting a coverage table.
 *
 * This gate is always advisory (`passed: true`, `block: false`) — it never blocks phase advancement.
 *
 * Argv after the verb: `<phase-dir> [phase-req-ids]`.
 */

import { gateVerdict, gateUnreadable, gateUsageFailure, isGateUsageFailure, GATE_FAILURE_CODE } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import { readGateArgs } from './gate-args.cjs';
import { resolveContainedPath } from './gate-phase-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import gapCheckerModule = require('./gap-checker.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
const { runGapAnalysis } = gapCheckerModule;

export function evaluateGapAnalysisPlanPost(input: { ctx: ProjectContext; args: readonly string[] }): GateResult {
  requireProjectContext(input.ctx, 'evaluateGapAnalysisPlanPost');
  const ctx = input.ctx;
  const read = readGateArgs('gap-analysis-plan-post', input.args);
  if ('failure' in read) return read;
  const phaseDir = read.words[0] || '';
  if (!phaseDir) {
    return gateUsageFailure(
      GATE_FAILURE_CODE.SDK_MISSING_ARG,
      'gap-analysis.plan-post requires a phase-dir argument: check gap-analysis.plan-post <phase-dir> [phase-req-ids]',
    );
  }
  const resolvedPhaseDir = resolveContainedPath(phaseDir, ctx);
  if (isGateUsageFailure(resolvedPhaseDir)) return resolvedPhaseDir;
  const phaseReqIds = read.words[1] ?? undefined;
  const result = runGapAnalysis(ctx, resolvedPhaseDir, { phaseReqIds });
  // Uniform gate contract: block = false (gap-analysis is always advisory, never blocks).
  // `message` carries the human-readable gap analysis report so the dispatch's advisory branch can
  // surface it.
  // #5170 (ADR-5057 §4): a REQUIREMENTS.md, CONTEXT.md, plan, config or phase directory that exists but
  // could not be read means the table was computed over evidence the analysis never saw. The gate
  // stays advisory (`block: false`) but the outcome is `unreadable`: exit UNAVAILABLE, never a clean pass.
  if (result.unreadable !== undefined && result.unreadable.length > 0) {
    const named = result.unreadable.map((u) => `${u.span} (${u.reason})`).join('; ');
    return gateUnreadable(false, {
      block: false,
      passed: false,
      enabled: result.enabled,
      table: result.table,
      summary: result.summary,
      counts: result.counts,
      unreadable: result.unreadable,
      message: `${result.table || result.summary || ''}\nPost-planning gap analysis could not read its evidence: ${named}.`,
    });
  }
  return gateVerdict('advisory', false, {
    block: false,
    passed: true,
    enabled: result.enabled,
    table: result.table,
    summary: result.summary,
    counts: result.counts,
    message: result.table || result.summary || '',
  });
}

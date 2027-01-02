/**
 * Check subcommand router — parses argv, dispatches to one gate module per verb, and formats the
 * gate's result (#5139, epic #5056, ADR-5057 §4 first bullet, design D2).
 *
 * The router decides nothing: every gate lives in a `src/gate-<verb>.cts` module (or, for
 * `auto-mode`, `check-auto-mode.cts`) that returns a `GateResult` (`src/gate-verdict.cts`). The
 * router's single output site, `emitGateResult`, prints a verdict's payload or turns a usage
 * failure into `error()`. It imports no filesystem or subprocess primitive (eslint.config.mjs,
 * `no-restricted-imports`; tests/check-router-gate-boundaries.test.cjs).
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/check-command-router.cjs collapsed
 * to a TypeScript source of truth.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
const { output, ERROR_REASON, printableMessage } = io;
// Explicitly annotated so TypeScript applies never-return control-flow narrowing.
// A destructured `const { error } = io` is a const WITHOUT a type annotation, and TS
// only narrows after a never-returning call when the callee is a function declaration
// or an annotated const. Without the annotation every `error(...)` guard below would
// need a dead `throw` after it to convince the checker that the value is non-null.
const error: typeof io.error = io.error;
import { isGateUsageFailure, gateVerdict } from './gate-verdict.cjs';
import type { GateResult, GateUsageFailure } from './gate-verdict.cjs';
import { declareGateExit } from './gate-exit.cjs';
import { readGateArgs } from './gate-args.cjs';
import { evaluateDecisionCoveragePlan } from './gate-decision-coverage-plan.cjs';
import { evaluateDecisionCoverageVerify } from './gate-decision-coverage-verify.cjs';
import { evaluateDecisionFormat } from './gate-decision-format.cjs';
import { evaluateEvaluationScope } from './gate-evaluation-scope.cjs';
import { evaluateUiPlanGate, computeUiPlanGate } from './gate-ui-plan.cjs';
import { evaluateUiSafetyGate, computeUiSafetyGate } from './gate-ui-safety.cjs';
import { evaluateTddReviewCheckpoint } from './gate-tdd-review-checkpoint.cjs';
import { evaluateTddRedEvidence } from './gate-tdd-red-evidence.cjs';
import { evaluateVerifyCommandPaths } from './gate-verify-command-paths.cjs';
import { evaluateVerifyFailureDirections } from './gate-verify-failure-directions.cjs';
import { evaluateGapAnalysisPlanPost } from './gate-gap-analysis-plan-post.cjs';
import { evaluateCheckPredicate, buildPredicateDeps } from './gate-predicate.cjs';
import { evaluateApiCoverageVerifyPre, readPhaseScope } from './gate-api-coverage-verify-pre.cjs';
import { decisionMentioned, extractPlanDesignatedSections } from './decision-coverage-support.cjs';
import { readAutoModeState } from './check-auto-mode.cjs';
import { evaluateSchemaDriftGate } from './gate-schema-drift.cjs';
import { evaluateCodebaseDriftGate } from './gate-codebase-drift.cjs';
import type { ProjectContext } from './gate-codebase-drift.cjs';
import { evaluateContextDriftGate } from './gate-context-drift.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: gate-phase-not-started.cjs is an export= CommonJS module
import phaseNotStarted = require('./gate-phase-not-started.cjs');
import { evaluateProhibitionEnforcementGate } from './gate-prohibition-enforcement.cjs';
import { evaluateExecuteRunGate } from './gate-execute-run.cjs';

type ErrorReason = (typeof ERROR_REASON)[keyof typeof ERROR_REASON];

/** A gate's usage failure as `error()`: the gate's own message, and its code when it is a known reason. */
function failGate(failed: GateUsageFailure): never {
  const reason: ErrorReason | undefined = Object.values(ERROR_REASON).find((value) => value === failed.failure.code);
  return error(failed.failure.message, reason);
}

/**
 * The router's single output site for a gate: a verdict prints its payload; a usage failure
 * fails through `error()` with the gate's own message and code (design D2).
 */
function emitGateResult(result: GateResult, raw: boolean): void {
  if (isGateUsageFailure(result)) {
    failGate(result);
  }
  output(result.payload, raw, undefined);
  // After output(): it rewrites the pending-outcome cell on every call. Payload mode — a delivered
  // blocking verdict is still exit 0 (the dispatch contract); an unreadable one is UNAVAILABLE (#5170).
  declareGateExit(result, 'payload');
}

// ─── Thin wrappers: argv[0]='check', argv[1]=verb — a gate takes the argv AFTER the verb ──────────

function cmdAutoMode(ctx: ProjectContext, args: string[], raw: boolean): void {
  // No gate module reads this verb's argv, so it is judged here.
  const read = readGateArgs('auto-mode', args.slice(2));
  if ('failure' in read) {
    failGate(read);
  }
  emitGateResult(gateVerdict('pass', false, { ...readAutoModeState(ctx) }), raw);
}

function cmdDecisionCoveragePlan(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateDecisionCoveragePlan({ ctx, args: args.slice(2) }), raw);
}

function cmdDecisionCoverageVerify(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateDecisionCoverageVerify({ ctx, args: args.slice(2) }), raw);
}

function cmdDecisionFormat(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateDecisionFormat({ ctx, args: args.slice(2) }), raw);
}

function cmdEvaluationScope(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateEvaluationScope({ ctx, args: args.slice(2) }), raw);
}

function cmdUiPlanGate(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateUiPlanGate({ ctx, args: args.slice(2) }), raw);
}

function cmdUiSafetyGate(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateUiSafetyGate({ ctx, args: args.slice(2) }), raw);
}

function cmdTddReviewCheckpoint(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateTddReviewCheckpoint({ ctx, args: args.slice(2) }), raw);
}

function cmdTddRedEvidence(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateTddRedEvidence({ ctx, args: args.slice(2) }), raw);
}

function cmdVerifyCommandPaths(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateVerifyCommandPaths({ ctx, args: args.slice(2) }), raw);
}

function cmdVerifyFailureDirections(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateVerifyFailureDirections({ ctx, args: args.slice(2) }), raw);
}

function cmdGapAnalysisPlanPost(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateGapAnalysisPlanPost({ ctx, args: args.slice(2) }), raw);
}

function cmdCheckPredicate(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateCheckPredicate({ ctx, args: args.slice(2) }), raw);
}

function cmdApiCoverageVerifyPre(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateApiCoverageVerifyPre({ ctx, args: args.slice(2) }), raw);
}

/** `GSD_SKIP_SCHEMA_CHECK` is the schema-drift bypass: it arrives as `env`, read here, never by the gate. */
function cmdSchemaDriftGate(ctx: ProjectContext, args: string[], raw: boolean, env: NodeJS.ProcessEnv): void {
  emitGateResult(evaluateSchemaDriftGate({ ctx, args: args.slice(2), env }), raw);
}

function cmdCodebaseDriftGate(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateCodebaseDriftGate({ ctx, args: args.slice(2) }), raw);
}

function cmdContextDriftGate(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateContextDriftGate({ ctx, args: args.slice(2) }), raw);
}

function cmdProhibitionEnforcement(ctx: ProjectContext, args: string[], raw: boolean): void {
  emitGateResult(evaluateProhibitionEnforcementGate({ ctx, args: args.slice(2) }), raw);
}

function cmdPhaseNotStarted(ctx: ProjectContext, args: string[], raw: boolean, runValues: RouteCheckCommandOptions['runValues']): void {
  emitGateResult(phaseNotStarted.evaluatePhaseNotStarted({ ctx: ctx, args: args.slice(2), runValues }), raw);
}

function cmdExecuteRunGate(ctx: ProjectContext, args: string[], raw: boolean, verb: string, runId: string | undefined): void {
  const result = evaluateExecuteRunGate({ ctx, verb, args: args.slice(2), runId });
  // The step reads the prompt with `--pick prompt`, which leaves the message out of standard output.
  if (verb === 'executor-prompt' && !isGateUsageFailure(result) && result.block) {
    process.stderr.write(`${printableMessage(String(result.payload['message']))}\n`);
  }
  emitGateResult(result, raw);
}

interface RouteCheckCommandOptions {
  /** The id of the run that `--run` names (#7879). */
  runId?: string;
  args: string[];
  /** The stored values of the run that `--run` names (#7877). */
  runValues?: Readonly<Record<string, unknown>> | null;
  raw: boolean;
  /** The environment the gates' flags are read from; the process environment when absent. */
  env?: NodeJS.ProcessEnv;
  /** The resolved ProjectContext (ADR-4908): every gate takes it. A gate that gets none throws a TypeError. */
  ctx: ProjectContext;
}

/** A quick task's flag, in either form. */
const QUICK_FLAG_RE = /^--quick(?:-modes)?(?:=|$)/;
/**
 * The verb that may be given one (#6533, ADR-6178 D3: a quick id is never passed as a phase number):
 * `evaluation-scope` resolves `--quick <id>` itself (and refuses `--quick-modes`). Every other verb answers for a
 * phase or the whole checkout, so the router refuses the flag: no verdict is delivered, and the gate follows its
 * `onError`. A quick task's `predicate` gate is run without the flags.
 */
const QUICK_FLAG_VERB = 'evaluation-scope';

function routeCheckCommand({ args, raw, env = process.env, ctx, runValues, runId }: RouteCheckCommandOptions): void {
  // Normalize dots to hyphens in the subcommand so both forms are accepted.
  // This makes `check.query = "ui.plan-gate"` (dotted form in capability.json gates)
  // directly runnable as `gsd_run check ui.plan-gate` — the dot is normalized to
  // `ui-plan-gate` before routing. The generic gate-dispatch in §5.6 reads
  // `check.query` from the active gate hook and runs `gsd_run check ${hook.check.query}`,
  // so the declared query must be dispatchable exactly as declared.
  const rawSubcommand = args[1];
  const subcommand = typeof rawSubcommand === 'string' ? rawSubcommand.replace(/\./g, '-') : rawSubcommand;
  if (subcommand !== QUICK_FLAG_VERB && args.slice(2).some((a) => QUICK_FLAG_RE.test(a))) {
    error(`check ${JSON.stringify(subcommand)} does not answer for a quick task: --quick and --quick-modes are refused`, ERROR_REASON.USAGE);
  }
  switch (subcommand) {
    case 'phase-not-started':
      cmdPhaseNotStarted(ctx, args, raw, runValues);
      return;
    case 'auto-mode':
      cmdAutoMode(ctx, args, raw);
      return;
    case 'decision-coverage-plan':
      cmdDecisionCoveragePlan(ctx, args, raw);
      return;
    case 'decision-coverage-verify':
      cmdDecisionCoverageVerify(ctx, args, raw);
      return;
    case 'decision-format':
      // #4882: the write-time check discuss-phase runs on the CONTEXT.md it just wrote.
      cmdDecisionFormat(ctx, args, raw);
      return;
    case 'evaluation-scope':
      // ADR-5057 §4 / #5164: the one resolver for which commits and files a gate or
      // workflow step evaluates (`--phase N`, `--plan P-N` or `--quick ID`).
      cmdEvaluationScope(ctx, args, raw);
      return;
    case 'ui-plan-gate':
      cmdUiPlanGate(ctx, args, raw);
      return;
    case 'gap-analysis-plan-post':
      cmdGapAnalysisPlanPost(ctx, args, raw);
      return;
    case 'verify-command-paths':
      // Deterministic filesystem probe for <automated> verify commands (#2401) —
      // never executes anything; see verify-command-grounding.cjs.
      cmdVerifyCommandPaths(ctx, args, raw);
      return;
    case 'verify-failure-directions':
      // Presence probe for a stated <fails_when> per <automated> command
      // (#3172) — never executes anything; see verify-command-grounding.cjs.
      cmdVerifyFailureDirections(ctx, args, raw);
      return;
    case 'api-coverage-verify-pre':
      // ai-integration capability blocking gate at verify:pre (#1562). Dot-to-
      // hyphen normalization means query "api-coverage.verify-pre" routes here.
      cmdApiCoverageVerifyPre(ctx, args, raw);
      return;
    case 'tdd-review-checkpoint':
      cmdTddReviewCheckpoint(ctx, args, raw);
      return;
    case 'tdd-red-evidence':
      // #3770: intentional-RED evidence gate — only a target-test failure may
      // authorize GREEN. Validates the persisted record; never executes anything.
      cmdTddRedEvidence(ctx, args, raw);
      return;
    case 'ui-safety-gate':
      cmdUiSafetyGate(ctx, args, raw);
      return;
    case 'verify-schema-drift':
      // The drift capability's gate at execute:wave:post (blocking; src/gate-schema-drift.cts).
      // Dot-to-hyphen normalization means query "verify.schema-drift" routes here.
      // GSD_SKIP_SCHEMA_CHECK=true bypasses the gate: read from `env` here, passed to the gate.
      cmdSchemaDriftGate(ctx, args, raw, env);
      return;
    case 'verify-codebase-drift':
      // The drift capability's gate at execute:wave:post (non-blocking; src/gate-codebase-drift.cts).
      // Dot-to-hyphen normalization means query "verify.codebase-drift" routes here.
      cmdCodebaseDriftGate(ctx, args, raw);
      return;
    case 'verify-context-drift':
      // The drift capability's gate at plan:pre (non-blocking; src/gate-context-drift.cts).
      // Dot-to-hyphen normalization means query "verify.context-drift" routes here.
      cmdContextDriftGate(ctx, args, raw);
      return;
    case 'predicate':
      // Generic gate-predicate evaluator (#2008). The workflow gate-dispatch calls
      // this for any gate whose `check` carries a `predicate` (instead of a `query`),
      // passing the predicate object as --predicate '<json>'. NOTE: unlike the
      // `check.query` subcommands above (which take positional phase args), this
      // subcommand is flag-driven. `decision-coverage-plan` above now ALSO accepts
      // `--context <path>` (its positionals still work) — every gate reads its argv
      // through readGateArgs.
      cmdCheckPredicate(ctx, args, raw);
      return;
    case 'prohibition-enforcement':
      // The deterministic test-tier prohibition PRODUCER/gate (#1259, ADR-550 D5d). Locates the
      // wired mechanical check (node-test or lint-rule), confirms fail-first, runs it, builds
      // enforcementEvidence, and emits the dispositionForProhibition verdict
      // (src/gate-prohibition-enforcement.cts). Invocable as
      // `gsd_exec check prohibition-enforcement <request.json>`.
      cmdProhibitionEnforcement(ctx, args, raw);
      return;
    case 'executor-prompt':
    case 'hook-gate':
    case 'orchestrator-root':
    case 'plan-completion':
    case 'plan-isolation':
    case 'plan-progress':
    case 'prior-verifications':
    case 'regression-gate':
    case 'safe-resume':
    case 'sequential-dispatch':
      cmdExecuteRunGate(ctx, args, raw, subcommand, runId);
      return;
    default:
      error('Unknown check subcommand. Available: api-coverage-verify-pre, auto-mode, decision-coverage-plan, decision-coverage-verify, decision-format, evaluation-scope, executor-prompt, gap-analysis-plan-post, hook-gate, orchestrator-root, phase-not-started, plan-completion, plan-isolation, plan-progress, predicate, prior-verifications, prohibition-enforcement, regression-gate, safe-resume, sequential-dispatch, tdd-red-evidence, tdd-review-checkpoint, ui-plan-gate, ui-safety-gate, verify-command-paths, verify-failure-directions, verify-schema-drift, verify-codebase-drift, verify-context-drift', ERROR_REASON.SDK_UNKNOWN_COMMAND);
  }
}

export = {
  routeCheckCommand,
  decisionMentioned,
  extractPlanDesignatedSections,
  computeUiPlanGate,
  computeUiSafetyGate,
  cmdGapAnalysisPlanPost,
  cmdVerifyCommandPaths,
  cmdVerifyFailureDirections,
  cmdTddReviewCheckpoint,
  cmdTddRedEvidence,
  cmdCheckPredicate,
  buildPredicateDeps,
  // Fail-closed phase-scope reader for the api-coverage gate — exported for
  // in-process failure-injection tests (#2365 review).
  readPhaseScope,
};

/**
 * `check tdd-red-evidence` as a gate module (#5139, epic #5056, ADR-5057 §4 first bullet, #3770):
 * it returns a `GateResult`; the command router formats it. Imports no io module and performs no
 * direct console/stdout/stderr write (ESLint-enforced).
 *
 * Validates a persisted RED-phase test-run record for a `type: tdd` plan. Only an INTENTIONAL
 * failure of the target test may authorize GREEN: RED_EVIDENCE_OK, or explicit evidence-bound
 * parent review of UNSUPPORTED_REPORT (#6201). Unsupported alone blocks. Zero-test discovery,
 * fixture/load crashes, nonzero exits without a failing test, unrelated failures, and unexpected
 * greens are INVALID_RED and block GREEN. The record is the JSON the executor persists after
 * running the RED command: `{ command, exitCode, output, targetTest, targetFile?, expected?,
 * actual? }`. Fail-closed: a missing/unreadable/unparseable record is INVALID_RED (reason
 * `unreadable_record`), never a pass.
 *
 * Argv after the verb: `<record.json>`. The record path resolves against the PROCESS cwd
 * (`path.resolve`), as before the move, and must then stay INSIDE the project directory (realpath
 * containment, ADR-4650) BEFORE anything is read: a record path that escapes it is the usage
 * failure `path escapes its allowed directory: <arg>`, so the gate cannot be made to read — and
 * echo the fields of — an arbitrary readable file (#5139 security review). The path echoed in the
 * payload stays the resolved (not realpath'd) form, unchanged.
 *
 * A linked worktree is part of the project it was cut from (#5879): dispatch remaps `projectDir` to
 * the main checkout when the worktree has no `.planning/` of its own, so a record the executor wrote
 * inside the worktree it runs in is ALSO accepted. Nothing else widens: a path outside both roots
 * is still the usage failure.
 *
 * Consequence of resolving against the process cwd: the CLI runs with cwd === projectDir in every
 * workflow, so a project-relative path (`r.json`) works. Invoked with cwd !== projectDir, that same
 * relative path resolves outside the project and is the usage failure above (it was an
 * `unreadable_record` verdict before containment); an absolute path inside the project works from
 * any cwd.
 */

import path from 'node:path';
import { createHash } from 'node:crypto';
import { tryWithinRoot, PathAcceptance } from './security.cjs';
import { resolveProjectContext, requireProjectContext, type ProjectContext } from './project-context.cjs';
import { gateVerdict, gateUnreadable, gateUsageFailure, GATE_FAILURE_CODE } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import { readTextEvidence, readBoundedBytesEvidence, evidenceFound, evidenceFromError } from './gate-evidence.cjs';
import type { Evidence, Observed } from './gate-evidence.cjs';
import { classifyRedEvidence, buildRedEvidenceRecord, redReviewState, assessParentRedReview, ParentRedReviewStatus, RedEvidenceVerdict } from './tdd-red-evidence.cjs';
import type { RedEvidenceInput } from './tdd-red-evidence.cjs';

/** Bound each declared file read; the shared reader rejects devices/FIFOs before reading. */
export const RED_REVIEW_MAX_FILE_BYTES = 16 * 1024 * 1024;

/** Check byte-exact state immediately before GREEN, retaining typed unreadable evidence. */
function currentReviewState(input: RedEvidenceInput, projectDir: string): Observed<Record<string, string | null> | null> {
  const state = redReviewState(input);
  if (!state) return evidenceFound(null);
  const current = Object.create(null) as Record<string, string | null>;
  for (const file of Object.keys(state)) {
    if (path.isAbsolute(file)) return evidenceFound(null);
    const contained = tryWithinRoot(path.resolve(projectDir, file), projectDir, PathAcceptance.AbsoluteInsideRoot);
    if (contained === null) return evidenceFound(null);
    const read = readBoundedBytesEvidence(contained, RED_REVIEW_MAX_FILE_BYTES);
    if (read.kind === 'unreadable') return read;
    current[file] = read.kind === 'none' ? null : createHash('sha256').update(read.value).digest('hex');
  }
  return evidenceFound(current);
}

/** Parse the persisted record. A parse failure is typed evidence (never a swallowed `null`). */
function parseRecordEvidence(text: string, span: string): Evidence<Record<string, unknown>> {
  try {
    return evidenceFound((JSON.parse(text) ?? {}) as Record<string, unknown>);
  } catch (err) {
    return evidenceFromError<Record<string, unknown>>(err, span);
  }
}

/**
 * The linked worktree the process runs in, when `projectDir` is not already it. Absent outside a
 * linked worktree (then only `projectDir` contains the record).
 */
function currentLinkedWorktree(projectCtx: ProjectContext): string | null {
  const projectDir = projectCtx.projectRoot;
  const processCtx = resolveProjectContext(process.cwd());
  return processCtx.isLinkedWorktree && path.resolve(processCtx.worktreeRoot) !== path.resolve(projectDir) ? processCtx.worktreeRoot : null;
}

export function evaluateTddRedEvidence(input: {
  ctx: ProjectContext;
  args: readonly string[];
  /** The executor's linked worktree; defaults to the one the process runs in. `null` = none. */
  worktreeDir?: string | null;
}): GateResult {
  requireProjectContext(input.ctx, 'evaluateTddRedEvidence');
  const ctx = input.ctx;
  const projectDir = ctx.projectRoot;
  const recordPath = typeof input.args[0] === 'string' ? input.args[0] : '';
  if (!recordPath) {
    return gateUsageFailure(
      GATE_FAILURE_CODE.SDK_MISSING_ARG,
      'tdd-red-evidence requires a record path: check tdd-red-evidence <record.json>',
    );
  }
  const resolved = path.resolve(recordPath);
  // Containment BEFORE the read (the read follows symlinks, so it is decided on the resolved
  // target). Only the verdict of the predicate is used; the echoed path stays `resolved`.
  const worktreeDir = input.worktreeDir === undefined ? currentLinkedWorktree(ctx) : input.worktreeDir;
  const inside = (root: string): boolean => tryWithinRoot(resolved, root, PathAcceptance.AbsoluteInsideRoot) !== null;
  if (!inside(projectDir) && !(worktreeDir !== null && inside(worktreeDir))) {
    return gateUsageFailure(GATE_FAILURE_CODE.USAGE, `path escapes its allowed directory: ${recordPath}`);
  }
  const read = readTextEvidence(resolved);
  const text = read.kind === 'found' ? read.value : '';
  const parsed = text ? parseRecordEvidence(text, resolved) : null;
  // Malformed JSON is content that WAS read: it is a failing record (`block`), not a swallowed error.
  const record = parsed !== null && parsed.kind === 'found' ? parsed.value : null;
  if (!record) {
    const payload = {
      passed: false,
      block: true,
      verdict: 'INVALID_RED',
      reason: 'unreadable_record',
      record: resolved,
      readError: text ? `record is not valid JSON: ${resolved}` : `record not found or unreadable: ${resolved}`,
    };
    // Fail-closed policy is unchanged (`block: true`); a record that exists but could not be read
    // is "could not look" (#5170), so its outcome is `unreadable` and the exit status follows it.
    return read.kind === 'unreadable' ? gateUnreadable(true, payload) : gateVerdict('block', true, payload);
  }
  const evidenceInput = {
    command: record['command'],
    exitCode: record['exitCode'],
    output: record['output'],
    targetTest: record['targetTest'],
    targetFile: record['targetFile'],
    expected: record['expected'],
    actual: record['actual'],
    stdout: record['stdout'], stderr: record['stderr'], runId: record['runId'],
    captureComplete: record['captureComplete'], state: record['state'], parentReview: record['parentReview'],
  };
  const result = classifyRedEvidence(evidenceInput);
  const built = buildRedEvidenceRecord(evidenceInput, result);
  // #5879: check the executor's checkout, not the main tree that owns .planning.
  const reviewRoot = worktreeDir ?? projectDir;
  const state = result.verdict === RedEvidenceVerdict.Unsupported && evidenceInput.parentReview !== undefined && inside(reviewRoot)
    ? currentReviewState(evidenceInput, reviewRoot) : evidenceFound(null);
  const reviewStatus = result.verdict !== RedEvidenceVerdict.Unsupported ? null
    : state.kind === 'unreadable' ? ParentRedReviewStatus.Unreadable
      : assessParentRedReview(evidenceInput, state.value);
  const parentAccepted = reviewStatus === ParentRedReviewStatus.Accepted;
  const ok = result.verdict === RedEvidenceVerdict.Accepted || parentAccepted;
  // Uniform gate contract: block = !passed. INVALID_RED blocks GREEN.
  const payload = {
    passed: ok,
    block: !ok,
    verdict: result.verdict,
    reason: result.reason,
    evidence: result.evidence,
    record: built,
    ...(state.kind === 'unreadable' ? { readError: state.reason, readPath: state.span } : {}),
    ...(reviewStatus === null ? {} : { review_status: reviewStatus,
      authorization: parentAccepted ? 'parent_reviewed_red' : null }),
    message: parentAccepted
      ? 'Parent-reviewed RED: explicit evidence-bound acceptance authorizes GREEN; machine assessment remains unavailable.'
      : ok
        ? `RED evidence verified: target test "${result.evidence.target_test}" failed as expected (exit ${result.evidence.exit_code}). GREEN authorized.`
        : `${result.verdict} (${result.reason}): GREEN blocked. ${reviewStatus === null
          ? `Fix the RED phase — only an intentional failure of target test "${result.evidence.target_test}" authorizes production edits.`
          : 'Child executors must return original evidence to the parent; only explicit current parent review can authorize GREEN.'}`,
  };
  return state.kind === 'unreadable' ? gateUnreadable(true, payload) : gateVerdict(ok ? 'pass' : 'block', !ok, payload);
}

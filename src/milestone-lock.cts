/**
 * Milestone Lock — advisory (phase, session) claim over the single Current
 * Position slot in STATE.md (#3311).
 *
 * Problem it solves: two sessions running DIFFERENT phases in the same working
 * tree both read-modify-write `## Current Position`. The byte-level STATE.md
 * lock (#464) already serializes those writes, so no write is lost — but the
 * SEMANTIC clobber is silent: `state.advance-plan` takes no phase argument and
 * advances whatever plan the (possibly just clobbered) Current Position names,
 * and nothing ever surfaces that two sessions claimed two different phases
 * against the one single-slot field.
 *
 * This module is the maintainer-chosen fix (issue #3311 comment): a milestone
 * lock keyed by phase + session id, with a second session WARNED instead of
 * silently overwriting. It is an advisory claim file, not a mutex:
 *
 * - `.planning/milestone.lock` (workstream-scoped via planningDir) holds
 *   `{ phase, session, pid, updated_at }`.
 * - Session identity reuses `getWorkstreamSessionKey()`
 *   (active-workstream-store.cjs): env-first (GSD_SESSION_KEY,
 *   CLAUDE_SESSION_ID, CODEX_THREAD_ID, …), then the controlling TTY. Two
 *   agent sessions in different terminals/runtimes resolve different keys;
 *   headless runs resolve to null.
 * - Liveness is age-based only: a claim is live while
 *   `now - updated_at < MILESTONE_LOCK_TTL_MS`. There is deliberately NO
 *   pid-liveness gate — CLI invocations are short-lived, so the recorded pid
 *   is dead by the next invocation regardless of whether the agent SESSION is
 *   still active; pid-death would make every claim instantly stale. Active
 *   sessions heartbeat their claim (advance-plan on a matching position
 *   refreshes updated_at); an abandoned claim self-expires after the TTL.
 * - Conflict rule: a live claim for a DIFFERENT phase held by a DIFFERENT
 *   session. Same phase never conflicts (the lock is keyed by phase — two
 *   sessions on one phase are doing the same work). A non-null session key
 *   equal to the caller's never conflicts (one orchestrating session may
 *   re-target its own claim). A null session key never counts as "same" as
 *   anything, so headless parallel phases are still detected. The one
 *   exception is checkMilestonePosition (advance-plan, and phase.complete
 *   when another phase still shows as executing), which reports ANY live
 *   claim/position phase mismatch regardless of session — a session's
 *   own legitimate re-targeting goes through begin-phase, which keeps the
 *   claim in sync, so a same-session mismatch is just as anomalous.
 * - On conflict the existing claim is LEFT INTACT (not stolen): as long as two
 *   phases are concurrently active, every Current Position mutation keeps
 *   reporting the conflict. The conflicting command still proceeds (warn, not
 *   block — a stale-but-live claim must not brick later sessions).
 */

import fs from 'node:fs';
import path from 'node:path';
import { realClock } from './clock.cjs';
import { platformEnsureDir, platformWriteInPlaceSync } from './shell-command-projection.cjs';
import { excludeFromGit } from './git-info-exclude.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- active-workstream-store.cjs is an export= CommonJS module
import activeWorkstreamStore = require('./active-workstream-store.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6996: phase-id.cjs is an export= CommonJS module
import phaseIdMod = require('./phase-id.cjs');
const { comparePhaseNum, isCustomPhaseId, stripConfiguredProjectCodePrefix } = phaseIdMod;

export const MILESTONE_LOCK_FILENAME = 'milestone.lock';

/**
 * How long a claim stays live without a heartbeat. Active sessions heartbeat
 * on every advance-plan against their claimed phase; a phase's planning stage
 * (begin-phase → first completed plan) can legitimately run for hours, so the
 * floor must comfortably exceed the longest expected gap between heartbeats
 * while still expiring an abandoned claim within a working day.
 */
export const MILESTONE_LOCK_TTL_MS = 4 * 60 * 60 * 1000;

interface MilestoneClaim {
  phase: string;
  session: string | null;
  pid: number;
  updated_at: number;
}

export interface MilestoneConflict {
  /** Phase the live claim holds. */
  locked_phase: string;
  /** Session key of the live claim's holder (null = headless/unknown). */
  locked_session: string | null;
  /** Phase the calling command targets / the Current Position names. */
  phase: string;
  /** Calling session's key (null = headless/unknown). */
  session: string | null;
}

function milestoneLockPath(ctx: ProjectContext): string {
  return path.join(planningWorkspace.planningDir(ctx), MILESTONE_LOCK_FILENAME);
}

type DirectoryContext = Parameters<typeof comparePhaseNum>[2];

/**
 * Every claim comparison. Numbered phases compare as numbers, and only the configured project_code is a
 * display prefix (`CK-01`, `01` and `1` are one phase). Any other id is a name, compared whole and in any
 * case: comparePhaseNum drops every `LETTERS-` prefix, which would make `AUTH-01` and `PAY-01` one phase.
 */
function samePhase(a: string, b: string, directoryContext: DirectoryContext): boolean {
  const [x, y] = [a, b].map((id) => stripConfiguredProjectCodePrefix(id.trim(), directoryContext?.projectCode));
  if (isCustomPhaseId(x) || isCustomPhaseId(y)) return x.toLowerCase() === y.toLowerCase();
  return comparePhaseNum(x, y, directoryContext) === 0;
}

function sameSession(a: string | null, b: string | null): boolean {
  // A null key is "unknown", not "equal" — two headless sessions must still
  // conflict across phases (the CI/cron shape of #3311).
  if (a === null || b === null) return false;
  return a === b;
}

function parseClaim(raw: string | null | undefined): MilestoneClaim | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MilestoneClaim>;
    if (typeof parsed.phase !== 'string' || !parsed.phase.trim()) return null;
    return {
      phase: parsed.phase,
      session: typeof parsed.session === 'string' ? parsed.session : null,
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      updated_at: typeof parsed.updated_at === 'number' ? parsed.updated_at : 0,
    };
  } catch {
    // Corrupt body (concurrent partial write, hand edit) — treat as no claim.
    // The next writer replaces the file; never crash a state command over an
    // advisory sidecar.
    return null;
  }
}

function readClaim(ctx: ProjectContext): MilestoneClaim | null {
  try {
    return parseClaim(fs.readFileSync(milestoneLockPath(ctx), 'utf-8'));
  } catch {
    return null; // absent or unreadable — same posture as parseClaim
  }
}

function writeClaim(ctx: ProjectContext, claim: MilestoneClaim): void {
  ensureClaimDir(ctx);
  const lockPath = milestoneLockPath(ctx);
  platformWriteInPlaceSync(lockPath, JSON.stringify(claim, null, 2) + '\n');
  // #5551: the claim is per-machine state, never project content. Keep it out
  // of `git status` (the ship preflight refuses a dirty tree). Every write, not
  // only the first, so a claim file that predates this fix is covered too; the
  // helper is idempotent and best-effort.
  excludeFromGit(path.dirname(lockPath), MILESTONE_LOCK_FILENAME);
}

// planningWorkspace.planningDir targets .planning (or the workstream-scoped
// variant); the parent is created by every GSD command that gets this far, but
// the claim write must not throw if it is somehow missing.
function ensureClaimDir(ctx: ProjectContext): void {
  try {
    platformEnsureDir(path.dirname(milestoneLockPath(ctx)));
  } catch {
    /* best-effort — see writeClaim callers' advisory posture */
  }
}

function isClaimLive(claim: MilestoneClaim, nowMs: number): boolean {
  return nowMs - claim.updated_at < MILESTONE_LOCK_TTL_MS;
}

function currentSessionKey(): string | null {
  return activeWorkstreamStore.getWorkstreamSessionKey();
}

function toConflict(claim: MilestoneClaim, phase: string, session: string | null): MilestoneConflict {
  return {
    locked_phase: claim.phase,
    locked_session: claim.session,
    phase,
    session,
  };
}

/**
 * Human-visible warning for a conflict. Emitted on stderr unconditionally —
 * visibility is the entire point of this lock (#3311's "silent last-write-wins").
 */
export function warnMilestoneConflict(conflict: MilestoneConflict, action: string): void {
  const holder = conflict.locked_session ?? 'an unknown (headless) session';
  const actor = conflict.session ?? 'an unknown (headless) session';
  process.stderr.write(
    `[gsd-tools] WARNING: milestone lock conflict (#3311): ${holder} holds the milestone claim for phase ` +
      `${conflict.locked_phase}, but ${actor} is running ${action} for phase ${conflict.phase}. ` +
      `STATE.md's ## Current Position is a single slot — concurrent phases overwrite each other's ` +
      `position. Verify Current Position before trusting it.\n`,
  );
}

/**
 * begin-phase entry point: claim `phase` for this session.
 *
 * Returns a conflict descriptor (and leaves the existing claim intact) when a
 * live claim for a DIFFERENT phase is held by a DIFFERENT session; otherwise
 * takes/refreshes the claim and returns null.
 */
export function claimMilestonePhase(
  ctx: ProjectContext,
  phase: string,
  nowMs?: number,
  directoryContext?: DirectoryContext,
): MilestoneConflict | null {
  requireProjectContext(ctx, 'claimMilestonePhase');
  const now = nowMs ?? realClock.now();
  const session = currentSessionKey();
  const existing = readClaim(ctx);
  if (
    existing !== null &&
    isClaimLive(existing, now) &&
    !samePhase(existing.phase, phase, directoryContext) &&
    !sameSession(existing.session, session)
  ) {
    return toConflict(existing, phase, session);
  }
  writeClaim(ctx, { phase: String(phase).trim(), session, pid: process.pid, updated_at: now });
  return null;
}

/**
 * advance-plan and phase.complete entry point: `positionPhase` is the phase
 * STATE.md's Current Position currently names.
 *
 * A live claim naming a DIFFERENT phase means the position was moved away from
 * the claimed phase without a matching begin-phase — the #3311 flip — and is
 * returned as a conflict REGARDLESS of session: this session's own legitimate
 * re-targeting goes through begin-phase, which keeps the claim in sync, so a
 * same-session mismatch is exactly as anomalous as a cross-session one. A live
 * claim matching the position phase is heartbeat-refreshed. No claim is ever
 * created here: it can only corroborate or contradict one.
 */
export function checkMilestonePosition(
  ctx: ProjectContext,
  positionPhase: string,
  nowMs?: number,
  directoryContext?: DirectoryContext,
): MilestoneConflict | null {
  requireProjectContext(ctx, 'checkMilestonePosition');
  const now = nowMs ?? realClock.now();
  const existing = readClaim(ctx);
  if (existing === null || !isClaimLive(existing, now)) return null;
  const session = currentSessionKey();
  if (samePhase(existing.phase, positionPhase, directoryContext)) {
    // Heartbeat — keep the claim's liveness anchored to actual activity.
    writeClaim(ctx, { phase: existing.phase, session: existing.session, pid: process.pid, updated_at: now });
    return null;
  }
  return toConflict(existing, positionPhase, session);
}

/**
 * phase.complete entry point: a live claim for a DIFFERENT phase held by a
 * DIFFERENT session is a conflict. This check writes nothing; phase.complete's
 * later checkMilestonePosition call refreshes a claim that matches the position.
 * phase.complete never claims — it ends work on a phase rather than starting it.
 */
export function checkMilestoneConflictForPhase(
  ctx: ProjectContext,
  phase: string,
  nowMs?: number,
  directoryContext?: DirectoryContext,
): MilestoneConflict | null {
  requireProjectContext(ctx, 'checkMilestoneConflictForPhase');
  const now = nowMs ?? realClock.now();
  const existing = readClaim(ctx);
  if (existing === null || !isClaimLive(existing, now)) return null;
  if (samePhase(existing.phase, phase, directoryContext)) return null;
  const session = currentSessionKey();
  if (!sameSession(existing.session, session)) {
    return toConflict(existing, phase, session);
  }
  return null;
}

/**
 * Release the claim when the phase it names completes — regardless of which
 * session completes it (an orchestrator cleaning up after a dead session must
 * not be blocked by the dead session's own claim). Returns whether a matching
 * claim was removed.
 */
export function releaseMilestonePhase(ctx: ProjectContext, phase: string, directoryContext?: DirectoryContext): boolean {
  requireProjectContext(ctx, 'releaseMilestonePhase');
  const existing = readClaim(ctx);
  if (existing === null) return false;
  if (!samePhase(existing.phase, phase, directoryContext)) return false;
  try {
    fs.unlinkSync(milestoneLockPath(ctx));
    return true;
  } catch {
    return false; // already gone — same outcome for the caller
  }
}
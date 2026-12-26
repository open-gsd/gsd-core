/**
 * `check verify-failure-directions` as a gate module (#5139, epic #5056, ADR-5057 §4 first bullet,
 * #3172): it returns a `GateResult`; the command router formats it. Imports no io module and
 * performs no direct console/stdout/stderr write (ESLint-enforced).
 *
 * Probes every `<automated>` verify command of a phase's scheduled plans, tracker-held tasks
 * included, for a stated `<fails_when>` failing direction — see `verify-command-grounding.cts` for
 * the recognizer contract. A plan or tracker task that could not be read makes the verdict
 * unreadable, unless a command already blocks (#7291).
 *
 * Argv after the verb: `<phase>`. When the phase is missing or cannot be resolved to a directory
 * the gate returns a non-throwing degraded payload (status/commands/counts zeroed, `readError`
 * populated) rather than a usage failure — the plan-checker parses this result and must be able to
 * tell "nothing to report" from "could not look".
 */

import { gateVerdict, gateUnreadable } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import { readGateArgs } from './gate-args.cjs';
import { resolvePhaseDir, unresolvableProbeVerdict as unresolvable } from './gate-phase-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import verifyCommandGroundingMod = require('./verify-command-grounding.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7291: task-content-resolution.cjs is an export= CommonJS module
import taskContentResolutionMod = require('./task-content-resolution.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
const { probePhaseFailingDirections } = verifyCommandGroundingMod;
const { createTrackerResolver } = taskContentResolutionMod;

export function evaluateVerifyFailureDirections(input: { ctx: ProjectContext; args: readonly string[] }): GateResult {
  requireProjectContext(input.ctx, 'evaluateVerifyFailureDirections');
  const ctx = input.ctx;
  const read = readGateArgs('verify-failure-directions', input.args);
  if ('failure' in read) return read;
  const phase = read.words[0] ?? '';
  if (!phase) {
    return unresolvable('verify-failure-directions requires a phase argument: check verify-failure-directions <phase>');
  }

  const located = resolvePhaseDir(ctx, phase);
  if (located.kind === 'unreadable') {
    return unresolvable(`could not read the phase directory for phase ${phase}: ${located.reason}`);
  }
  if (located.kind === 'none') {
    return unresolvable(`could not resolve phase directory for phase ${phase}`);
  }

  const probed = probePhaseFailingDirections({ phaseDir: located.value, tracker: createTrackerResolver(ctx) });
  const blocked = probed.counts.blocker > 0;
  // A probe that could not look (`unresolvable`) is `unreadable`: never a pass, exit UNAVAILABLE (#5170).
  if (!blocked && probed.status === 'unresolvable') return gateUnreadable(false, { ...probed });
  return gateVerdict(blocked ? 'block' : 'pass', blocked, { ...probed });
}

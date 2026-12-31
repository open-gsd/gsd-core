/**
 * `check phase-not-started <phase> [--force]` (#7877, #6914): the one mapping from the disk status of a phase to
 * "may a command convert this phase". Disk status alone decides; the checkbox of the roadmap does not.
 */

import { gateVerdict, gateUnreadable, gateUsageFailure, GATE_FAILURE_CODE } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import { readGateArgs } from './gate-args.cjs';
import type { ProjectContext } from './project-context.cjs';
import { DISK_STATUS } from './phase-status.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: roadmap.cjs is an export= CommonJS module
import roadmap = require('./roadmap.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: phase-id.cjs is an export= CommonJS module
import phaseId = require('./phase-id.cjs');

const { analyzeRoadmap } = roadmap;
const { normalizePhaseName, phaseTokenMatches } = phaseId;

type StartStatus = 'not_started' | 'in_progress' | 'completed';

const STATUS_OF: Readonly<Record<string, StartStatus>> = Object.freeze({
  [DISK_STATUS.NO_DIRECTORY]: 'not_started',
  [DISK_STATUS.EMPTY]: 'not_started',
  [DISK_STATUS.DISCUSSED]: 'not_started',
  [DISK_STATUS.RESEARCHED]: 'not_started',
  [DISK_STATUS.PLANNED]: 'in_progress',
  [DISK_STATUS.PARTIAL]: 'in_progress',
  [DISK_STATUS.EXECUTED]: 'in_progress',
  [DISK_STATUS.COMPLETE]: 'completed',
});

/** Null for a disk status that this gate does not know. */
function phaseStartStatus(diskStatus: string): StartStatus | null {
  return Object.hasOwn(STATUS_OF, diskStatus) ? STATUS_OF[diskStatus] : null;
}

interface GateInput {
  ctx: ProjectContext;
  args: readonly string[];
  /** The stored values of the run that `--run` names; its `force` applies as `--force` does. */
  runValues?: Readonly<Record<string, unknown>> | null;
}

function evaluatePhaseNotStarted({ ctx, args, runValues }: GateInput): GateResult {
  const read = readGateArgs('phase-not-started', args);
  if ('failure' in read) return read;
  const phase = read.words[0];
  if (phase === undefined) {
    return gateUsageFailure(GATE_FAILURE_CODE.SDK_MISSING_ARG, 'Usage: check phase-not-started <phase> [--force]');
  }
  const forced = read.flags['force'] === true || runValues?.['force'] === true;
  const unreadable = (why: string): GateResult => gateUnreadable(true, {
    block: true, phase, status: null, disk_status: null, forced, message: `Phase ${phase}: ${why}`,
  });

  let rows: { number: string; disk_status: string }[];
  try {
    const { report, statusError } = analyzeRoadmap(ctx);
    if (statusError) return unreadable(statusError.message);
    rows = report.phases as { number: string; disk_status: string }[];
  } catch (error) {
    return unreadable(`the roadmap cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }

  const wanted = normalizePhaseName(phase);
  const row = rows.find((candidate) => phaseTokenMatches(normalizePhaseName(candidate.number), wanted));
  const disk = row?.disk_status ?? DISK_STATUS.NO_DIRECTORY;
  const status = phaseStartStatus(disk);
  if (status === null) return unreadable(`unknown disk status "${disk}"`);

  const block = status !== 'not_started' && !forced;
  const state = status === 'completed' ? 'is complete' : 'has plans';
  let message = `Phase ${phase} is not started.`;
  if (block) message = `Phase ${phase} ${state} (disk status ${disk}). Pass --force to convert it.`;
  else if (status !== 'not_started') message = `Phase ${phase} ${state} (disk status ${disk}); it is converted because of the force flag.`;
  return gateVerdict(block ? 'block' : 'pass', block, { block, phase, status, disk_status: disk, forced, message });
}

export = {
  phaseStartStatus,
  evaluatePhaseNotStarted,
};

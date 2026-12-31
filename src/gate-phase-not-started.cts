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
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: phase-locator.cjs is an export= CommonJS module
import phaseLocator = require('./phase-locator.cjs');
import path from 'node:path';

const { analyzeRoadmap, phaseFolderStatus } = roadmap;
const { samePhaseReference, stripConfiguredProjectCodePrefix, stripProjectCodePrefix } = phaseId;
const { resolvePhaseDirectory, phaseDirectoryOptions } = phaseLocator;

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

type DiskAnswer = { disk: string } | { cause: string };

/** What the answer of the locator says about the folder of `reference`. Only 'absent' says that there is none. */
function diskOfAnswer(ctx: ProjectContext, reference: string, found: ReturnType<typeof resolvePhaseDirectory>): DiskAnswer {
  switch (found.status) {
    case 'directory': {
      const directory = String((found.phase as { directory?: unknown }).directory);
      const folder = phaseFolderStatus(ctx, path.resolve(ctx.projectRoot, directory));
      return folder.statusError ? { cause: folder.statusError.message } : { disk: folder.diskStatus };
    }
    case 'absent':
      // A reference with a prefix finds no folder although the number without it has one.
      if (found.foreignPrefix && resolvePhaseDirectory(ctx, stripProjectCodePrefix(reference)).status !== 'absent') {
        return { cause: 'the prefix is not the project code of this project (project_code), and the number without it has a folder' };
      }
      return { disk: DISK_STATUS.NO_DIRECTORY };
    case 'ambiguous':
      return { cause: `more than one folder: ${found.candidates.join(', ')}` };
    case 'foreign_prefix':
      return { cause: 'the folder of this number belongs to a reference without this prefix, which is not the project code (project_code)' };
    case 'roadmap_only':
      return { cause: 'the phase locator gave no answer about the folder' };
    default: {
      const unknownStatus: never = found.status;
      return { cause: `unknown answer of the phase locator: ${String(unknownStatus)}` };
    }
  }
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

  let disk: string;
  try {
    const { report, statusError } = analyzeRoadmap(ctx);
    if (report === null) return unreadable('ROADMAP.md not found');
    if (statusError) return unreadable(statusError.message);
    const code = phaseDirectoryOptions(ctx, undefined, '').projectCode;
    const rows = report.phases as { number: string; disk_status: string }[];
    const row = rows.find((candidate) => samePhaseReference(candidate.number, phase, code));
    const reference = stripConfiguredProjectCodePrefix(phase, code);
    const found = resolvePhaseDirectory(ctx, reference);
    // The report picks one folder, so two folders for one number are not an answer even with a row.
    if (row !== undefined && found.status !== 'ambiguous') {
      disk = row.disk_status;
    } else {
      // The report lists the current milestone only, so the folder of the phase decides.
      const answer = diskOfAnswer(ctx, reference, found);
      if ('cause' in answer) return unreadable(answer.cause);
      disk = answer.disk;
    }
  } catch (error) {
    return unreadable(`the roadmap or the phase folder cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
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

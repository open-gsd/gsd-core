/**
 * `check phase-not-started <phase> [--force]` (#7877, #6914): the one mapping from the disk status of a phase to
 * "may a command convert this phase". Disk status alone decides; the checkbox of the roadmap does not.
 *
 * The gate asks, in this order: which phase (the section that `roadmap get-phase` finds), which folders (a raw
 * listing that hides no error) and which status (of each folder that counts; the most advanced one wins).
 */

import fs from 'node:fs';
import path from 'node:path';
import { gateVerdict, gateUnreadable, gateUsageFailure, GATE_FAILURE_CODE } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import { readGateArgs } from './gate-args.cjs';
import type { ProjectContext } from './project-context.cjs';
import { DISK_STATUS } from './phase-status.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: roadmap.cjs is an export= CommonJS module
import roadmap = require('./roadmap.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: roadmap-parser.cjs is an export= CommonJS module
import roadmapParser = require('./roadmap-parser.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: phase-id.cjs is an export= CommonJS module
import phaseId = require('./phase-id.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: phase-locator.cjs is an export= CommonJS module
import phaseLocator = require('./phase-locator.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: core-utils.cjs is an export= CommonJS module
import coreUtils = require('./core-utils.cjs');

const { phaseSection, phaseFolderStatus } = roadmap;
const { sameMilestoneVersion } = roadmapParser;
const { stripConfiguredProjectCodePrefix } = phaseId;
const { lookupPhaseInDir, resolvePhaseDirectoryLookup, phaseDirectoryOptions, phaseDirectoryContextForRoot } = phaseLocator;
const { planningDir, planningPaths } = planningWorkspace;

type StartStatus = 'not_started' | 'in_progress' | 'completed';

/** In the order of progress. */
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

const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The entries of `dir`: none only when it does not exist. Throws for each other failure. */
function entriesOf(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return [];
      // The entry exists, so it is a link that leads nowhere.
      throw new Error(`${dir} is a link that leads nowhere`, { cause: error });
    }
    throw new Error(`cannot list ${dir}: ${reasonOf(error)}`, { cause: error });
  }
}

/** The archive folders that can hold a section of `version`; all of them when the version is not known. */
function archiveRoots(ctx: ProjectContext, version: string | null): string[] {
  const milestones = path.join(planningDir(ctx), 'milestones');
  const names = entriesOf(milestones)
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name);
  const flat = names.filter((name) => /^v\d.*-phases$/.test(name)
    && (version === null || sameMilestoneVersion(name.slice(0, -'-phases'.length), version)));
  const workstreams = version === null ? names.filter((name) => name.startsWith('ws-')) : [];
  return [
    ...flat.map((name) => path.join(milestones, name)),
    // The workstream archive is listed first, so a link that leads nowhere is seen.
    ...workstreams.map((name) => {
      entriesOf(path.join(milestones, name));
      return path.join(milestones, name, 'phases');
    }),
  ];
}

/** The folders that count for the phase that `typed` names: at most one of the live folder and each archive. */
function countedFolders(ctx: ProjectContext, typed: string): string[] {
  const section = phaseSection(ctx, typed);
  const directoryContext = phaseDirectoryOptions(ctx);
  const id = stripConfiguredProjectCodePrefix(section?.number ?? typed, directoryContext.projectCode);
  // As `phase remove` finds a linked folder: the lookup gets all names, so a link or a file is seen.
  const matchesIn = (root: string): string[] => {
    const entries = entriesOf(root).filter((entry) => !coreUtils.isRemovalLeftover(entry.name));
    const context = phaseDirectoryContextForRoot(directoryContext, root);
    const lookup = resolvePhaseDirectoryLookup(ctx, id, undefined, context);
    // The bracket of the section wins over the current milestone, which the lookup takes by itself.
    const { matches } = lookupPhaseInDir(root, section?.bracket ? { ...lookup, bracketContext: section.bracket } : lookup, {
      directoryContext: context, candidates: entries.map((entry) => entry.name),
    });
    return matches.map((name) => {
      const folder = path.join(root, name);
      if (!entries.find((entry) => entry.name === name)?.isDirectory()) throw new Error(`${folder} is a link or not a folder`);
      return folder;
    });
  };
  const live = matchesIn(planningPaths(ctx).phases);
  if (live.length > 1) throw new Error(`more than one folder: ${live.join(', ')}`);
  if (section?.current) return live;
  return [...live, ...archiveRoots(ctx, section?.version ?? null).flatMap(matchesIn)];
}

function folderDiskStatus(ctx: ProjectContext, folder: string): string {
  entriesOf(folder);
  const read = phaseFolderStatus(ctx, folder);
  if (read.statusError) throw new Error(read.statusError.message);
  if (read.partial) throw new Error(`a part of ${folder} cannot be read (such as its plans folder)`);
  if (phaseStartStatus(read.diskStatus) === null) throw new Error(`unknown disk status "${read.diskStatus}" in ${folder}`);
  return read.diskStatus;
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

  let disk: string;
  try {
    const order = Object.keys(STATUS_OF);
    disk = countedFolders(ctx, phase)
      .map((folder) => folderDiskStatus(ctx, folder))
      .reduce((most, next) => order.indexOf(next) > order.indexOf(most) ? next : most, DISK_STATUS.NO_DIRECTORY as string);
  } catch (error) {
    return gateUnreadable(true, {
      block: true, phase, status: null, disk_status: null, forced, message: `Phase ${phase}: ${reasonOf(error)}`,
    });
  }
  const status = STATUS_OF[disk];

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

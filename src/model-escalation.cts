/**
 * Model escalation record (#5328) — the one owner of the file
 * `resolve-execution --attempt N` writes and hooks/lib/agent-model-check.js reads.
 *
 * Single slot per agent type: `.gsd/model-escalation-<agent>.json` holds the model
 * an escalation resolved, when, and (when known) the session that asked for it.
 * The guard honours it for ESCALATION_WINDOW_MS, only for a model of the same tier family and, when both
 * sides know a session id, only in that session. Unauthenticated by design: a guard against drift, not a
 * security boundary.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ensureToolOwnedGsdDir } from './gsd-tool-dir.cjs';
import { realClock, type Clock } from './clock.cjs';
import { retryRenameSync, readBoundedRegularFile } from './shell-command-projection.cjs';
import { guardRecordRoot } from './project-context.cjs';
import { CLAUDE_AGENT_ALIASES, MODEL_ID_CHARSET_BODY, sanitizeModelForMessage } from './model-catalog.cjs';
import { escapeRegex } from './pattern.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5328: an `export =` module
import configFileReadMod = require('./config-file-read.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5328: an `export =` module
import modelResolverMod = require('./model-resolver.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5328: an `export =` module
import configLoaderMod = require('./config-loader.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5328: an `export =` module
import planningWorkspaceMod = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5328: an `export =` module
import unusableInputMod = require('./unusable-input.cjs');
import { resolveActiveRuntime } from './runtime-slash.cjs';

export const ESCALATION_WINDOW_MS = 10 * 60 * 1000;
/** Tolerated clock skew for a record stamped slightly in the future. */
export const ESCALATION_SKEW_MS = 5000;
/** An escalation record is a few hundred bytes; anything bigger is not ours. */
export const MAX_READ_BYTES = 64 * 1024;
/** The model-id charset is the Model Catalog Module's (a leaf); re-exported so the hook and gsd-tools keep one require. */
export { MODEL_ID_CHARSET_BODY, sanitizeModelForMessage };

/**
 * The stderr lines of the two guard warnings, formatted here (the one owner); a test compares a line with the
 * formatter's output. Every interpolated value is filtered on the way in, as in the hook's reason.
 */
export const formatNotWritten = (reason: string, model: string): string =>
  `gsd: model-escalation record not written: ${configFileReadMod.printablePath(reason)}; under hooks.agent_model_guard "deny" the guard blocks ${sanitizeModelForMessage(model)}`;
export const formatNotRecorded = (ws: string, reason?: string): string =>
  `gsd: --ws ${configFileReadMod.printablePath(ws)} not recorded for the Agent model guard${reason === undefined ? '' : `: ${configFileReadMod.printablePath(reason)}`}`;

/** The agent types the guard checks; also the only ones an escalation record is written for. */
export const GUARDED_AGENT_TYPES: ReadonlySet<string> = new Set(['gsd-executor', 'gsd-verifier', 'gsd-plan-checker', 'gsd-planner']);

export interface EscalationRecord {
  model: string;
  written_at: number;
  session?: string;
}

export const escalationFile = (root: string, agentType: string): string =>
  path.join(root, '.gsd', `model-escalation-${agentType}.json`);

/** The root a record for `cwd` lives at: guardRecordRoot, which hooks/lib/isolation-sentinel.js resolveSentinelRoot also asks, raw `cwd` on a resolution error. */
export function escalationRoot(cwd: string): string {
  try {
    return guardRecordRoot(cwd);
  } catch {
    return cwd;
  }
}

/**
 * `hooks.agent_model_guard` from the root `.planning/config.json` only, as strict JSON through readConfigFileBounded (the 1 MiB config cap), like the other
 * hooks.* keys; `skip` when absent, unreadable, oversized or unparseable. All but absent also report through warnUnusableInput.
 * The hook and resolve-execution both read it here.
 */
export function readGuardMode(root: string): { mode?: unknown; skip?: true } {
  const file = planningWorkspaceMod.rootConfigPath(root);
  try {
    const text = configFileReadMod.readConfigFileBounded(file);
    return text === null ? { skip: true } : { mode: ((JSON.parse(text) as { hooks?: Record<string, unknown> }).hooks || {})['agent_model_guard'] };
  } catch {
    unusableInputMod.warnUnusableInput({ reason: unusableInputMod.UNUSABLE_REASON.CONFIG_UNREADABLE, source: file });
    return { skip: true };
  }
}

/**
 * Does the Agent model guard apply at `root` under the current GSD_WORKSTREAM: it is on (readGuardMode), and the runtime of the
 * config the expected model resolves through (GSD_RUNTIME > config.runtime > marker) resolves native tier aliases. The hook
 * (per candidate workstream) and the `init --ws` warning both ask it here.
 */
export function guardApplies(root: string): boolean {
  const { mode, skip } = readGuardMode(root);
  return !skip && mode !== false &&
    modelResolverMod.hasNativeModelAliases(resolveActiveRuntime(configLoaderMod.loadConfig(root, { persist: false })));
}

function canonical(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}

/** The root a CLI run at `cwd` writes a guard record at; throws when --project-dir/--cwd point away from the session's working directory, whose root the hook reads. */
export function sessionRoot(cwd: string): string {
  // Compare canonical paths: process.cwd() is canonical, a --cwd naming the same project through a symlink (macOS /var) is not.
  const root = canonical(escalationRoot(cwd));
  const session = canonical(escalationRoot(process.cwd()));
  if (root !== session) throw new Error(`the project resolves to ${root}, but the Agent model guard reads at ${session}`);
  return root;
}

/**
 * Compare at tier-alias level: `claude-sonnet-4-6` and `sonnet` are the same. Only an exact alias (with an optional
 * `[..]` suffix) or a `claude-[digits-]<tier>` id names a tier; any other id is its own family. Tier names are the
 * catalog's CLAUDE_AGENT_ALIASES.
 */
const TIERS = [...CLAUDE_AGENT_ALIASES].map(escapeRegex).join('|');
const FAMILY_RES = [new RegExp(`^(${TIERS})(?:\\[[^\\]]*\\])?$`), new RegExp(`(?:^|[^a-z0-9])claude-(?:[0-9]+-)*(${TIERS})(?![a-z])`)];
export function modelFamily(model: unknown): string {
  const s = String(model).toLowerCase();
  return (FAMILY_RES[0].exec(s) ?? FAMILY_RES[1].exec(s))?.[1] ?? s;
}

/**
 * tmp + rename: a reader never sees a half-written file, and rename replaces a symlink planted at
 * `file` instead of following it. 'wx': nor is one at `tmp` followed. Not platformWriteSync: its
 * tmp-failure fallback writes `file` directly, which follows exactly that planted link.
 */
function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true }); // left by a crashed writer whose pid was reused
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    retryRenameSync(tmp, file); // Windows: a reader can hold `file` open briefly
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** The `.gsd/.gitignore` block of this writer; the directory checks and the merge are ensureToolOwnedGsdDir's (#5757). */
const GSD_IGNORE_BLOCK = { marker: '# gsd-core model guard', rules: ['/model-escalation-*', '/.gitignore', '/.gitignore.tmp-*'] } as const;

/**
 * Throws when the record cannot be written: a symlinked or redirected `.gsd`, or a symlinked `.gsd/.gitignore` (coded errors of
 * ensureToolOwnedGsdDir). Under hooks.agent_model_guard:'deny' a missing record blocks the escalated model, so the caller
 * (recordModelEscalation) reports it.
 */
export function writeEscalation(
  root: string, agentType: string, model: string, session?: string, clock: Pick<Clock, 'now'> = realClock,
): void {
  if (!GUARDED_AGENT_TYPES.has(agentType)) return; // also keeps agentType, a file name, from traversing
  ensureToolOwnedGsdDir(root, GSD_IGNORE_BLOCK);
  const rec: EscalationRecord = { model, written_at: clock.now(), ...(session ? { session } : {}) };
  writeAtomic(escalationFile(root, agentType), JSON.stringify(rec));
}

/** Parsed record, or null when absent, a symlink, non-regular, oversized or unparseable. */
export function readEscalation(root: string, agentType: string): EscalationRecord | null {
  // win32 has no O_NOFOLLOW: there the lstat alone refuses a link, and a swap after it needs repo write access, which forges a record anyway.
  try {
    const file = escalationFile(root, agentType);
    if (fs.lstatSync(file).isSymbolicLink()) return null;
    const text = readBoundedRegularFile(file, 'utf-8', MAX_READ_BYTES, true);
    return text === undefined ? null : JSON.parse(text) as EscalationRecord;
  } catch {
    return null;
  }
}

/** Does `rec` legitimise `passedModel` now, for the dispatching `session` (undefined = unknown)? */
export function escalationAllows(
  rec: EscalationRecord | null,
  passedModel: string,
  { now, session }: { now: number; session?: string },
): boolean {
  if (!rec || typeof rec.model !== 'string' || !Number.isFinite(rec.written_at)) return false;
  const age = now - rec.written_at;
  if (!(age > -ESCALATION_SKEW_MS && age < ESCALATION_WINDOW_MS)) return false;
  if (typeof rec.session === 'string' && session !== undefined && rec.session !== session) return false;
  return modelFamily(rec.model) === modelFamily(passedModel);
}

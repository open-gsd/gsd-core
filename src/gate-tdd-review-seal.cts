/**
 * The TDD review seal and the SUMMARY squash heuristic (#5354), split out of `gate-tdd-review-checkpoint`
 * so that gate module imports no io module. The only gate write is the seal under `--record`.
 *
 * The seal is `TDD-REVIEW-SEAL.json` in the phase directory: per plan, the RED and GREEN hashes, the tip and its
 * tree, and the plan file's digest, recorded before a squash merge (`sealCredit` checks each against git and the plan).
 * The seal is a record the branch author commits, not a proof: it binds to real commits, never to a key. Repo content is hostile: the seal and SUMMARY reads are bounded (a symlink, a non-regular file or
 * one over `REPO_TEXT_MAX_BYTES` is `unreadable`), the plan digest read is not, and the write goes through a temp file and a rename.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { evidenceFound, evidenceNone, evidenceFromError, evidenceUnreadable, isPlainObject, lstatEvidence, readBoundedTextEvidence, readTextEvidence, type Evidence } from './gate-evidence.cjs';
import { extractTaskCommitRefs, commitIsAncestor, commitIsKnown, peeledObject, isFullSha, subjectsOccurOnHead, GIT_UNANSWERED } from './gate-evaluation-scope.cjs';
import type { ProjectContext } from './project-context.cjs';
import { platformWriteSync, toPosixPath } from './shell-command-projection.cjs';
import { normalizeEol } from './text-lines.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- core-utils.cjs is an export= CommonJS module (#5354)
import coreUtilsMod = require('./core-utils.cjs');
const { summaryCandidates } = coreUtilsMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- capability-lock.cjs is an export= CommonJS module (#5354)
import capabilityLockMod = require('./capability-lock.cjs');
const { acquireLock, releaseLock } = capabilityLockMod;

export const SEAL_FILE = 'TDD-REVIEW-SEAL.json';
/** The seal failure texts a caller or a test compares against. */
export const SEAL_WHY = Object.freeze({
  ANCESTRY_UNANSWERED: 'git could not answer whether the commit is an ancestor',
  LOCK: `cannot lock ${SEAL_FILE}: another run holds it, or the lock file cannot be created`,
} as const);
/** `tip` and `tree` are the commit HEAD named and its tree when the seal was recorded; `plan` is the sha256 of the plan file then. */
export type SealEntry = { red: string; green: string; tip: string; tree: string; plan: string };
export type SealPlans = Record<string, Partial<SealEntry>>;

// Cap for repo-controlled text the gate reads (the seal and SUMMARY.md); a real one is a few KiB at most; anything bigger is not read (repo content, so hostile).
export const REPO_TEXT_MAX_BYTES = 64 * 1024;
/**
 * #5354: most distinct SUMMARY task commits probed per plan. The git spawns per plan:
 * - R is the number of repos the scope owner walks: 1, or the `planning.sub_repos` entries plus the root (at most MAX_SUB_REPOS + 1);
 * - each id costs at most R `git merge-base` and, when git does not know it, R `git rev-parse --verify`, plus one `git rev-parse --show-toplevel`
 *   per walk when `planning.sub_repos` is set; the loop stops at the first id that is not gone, so at most (2 * R + 2) * SUMMARY_REFS_MAX;
 * - one `git rev-parse --is-shallow-repository` per repo, at most once per run (the caller's `historyComplete` memo);
 * - when every id exists, per repo holding ids: one `git log --no-walk` over its ids, one for their commit times,
 *   one `git --version` and one `git log` over HEAD; plus, when R is above 1, two `git rev-parse --show-toplevel`
 *   and up to R * the number of ids `git rev-parse --verify` probes that find each id's repo.
 */
export const SUMMARY_REFS_MAX = 64;

const SEAL_FIELDS = ['red', 'green', 'tip', 'tree', 'plan'] as const;

function parseSeal(text: string): Evidence<SealPlans> {
  try {
    const top: unknown = JSON.parse(text);
    if (!isPlainObject(top)) return evidenceUnreadable(`${SEAL_FILE} is not a JSON object`, SEAL_FILE);
    if (top.plans === undefined) return evidenceUnreadable(`${SEAL_FILE} has no "plans" object`, SEAL_FILE);
    if (!isPlainObject(top.plans)) return evidenceUnreadable(`${SEAL_FILE} "plans" is not an object`, SEAL_FILE);
    for (const e of Object.values(top.plans)) {
      if (!isPlainObject(e) || SEAL_FIELDS.some((f) => e[f] !== undefined && typeof e[f] !== 'string')) {
        return evidenceUnreadable(`${SEAL_FILE} has a malformed plan entry`, SEAL_FILE);
      }
    }
    return evidenceFound(top.plans as SealPlans);
  } catch (err) {
    return evidenceFromError<SealPlans>(err, SEAL_FILE);
  }
}

function readBoundedText(file: string): Evidence<string> {
  return readBoundedTextEvidence(file, REPO_TEXT_MAX_BYTES);
}

/** #5354: per-plan RED/GREEN hashes recorded pre-squash. Absent is `none`; a malformed, oversize, non-regular or unreadable seal is `unreadable`. */
export function readSeal(phaseDir: string): Evidence<SealPlans> {
  const text = readBoundedText(path.join(phaseDir, SEAL_FILE));
  return text.kind === 'found' ? parseSeal(text.value) : text;
}

/**
 * Merge `evidence` into the phase's seal via temp file + rename, refusing an existing non-regular target (a symlink would redirect the write).
 * The read of the prior seal and the write run under one lock, so two overlapping `--record` runs (two worktrees, a re-run) do not drop each other's plan entries.
 * An `unreadable` prior seal is returned, not merged over: no earlier plan's credit is dropped. A held lock, an unexaminable or
 * non-regular target and a failed write are `unreadable` too (ADR-3473: a user-document defect never throws).
 */
export function writeSeal(phaseDir: string, evidence: Record<string, SealEntry>): Evidence<void> {
  const file = path.join(phaseDir, SEAL_FILE);
  const lock = acquireLock(`${file}.lock`, { waitForFresh: true });
  // `acquireLock` answers null for a held lock and for a lock file it cannot create alike, so the reason names both.
  if (!lock) return evidenceUnreadable(SEAL_WHY.LOCK, SEAL_FILE);
  try {
    const prior = readSeal(phaseDir);
    if (prior.kind === 'unreadable') return evidenceUnreadable(`${SEAL_FILE} cannot be read: ${prior.reason}`, SEAL_FILE);
    const st = lstatEvidence(file);
    if (st.kind === 'unreadable') return evidenceUnreadable(`${SEAL_FILE} cannot be examined: ${st.reason}`, SEAL_FILE);
    if (st.kind === 'found' && !st.value.isFile()) return evidenceUnreadable(`${SEAL_FILE} exists and is not a regular file`, SEAL_FILE);
    platformWriteSync(file, `${JSON.stringify({ plans: { ...(prior.kind === 'found' ? prior.value : {}), ...evidence } }, null, 2)}\n`, { atomic: true });
    return evidenceFound(undefined);
  } catch (err) {
    // An absent-looking code (ENOENT) on a write is no "absent seal": the write failed.
    const failed = evidenceFromError<void>(err, SEAL_FILE);
    return failed.kind === 'unreadable' ? failed : evidenceUnreadable(String(err), SEAL_FILE);
  } finally {
    releaseLock(lock);
  }
}

export type CommitReachability = 'reachable' | 'unreachable' | 'missing';

/**
 * Where commit `sha` stands against `of`: `reachable` or `unreachable` as the scope owner's `commitIsAncestor`
 * answers it, and `missing` when that answer is `null` and git does not know the object. `unreadable` means git could
 * not answer (a timeout, no git, an unsafe argument): not a "no".
 */
export function commitReachability(ctx: ProjectContext, sha: string, of: string): Evidence<CommitReachability> {
  const ancestor = commitIsAncestor(ctx, sha, of);
  if (ancestor !== null) return evidenceFound<CommitReachability>(ancestor ? 'reachable' : 'unreachable');
  const known = commitIsKnown(ctx, sha);
  if (known.kind === 'found' && !known.value) return evidenceFound<CommitReachability>('missing');
  return evidenceUnreadable(known.kind === 'unreadable' ? known.reason : SEAL_WHY.ANCESTRY_UNANSWERED, sha);
}

/**
 * Whether a commit is gone (squashed away): git knows it and says it is not an ancestor of HEAD, in a complete
 * history. A shallow clone cuts reachable commits off too, so there it is never gone. A `missing` object is not gone
 * either: a hash git has never seen cannot be told from a forged one (a clone that never fetched the branch reads
 * `NotEvaluable` through the shallow rule or fails). `unreadable` (git could not answer) and `reachable` are not gone.
 * The one place that reads a `commitReachability` answer as "squashed", for the seal and for the SUMMARY task commits.
 */
export function commitIsGone(reach: Evidence<CommitReachability>, historyComplete: () => boolean): boolean {
  return reach.kind === 'found' && reach.value === 'unreachable' && historyComplete();
}

/**
 * The sha256 of the plan file the seal binds to, or why the plan cannot be read. The gate reads plans
 * unbounded (a plan is not `REPO_TEXT_MAX_BYTES`-capped), so the digest does too. CRLF counts as LF: a Windows
 * checkout with `core.autocrlf` rewrites a squashed-in plan, and the seal was recorded from the LF form.
 */
export function planDigest(planPath: string): Evidence<string> {
  const text = readTextEvidence(planPath);
  return text.kind === 'found' ? evidenceFound(createHash('sha256').update(normalizeEol(text.value)).digest('hex')) : text;
}

/** Two distinct 40-hex names: the one shape rule for a seal's RED and GREEN. */
export function isSealPair(e: { red?: unknown; green?: unknown }): boolean {
  return isFullSha(e.red) && isFullSha(e.green) && e.red !== e.green;
}

function completeEntry(entry: Partial<SealEntry>): SealEntry | undefined {
  const { red, green, tip, tree, plan } = entry;
  if (!isSealPair(entry) || !isFullSha(tip) || !isFullSha(tree) || typeof plan !== 'string') return undefined;
  return { red: red as string, green: green as string, tip, tree, plan };
}

/** RED precedes GREEN on the sealed tip, and the tip's tree and the plan file match what `--record` saw. */
function sealHolds(ctx: ProjectContext, planPath: string, e: SealEntry): Evidence<SealEntry> {
  const refused = (why: string): Evidence<SealEntry> => evidenceUnreadable(why, SEAL_FILE);
  const order = [commitIsAncestor(ctx, e.red, e.green), commitIsAncestor(ctx, e.green, e.tip)];
  if (order.some((o) => o !== true)) return refused(order.includes(null) ? GIT_UNANSWERED : 'git does not show RED, GREEN and the tip in order');
  const peeled = peeledObject(ctx, e.tip, 'tree');
  if (peeled.kind !== 'found' || peeled.value !== e.tree) return refused(peeled.kind === 'unreadable' ? peeled.reason : 'its tree does not match the tip');
  const digest = planDigest(planPath);
  if (digest.kind !== 'found' || digest.value !== e.plan) return refused(digest.kind === 'unreadable' ? digest.reason : 'the plan file does not match its digest');
  return evidenceFound(e);
}

/**
 * The entry a repeated `--record` leaves as it is: the same live RED and GREEN, a tip still on HEAD, and `sealHolds`.
 * Without it each run would seal the HEAD its own seal commit moved.
 */
export function keptSeal(ctx: ProjectContext, planPath: string, entry: Partial<SealEntry> | undefined, pair: { red: string; green: string }): SealEntry | undefined {
  const prior = entry && completeEntry(entry);
  if (!prior || prior.red !== pair.red || prior.green !== pair.green || commitIsAncestor(ctx, prior.tip, 'HEAD') !== true) return undefined;
  return sealHolds(ctx, planPath, prior).kind === 'found' ? prior : undefined;
}

/**
 * #5354: the seal entry when it credits a squashed plan; `none` for no entry; else `unreadable` with the reason it was
 * not applied. The entry earns credit only when every hash is a commit (or tree) git knows, `sealHolds`, and RED is off
 * HEAD (a commit that is on HEAD was not squashed). A hash git does not know is no credit: only a shallow clone may
 * lack them, and the caller reports that as `NotEvaluable`.
 */
export function sealCredit(ctx: ProjectContext, planPath: string, entry: Partial<SealEntry> | undefined, historyComplete: () => boolean): Evidence<SealEntry> {
  if (entry === undefined) return evidenceNone();
  const refused = (why: string): Evidence<SealEntry> => evidenceUnreadable(why, SEAL_FILE);
  const complete = completeEntry(entry);
  if (!complete) return refused('it does not hold two distinct 40-hex red and green, a tip, a tree and a plan digest');
  const reach = commitReachability(ctx, complete.red, 'HEAD');
  if (!commitIsGone(reach, historyComplete)) return refused(reach.kind === 'unreadable' ? reach.reason : 'git does not show its RED as squashed away');
  return sealHolds(ctx, planPath, complete);
}

/**
 * #5354: a plan was squashed away when it has no live plan commit and no seal entry, and its SUMMARY
 * names task commits git knows, none of which is reachable from HEAD, in a complete history. A hash git
 * does not know is an ordinary failure: a fabricated id cannot be told from a garbage-collected one, and a
 * SUMMARY is repo content that must not buy an escape from the gate.
 *
 * The first existing candidate name (`summaryCandidates`) decides. These are ordinary failures: an
 * unreadable SUMMARY (a symlink, a non-regular file, or over `REPO_TEXT_MAX_BYTES`), no SUMMARY, no listed
 * hash, more than SUMMARY_REFS_MAX distinct hashes, any reachable hash and any unknown hash.
 *
 * When the subject of every listed commit still occurs on a commit reachable from HEAD but not from the refs,
 * a rebase or amend rewrote the plan; it was not squashed. Squash evidence for a plan whose task subjects
 * survive is the seal (`--record` before the squash), which `planRow` reads first.
 */
export function summaryCommitsAllUnreachable(ctx: ProjectContext, phaseDir: string, planPath: string, historyComplete: () => boolean): Evidence<boolean> {
  const rel = toPosixPath(path.relative(phaseDir, planPath));
  for (const candidate of summaryCandidates(rel)) {
    const summary = readBoundedText(path.join(phaseDir, candidate));
    if (summary.kind === 'none') continue;
    if (summary.kind === 'unreadable') return evidenceUnreadable(summary.reason, candidate);
    const refs = [...new Set(extractTaskCommitRefs(summary.value))];
    if (refs.length === 0) return evidenceFound(false);
    // More refs than the cap is an ordinary failure: SUMMARY.md is repo content and must not buy unbounded git spawns.
    if (refs.length > SUMMARY_REFS_MAX) return evidenceUnreadable(`it lists more than ${SUMMARY_REFS_MAX} task commits`, candidate);
    // Stop at the first ref that is not gone (reachable, unknown, or git could not answer): the plan is then an ordinary failure.
    for (const id of refs) {
      const reach = commitReachability(ctx, id, 'HEAD');
      if (reach.kind === 'unreadable') return reach;
      if (reach.kind === 'found' && reach.value === 'missing') return evidenceUnreadable('git does not know a task commit it lists', candidate);
      if (!commitIsGone(reach, historyComplete)) return evidenceFound(false);
    }
    // Squashed only when some subject is gone from HEAD; a failed lookup (`unreadable`) leans to FAIL, like rewritten.
    const occurs = subjectsOccurOnHead(ctx, refs);
    return occurs.kind === 'found' ? evidenceFound(!occurs.value) : occurs;
  }
  return evidenceFound(false);
}

/**
 * Lane evidence — the one owner of the #5019 persisted external-reviewer evidence
 * (write, read, clear).
 *
 * `code-review` persists the evidence block at dispatch (`lane-evidence-persist`);
 * `code-review-fix` re-surfaces it per re-review (`lane-evidence-read`); both workflows remove it
 * (`lane-evidence-clear`). State lives in `${TMPDIR}/gsd-review-lane-evidence-<key>`, keyed to the
 * review file, never in the project or its git metadata. Content: `<suffix>\n<auto|once>\n<block>`,
 * where `<suffix>` is the 6-char mktemp suffix of the lane scratch dir
 * `${TMPDIR}/gsd-review-lanes-<suffix>` and `auto` keeps both for the `--fix --auto` loop.
 * STATE_RE is the only parser of the file; persist checks the header it would write against
 * STATE_RE, whole. The suffix is data read back from disk, never a path: only a 6-char
 * alphanumeric value names a directory, and a symlinked or foreign-owned entry is skipped, so no
 * value reaches outside TMPDIR.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { retryRenameSync } from './shell-command-projection.cjs';
import { assertWriteAllowed } from './write-target.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5019 CJS interop
import io = require('./io.cjs');

const { ERROR_REASON } = io;
type Report = (msg: string, reason?: (typeof ERROR_REASON)[keyof typeof ERROR_REASON]) => void;
/** `code` of the error persistLaneEvidence throws for a bad suffix or mode. */
export const LANE_EVIDENCE_USAGE = 'LANE_EVIDENCE_USAGE';

// The header only; the block is the rest of the file.
const STATE_RE = /^([A-Za-z0-9]{6})\n(auto|once)\n/;
const MAX_AGE_MS = 360 * 60000; // a state idle for 6h is a crashed earlier run's leftover
/** The name of a folder of the lanes, before its random part. */
export const LANE_DIR_PREFIX = 'gsd-review-lanes-';

export const defaultTmp = (): string => process.env.TMPDIR || (process.platform === 'win32' ? os.tmpdir() : '/tmp');

export function laneStatePath(reviewPath: string, tmpDir: string = defaultTmp()): string {
  const key = crypto.createHash('sha256').update(path.resolve(reviewPath)).digest('hex').slice(0, 16);
  return path.join(tmpDir, `gsd-review-lane-evidence-${key}`);
}

const ownedByCurrentUser = (st: fs.Stats): boolean => process.platform === 'win32' || st.uid === process.getuid!();

/** The lane dir `suffix` names under tmpDir, or null unless it is a real directory we own. */
function ownedLaneDir(tmpDir: string, suffix: string): string | null {
  const dir = path.join(tmpDir, LANE_DIR_PREFIX + suffix);
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() && ownedByCurrentUser(st) ? dir : null;
  } catch { return null; } // missing: nothing to act on
}
/** False only when removing an owned lane dir failed: its suffix lives in the state,
 *  so the caller must keep the state. */
function removeLaneDir(tmpDir: string, suffix: string): boolean {
  const dir = ownedLaneDir(tmpDir, suffix);
  if (!dir) return true;
  try { fs.rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; }
}

/** The parsed state, or null when absent. A present state that is not a regular file we own,
 *  or is malformed, is `rejected`. */
function loadState(file: string): { suffix: string; mode: string; block: string; mtimeMs: number } | 'rejected' | null {
  let st: fs.Stats;
  try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile() || !ownedByCurrentUser(st)) return 'rejected';
  let text: string;
  // a race or EACCES fails soft, like clear
  try { text = fs.readFileSync(file, 'utf8'); } catch { return 'rejected'; }
  const m = STATE_RE.exec(text);
  return m ? { suffix: m[1], mode: m[2], block: text.slice(m[0].length), mtimeMs: st.mtimeMs } : 'rejected';
}

export function persistLaneEvidence(reviewPath: string, suffix: string, mode: string, block: string, tmpDir: string = defaultTmp()): void {
  const header = `${suffix}\n${mode}\n`;
  if (STATE_RE.exec(header)?.[0] !== header) {
    throw Object.assign(new Error('Usage: lane-evidence-persist <review-path> <suffix: 6 alphanumeric chars> <auto|once>, block on stdin'), { code: LANE_EVIDENCE_USAGE });
  }
  // no evidence cites the dir, so nothing may keep it
  if (block === '') { removeLaneDir(tmpDir, suffix); return; }
  const file = laneStatePath(reviewPath, tmpDir);
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${header}${block}`, { mode: 0o600, flag: 'wx' });
    retryRenameSync(tmp, file);
  } catch {
    // The initial reviewer still cites the lane dir, so keep it.
    process.stderr.write(`Warning: could not persist lane evidence to ${file}; keeping the lane dir.\n`);
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
  }
}

/** The stored block, or '' when there is no usable state. */
export function readLaneEvidence(reviewPath: string, tmpDir: string = defaultTmp(), now: () => number = Date.now): string {
  const file = laneStatePath(reviewPath, tmpDir);
  const s = loadState(file);
  if (s === null) return '';
  if (s !== 'rejected' && s.mode === 'auto' && now() - s.mtimeMs < MAX_AGE_MS && ownedLaneDir(tmpDir, s.suffix)) {
    // freshness refresh is best effort
    try { const t = new Date(now()); fs.utimesSync(file, t, t); } catch { /* ignored */ }
    return s.block;
  }
  process.stderr.write(`Warning: lane evidence ${file} rejected (idle for 6h, a once state, ` +
    `a file we do not own, malformed, a missing lane dir, or a symlink); re-reviewing without it.\n`);
  return '';
}

export function clearLaneEvidence(reviewPath: string, opts: { keepAuto?: boolean; tmpDir?: string } = {}): void {
  const tmpDir = opts.tmpDir ?? defaultTmp();
  const file = laneStatePath(reviewPath, tmpDir);
  try {
    const s = loadState(file);
    if (s === null) return;
    // a state we do not own is another user's: leave it (and what it names) alone
    if (s !== 'rejected') {
      if (opts.keepAuto && s.mode === 'auto') return;
      if (!removeLaneDir(tmpDir, s.suffix)) return;
    } else if (!ownedByCurrentUser(fs.lstatSync(file))) return;
    fs.rmSync(file, { force: true });
  } catch { /* best effort: the fences ran with no `set -e` */ }
}

/**
 * CLI arm for `gsd-tools lane-evidence-persist <review-path> <suffix> <auto|once>`;
 * the block comes on stdin.
 */
export function cmdLaneEvidencePersist(args: string[], error: Report): void {
  const [reviewPath, suffix, mode] = args;
  if (!reviewPath || !suffix || !mode) { error('Usage: lane-evidence-persist <review-path> <suffix> <auto|once>', ERROR_REASON.USAGE); return; }
  // The call names no place here, so the check of the call saw none. `TMPDIR` can name any folder (#7878).
  assertWriteAllowed('scratch', defaultTmp(), process.cwd());
  let block: string;
  try { block = fs.readFileSync(0).toString('utf8'); } catch (e) {
    // The reviewer may still cite the lane dir, so keep it now; a `once` state (read ignores it)
    // lets the clear in commit_review find and remove it later. Recorded before `error`, which may
    // exit. A bad suffix throws: nothing to record.
    try { persistLaneEvidence(reviewPath, suffix, 'once', 'unreadable'); } catch { /* ignored */ }
    error(`lane-evidence-persist: could not read the block from stdin: ${(e as Error).message}`);
    return;
  }
  try { persistLaneEvidence(reviewPath, suffix, mode, block); } catch (e) { error((e as Error).message, ERROR_REASON.USAGE); }
}

/** CLI arm for `gsd-tools lane-evidence-read <review-path>`. */
export function cmdLaneEvidenceRead(reviewPath: string | undefined, error: Report): void {
  if (!reviewPath) { error('Usage: lane-evidence-read <review-path>', ERROR_REASON.USAGE); return; }
  process.stdout.write(readLaneEvidence(reviewPath));
}

/** CLI arm for `gsd-tools lane-evidence-clear <review-path> [--keep-auto]`;
 *  the router parsed the flag. */
export function cmdLaneEvidenceClear(reviewPath: string | undefined, keepAuto: boolean | undefined, error: Report): void {
  if (!reviewPath) { error('Usage: lane-evidence-clear <review-path> [--keep-auto]', ERROR_REASON.USAGE); return; }
  clearLaneEvidence(reviewPath, { keepAuto: keepAuto === true });
}

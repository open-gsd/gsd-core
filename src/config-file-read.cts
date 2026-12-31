/**
 * Config File Read — the single bounded reader for a project or workstream config.json (#5759)
 *
 * A config.json can be planted as a FIFO or device: a plain readFileSync opens it
 * blocking and waits forever for a writer. Every read of a config.json in src/ goes through
 * `readConfigFileBounded`, so the loader, the resolve-model omit check, and the many
 * direct "read one key" helpers cannot diverge on how a non-regular or oversized file is treated.
 *
 * Leaf module: it imports only node:fs and ./capability-ledger.cjs (itself a node-builtins-only leaf), so
 * planning-workspace, config-loader and every other reader can import it without a require cycle.
 *
 * Dependencies (leaf modules only):
 *   - ./capability-ledger.cjs (readSmallRegularFile — non-blocking open, fstat regular-file check, size cap)
 */

import fs from 'node:fs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import capabilityLedgerMod = require('./capability-ledger.cjs');
const { readSmallRegularFile, readSmallRegularFileBuffer } = capabilityLedgerMod;

/**
 * Largest config.json any reader will read (#5759). Real configs are a few KB; 1 MiB
 * is generous enough that no legitimate config is refused. A larger file is reported
 * unusable (EFBIG) rather than read whole.
 */
const CONFIG_MAX_BYTES = 1024 * 1024;

/** #7948: the MCP server sets this variable for each command that it starts. */
const MCP_CALL_ENV = 'GSD_MCP_CALL';

/**
 * #7948: the text of a config.json that holds `config`, and why an MCP call does not write it, or null. The readers
 * ignore a larger file. `end` is what the file holds after the JSON, so the size is the one of the written file.
 */
function configJsonText(config: unknown, end: '' | '\n'): { text: string; refusal: string | null } {
  const text = JSON.stringify(config, null, 2) + end;
  if (!process.env[MCP_CALL_ENV] || Buffer.byteLength(text) <= CONFIG_MAX_BYTES) return { text, refusal: null };
  const refusal = `The new config.json would be larger than ${CONFIG_MAX_BYTES} bytes. GSD does not read a larger `
    + 'config.json, so MCP does not write it.';
  return { text, refusal };
}

/**
 * Read a config.json as a bounded regular file (#5759). Opens non-blocking and fstats the
 * fd, so a FIFO or device with no writer is refused instead of blocking open(2) forever.
 * Returns the UTF-8 text, or null when the file is absent (ENOENT); throws a LedgerIOError
 * carrying `.code` (ENXIO FIFO/device, EISDIR directory, EFBIG over CONFIG_MAX_BYTES, or the
 * errno) for every other condition.
 */
function readConfigFileBounded(filePath: string): string | null {
  return readSmallRegularFile(filePath, CONFIG_MAX_BYTES);
}

const NOT_UTF8 = 'the file is not valid UTF-8';

/** The code `readConfigFileForWrite` puts on a link whose target does not exist. */
const DANGLING_LINK = 'EDANGLING';

/**
 * #7517: `readConfigFileBounded` for a caller that writes the file back. Bytes that are not UTF-8 decode to U+FFFD,
 * which the write would put in their place, so they are refused with an Error that says `NOT_UTF8` and carries no
 * `code`. A leading BOM stays in the text, as `readConfigFileBounded` leaves it.
 */
function readConfigFileForWrite(filePath: string): string | null {
  const bytes = readSmallRegularFileBuffer(filePath, CONFIG_MAX_BYTES);
  if (bytes === null) {
    // A link to nothing reads as no file, and a write through it would create whatever it names.
    if (fs.lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw Object.assign(new Error(`${DANGLING_LINK}: the file is a link to nothing`), { code: DANGLING_LINK });
    }
    return null;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(NOT_UTF8);
  }
  return bytes.toString('utf8');
}

/**
 * Why `absPath` — looked up on the REAL file system — must not be read blindly: it exists but is
 * not a regular file (FIFO, device, socket, directory) or is larger than CONFIG_MAX_BYTES.
 * Returns null when it is a regular file within the cap, and also when it cannot be stat'ed
 * (absent, or not on the real file system at all, as with an installer fake-fs adapter), so the
 * caller's own read decides. stat(2) follows links and never opens, so it cannot block. This is
 * the guard for readers that must go through an injected fs seam and so cannot use
 * `readConfigFileBounded`; it is a check-then-read, not the descriptor-bound read. Residual
 * race: the install-fs adapter exposes `openSync`/`readSync` with string flags (no O_NONBLOCK)
 * and no `fstatSync`, so the check cannot be bound to the descriptor that is read; a path
 * swapped for a FIFO between this stat and the adapter's read can still block. Closing that
 * needs `fstatSync` and numeric open flags on the adapter.
 */
function unboundedConfigFileReason(absPath: string): string | null {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return 'not a regular file';
    if (st.size > CONFIG_MAX_BYTES) return `larger than ${CONFIG_MAX_BYTES} bytes`;
  } catch { /* absent or not on the real fs — the caller's read decides */ }
  return null;
}

/**
 * A path as printed to a terminal: C0 controls, DEL and C1 controls (general category Cc) become
 * `\xNN`; every other format (Cf), line/paragraph separator (Zl, Zp) and lone-surrogate (Cs)
 * character — zero-width and bidirectional controls, soft hyphen, tag characters — becomes
 * `\uNNNN` (`\u{N...}` above the BMP). A directory
 * name can carry ESC (or a C1 CSI), and a path written to stderr verbatim is a terminal-escape
 * injection through that name.
 */
function printablePath(p: string): string {
  return p.replace(
    new RegExp('[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}]', 'gu'),
    (c) => {
      const code = c.codePointAt(0) as number;
      const hex = code.toString(16).padStart(4, '0');
      if (/\p{Cc}/u.test(c)) return `\\x${hex.slice(-2)}`; // C0, DEL, C1 (all <= 0xff)
      return code > 0xffff ? `\\u{${hex}}` : `\\u${hex}`; // format, separator, lone surrogate
    },
  );
}

/**
 * What to print for an error from reading and parsing JSON (#7417). V8's SyntaxError message quotes the
 * source text, which in a config.json can be an API key, so a syntax error gets fixed text naming
 * `subject`. Every other error (FIFO, too large, permission) keeps its own message.
 */
function jsonErrorMessage(err: unknown, subject: 'file' | 'argument'): string {
  return err instanceof SyntaxError ? `the ${subject} is not valid JSON` : (err as Error).message;
}

/**
 * #7517: what to print for a read that failed with an error code, or null when `err` has none (a syntax error). The
 * error's own message repeats the path unescaped, so only the code is used.
 */
function readFailureReason(err: unknown): string | null {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === DANGLING_LINK) return 'the file is a link to nothing';
  return code ? `the file could not be read (${code})` : null;
}

const NOT_A_JSON_OBJECT = 'does not hold a JSON object';

/**
 * #7517: why a parsed config.json cannot be written back, or null when it can: only a JSON object keeps the keys a
 * writer sets on it. Shared by config-set, `capability set`, migrate-config, the loader and the roadmap migration.
 */
function configShapeError(value: unknown): string | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? null
    : `the file ${NOT_A_JSON_OBJECT}`;
}

export = {
  CONFIG_MAX_BYTES,
  MCP_CALL_ENV,
  configJsonText,
  configShapeError,
  readFailureReason,
  NOT_A_JSON_OBJECT,
  NOT_UTF8,
  readConfigFileBounded,
  readConfigFileForWrite,
  unboundedConfigFileReason,
  printablePath,
  jsonErrorMessage,
};

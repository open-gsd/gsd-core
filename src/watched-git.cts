/**
 * Watched Git Module (#7318)
 *
 * Ends a git command that may take any time, `worktree remove` above all, only when the watched folder stops
 * getting smaller. `runWatchedGit` is synchronous: it waits for a monitor process (this file, `--monitor`),
 * which runs git and a looker process (`--look`) that counts the folder's entries. The monitor makes no file
 * system call on that folder, so a hung disk cannot hold it. Over `stallMs`, git is stalled on:
 *   silence: no finished count and no walk passing its furthest point (a dead disk, or no looker);
 *   no progress: no finished count lower than every count since its looker started, decided when a walk finishes.
 * The looker remembers what it read, so a folder it cannot read for a while does not change its count
 * (`createEntryCounter`). A looker that is started again remembers nothing: its first count, which may be higher
 * than the old lowest, replaces the one to get below and never restarts the window. With the window passed it does
 * not end git, and only one such first count is waited out until a looker reports a lower count than it did before.
 * A monitor that started and is lost leaves git with nobody to end it: the result says it may still run.
 */

import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gitProcessEnv, toSpawnResult, type SpawnResultOutput } from './shell-command-projection.cjs';
import { readOnlyGitEnv } from './read-only-git-env.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 cli-exit.cts is an `export =` module
import cliExitModule = require('./cli-exit.cjs');

const { runMain, writeAllSync } = cliExitModule;

/** A folder that gets no smaller for this long is stalled. There is no limit on the total time. */
export const REMOVE_STALL_MS = 60_000;
/** How long after git starts, and after a walk ends, the looker looks again. */
export const REMOVE_LOOK_MS = 10_000;
const OUTPUT_LIMIT_BYTES = 64 * 1024;
const ANSWER_LIMIT_BYTES = 4 * 1024 * 1024;

export interface WatchOptions {
  dir: string;
  stallMs?: number;
  lookMs?: number;
}

export type WatchedGitResult = SpawnResultOutput & {
  /** The folder stopped getting smaller and git was told to stop. */
  stalled: boolean;
  /** Git may still be running: it had not exited one look interval after the kill, or its monitor was lost. */
  stillRunning: boolean;
  /** A walk of the folder finished at least once. */
  counted: boolean;
};

export interface MonitorAnswer {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error: { code?: string; message: string } | null;
  stalled: boolean;
  stillRunning: boolean;
  counted: boolean;
}

interface ChildStream {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  destroy(): unknown;
}

export interface WatchedChild {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdout: ChildStream | null;
  stderr: ChildStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  unref(): void;
  on(event: 'exit' | 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown;
}

export interface MonitorDeps {
  spawnGit: () => WatchedChild;
  spawnLooker: () => WatchedChild;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: never) => void;
}

/** Keeps the first OUTPUT_LIMIT_BYTES of a stream and reads the rest away. */
function collect(stream: ChildStream | null): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on('data', (chunk) => {
    const bytes = Buffer.from(chunk).subarray(0, OUTPUT_LIMIT_BYTES - size);
    if (bytes.length === 0) return;
    chunks.push(bytes);
    size += bytes.length;
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

/** Lets the process end while `child` is still there, whether or not it could be killed. */
function release(child: WatchedChild): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

/** Runs git to its end, or to a stall. Resolves once; never rejects for anything git or the looker does. */
export function monitorGit(windows: { stallMs: number; lookMs: number }, deps: MonitorDeps): Promise<MonitorAnswer> {
  return new Promise((resolve) => {
    const timers = new Map<string, unknown>();
    const cancel = (name: string): void => {
      const handle = timers.get(name);
      if (handle !== undefined) deps.clearTimeout(handle as never);
      timers.delete(name);
    };
    const later = (name: string, ms: number, fn: () => void): void => {
      cancel(name);
      timers.set(name, deps.setTimeout(fn, ms));
    };

    let done = false;
    let stalled = false;
    let exited = false;
    let looker: WatchedChild | null = null;
    /** The total to get below. */
    let lowest: number | null = null;
    /** The looker has not reported a total yet: it remembers nothing of what the one before it read. */
    let newLooker = true;
    /** `stallMs` have passed since the last finished count that was a new lowest (or the first one). */
    let windowPassed = false;
    /** A new looker's first total has already been waited out since the last progress. */
    let excused = false;
    let furthest = 0;

    const git = deps.spawnGit();
    const stdout = collect(git.stdout);
    const stderr = collect(git.stderr);

    const stopLooker = (): void => {
      cancel('look');
      if (!looker) return;
      const running = looker;
      looker = null;
      running.kill('SIGKILL');
      release(running);
    };
    const finish = (status: number | null, signal: NodeJS.Signals | null, extra: Partial<MonitorAnswer> = {}): void => {
      if (done) return;
      done = true;
      for (const name of [...timers.keys()]) cancel(name);
      stopLooker();
      const answer = { status, signal, stdout: stdout(), stderr: stderr(), error: null, stalled, stillRunning: false, counted: lowest !== null, ...extra };
      release(git);
      resolve(answer);
    };

    const onStall = (): void => {
      // Git that has already exited is not stalled; its exit event ends the run.
      if (git.exitCode !== null || git.signalCode !== null) return;
      stalled = true;
      cancel('silence');
      cancel('window');
      stopLooker();
      git.kill('SIGKILL');
      later('kill', windows.lookMs, () => finish(null, null, { stillRunning: true }));
    };
    const heard = (): void => later('silence', windows.stallMs, onStall);
    const startWindow = (): void => {
      windowPassed = false;
      later('window', windows.stallMs, () => { windowPassed = true; });
    };

    const onLine = (line: string): void => {
      // Lines can follow, in the same chunk, the one that declared the stall.
      if (stalled) return;
      let message: { walking?: unknown; total?: unknown };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        return;
      }
      if (typeof message?.total === 'number' && Number.isFinite(message.total)) {
        heard();
        furthest = 0;
        // A looker started again cannot be compared with the one before it: its first total replaces the one to
        // get below and proves nothing. With the window passed, one such total is waited out until progress.
        const startedAgain = newLooker && lowest !== null;
        newLooker = false;
        if (startedAgain) {
          lowest = message.total;
          if (!windowPassed) return;
          if (excused) onStall();
          excused = true;
        } else if (lowest === null || message.total < lowest) {
          lowest = message.total;
          excused = false;
          startWindow();
        } else if (windowPassed) {
          onStall();
        }
      } else if (typeof message?.walking === 'number' && message.walking > furthest) {
        furthest = message.walking;
        heard();
      }
    };

    const startLooker = (): void => {
      let child: WatchedChild;
      try {
        child = deps.spawnLooker();
      } catch {
        later('look', windows.lookMs, startLooker);
        return;
      }
      looker = child;
      newLooker = true;
      let pending = '';
      child.stdout?.on('data', (chunk) => {
        if (looker !== child || done) return;
        const lines = (pending + String(chunk)).split('\n');
        pending = (lines.pop() ?? '').slice(-200);
        lines.forEach(onLine);
      });
      // A looker that dies is not progress and no reason to kill git: start another one.
      const died = (): void => {
        if (looker !== child || done) return;
        looker = null;
        release(child);
        later('look', windows.lookMs, startLooker);
      };
      child.on('exit', died);
      child.on('error', died);
    };

    git.on('error', (err) => {
      // After a stall the only error left is a kill that failed; the kill timer ends that run.
      if (stalled) return;
      finish(null, null, { error: { code: err.code, message: err.message } });
    });
    git.on('exit', (code, signal) => {
      exited = true;
      // Git that exits by itself wins over a stall declared a moment before.
      if (stalled && signal === null) stalled = false;
      cancel('silence');
      cancel('window');
      cancel('kill');
      stopLooker();
      if (stalled) finish(code, signal);
      // Something git started may still hold its pipes, so `close` gets one look interval.
      else later('close', windows.lookMs, () => finish(code, signal));
    });
    git.on('close', (code, signal) => {
      if (exited) finish(code, signal);
    });

    heard();
    later('look', windows.lookMs, startLooker);
  });
}

/** A folder as it was last read: its number of entries and the names of its child folders. */
interface Listing {
  entries: number;
  folders: string[];
}

/**
 * One folder's entries. A file system that gives no entry types makes the typed readdir lstat every entry, and it
 * fails for one that git deletes in between. That says nothing about the folder, so after any failed typed read the
 * names are read alone (an error there is the folder's own) and lstatted one by one, each with a step. An entry
 * that is gone is left out; one that cannot be lstatted is counted and walked like a folder.
 */
function listFolder(folder: string, step: () => void): Listing {
  try {
    const entries = fs.readdirSync(folder, { withFileTypes: true });
    return { entries: entries.length, folders: entries.filter((e) => e.isDirectory()).map((e) => e.name) };
  } catch {
    const listing: Listing = { entries: 0, folders: [] };
    for (const name of fs.readdirSync(folder)) {
      step();
      try {
        if (fs.lstatSync(path.join(folder, name)).isDirectory()) listing.folders.push(name);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        listing.folders.push(name);
      }
      listing.entries += 1;
    }
    return listing;
  }
}

/**
 * Counts the entries under `dir`, again at every call, and remembers each folder's last good listing. A folder
 * that cannot be read (any error but ENOENT and ENOTDIR) counts with that listing and its child folders are still
 * walked, so a failed read never lowers the number. A folder that is gone counts as 0 and is forgotten. A folder
 * the first walk could not read, or one below it, is no new file when it is read at last: what is found in it then
 * is taken off the number from there on, which can put the number below zero. A folder that appears later counts
 * like any new file. The result is null while `dir` itself has never been read.
 * Deletions in a folder that stays unreadable do not show, which is accepted: git has to list a folder to delete
 * in it, as the same user, so a folder git works in for a whole stall window is readable here too.
 * A folder is read only when lstat says, right before, that it is a real directory, so no symlink or junction, `dir`
 * included, is followed (a parent swapped for a link later is; only a count leaves the looker). `onStep` gets a number
 * that rises by one per entry and folder, so a walk over empty or vanishing folders is heard too. A folder is listed
 * in one call, as an open handle can make git's rmdir fail on Windows; without entry types that call lstats the whole
 * folder in silence (names are read one by one only after it fails), so a huge flat folder there can look stalled.
 */
export function createEntryCounter(dir: string): (onStep?: (steps: number) => void) => number | null {
  let listings = new Map<string, Listing>();
  /** Folders never read so far whose content, once read, is not new. */
  let unseen = new Set<string>();
  /** Entries found by late first reads. */
  let found = 0;
  let first = true;

  return (onStep = () => {}) => {
    const nextListings = new Map<string, Listing>();
    const nextUnseen = new Set<string>();
    const stack: { folder: string; late: boolean }[] = [{ folder: dir, late: false }];
    let total = 0;
    let steps = 0;
    const step = (): void => { onStep(steps += 1); };

    while (stack.length > 0) {
      const { folder, late } = stack.pop() as { folder: string; late: boolean };
      const known = listings.get(folder);
      const notNew = late || unseen.has(folder);
      let listing: Listing | undefined;
      let childrenLate = false;
      try {
        if (fs.lstatSync(folder).isDirectory()) {
          listing = listFolder(folder, step);
          if (!known && notNew) {
            found += listing.entries;
            childrenLate = true;
          }
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          listing = known;
          if (!known && (first || notNew)) nextUnseen.add(folder);
        }
      }
      step();
      if (!listing) continue;
      nextListings.set(folder, listing);
      total += listing.entries;
      for (let i = 0; i < listing.entries; i += 1) step();
      for (const name of listing.folders) stack.push({ folder: path.join(folder, name), late: childrenLate });
    }

    // The top folder was never read: no number yet, and the walk that gives one is still the first.
    if (first && nextUnseen.has(dir)) return null;
    listings = nextListings;
    unseen = nextUnseen;
    first = false;
    return total - found;
  };
}

/**
 * The monitor's side of one call. `program` is git everywhere but in a test that needs a program which hangs.
 */
interface MonitorRequest {
  program: string;
  args: string[];
  cwd?: string;
  dir: string;
  stallMs: number;
  lookMs: number;
}

/**
 * Reads the one-line request and stops at its newline. The end of the stream is not waited for: `spawnSync` marks
 * it with a half-close of a socket, which a reader on macOS can miss (nodejs/node#67280), and then both
 * processes wait (#7912).
 */
export async function readRequest(stream: AsyncIterable<Buffer | string>): Promise<MonitorRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    // JSON.stringify escapes every newline inside a string, and no multi-byte UTF-8 character contains the byte 0x0a.
    const newline = bytes.indexOf(0x0a);
    chunks.push(newline === -1 ? bytes : bytes.subarray(0, newline));
    if (newline !== -1) break;
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as MonitorRequest;
}

async function monitorProcess(): Promise<void> {
  const request = await readRequest(process.stdin);
  const answer = await monitorGit(request, {
    // The environment is the monitor's own, which the parent built with gitProcessEnv.
    spawnGit: () => childProcess.spawn(request.program, request.args, {
      cwd: request.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    }),
    spawnLooker: () => spawnLooker(request.dir, request.lookMs),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  });
  process.stdout.write(JSON.stringify(answer));
}

/** Walks `dir` again and again until the monitor kills this process or stops reading. */
function lookerProcess(dir: string, lookMs: number): void {
  const say = (message: Record<string, number>): void => {
    writeAllSync(1, `${JSON.stringify(message)}\n`);
  };
  const count = createEntryCounter(dir);
  const look = (): void => {
    let saidAt = Date.now();
    const total = count((steps) => {
      // Several times per look interval, so that a long walk is never silent for a whole one.
      if (Date.now() - saidAt < lookMs / 4) return;
      saidAt = Date.now();
      say({ walking: steps });
    });
    // No total while the top folder has never been read.
    if (total !== null) say({ total });
    setTimeout(look, lookMs);
  };
  look();
}

/** Starts a looker on `dir`; its stdout gives one JSON object a line. */
export function spawnLooker(dir: string, lookMs: number): childProcess.ChildProcess {
  return childProcess.spawn(process.execPath, [__filename, '--look', dir, String(lookMs)], {
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
}

/** `started`: the monitor ran, so git may be running although nobody watches it any more. */
function monitorFailure(why: string, started: boolean): WatchedGitResult {
  return {
    exitCode: 1, stdout: '', stderr: `watched git: ${why}`, signal: null,
    error: new Error(why), timedOut: false, stalled: false, stillRunning: started, counted: false,
  };
}

/**
 * `execGit` for a command with no time limit, watched through `opts.watch.dir`. A monitor that cannot start,
 * dies or answers nothing readable gives a failed result with `error` set: it never throws, and git is not run
 * a second time unwatched. One that started (it had a pid) also reports `stillRunning`.
 */
export function runWatchedGit(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; watch: WatchOptions; program?: string },
  deps: { spawnSync?: typeof childProcess.spawnSync } = {},
): WatchedGitResult {
  let started = false;
  try {
    const request: MonitorRequest = {
      program: opts.program ?? 'git',
      args,
      cwd: opts.cwd,
      // git resolves a relative path against its cwd, so the looker must too.
      dir: path.resolve(opts.cwd ?? process.cwd(), opts.watch.dir),
      stallMs: opts.watch.stallMs ?? REMOVE_STALL_MS,
      lookMs: opts.watch.lookMs ?? REMOVE_LOOK_MS,
    };
    const spawnSync = deps.spawnSync ?? childProcess.spawnSync;
    const run = spawnSync(process.execPath, [__filename, '--monitor'], { // allow-unbounded-subprocess: #7318 the monitor ends itself, on git's exit or on a stall
      input: `${JSON.stringify(request)}\n`,
      env: gitProcessEnv(readOnlyGitEnv(), opts.env),
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      maxBuffer: ANSWER_LIMIT_BYTES,
    });
    started = Number(run.pid) > 0;
    if (run.error) {
      return monitorFailure(`the monitor ${started ? 'was ended' : 'did not run'}: ${run.error.message}`, started);
    }
    if (run.status !== 0) {
      return monitorFailure(`the monitor ended with ${run.signal ?? run.status}: ${String(run.stderr ?? '').trim()}`, started);
    }
    const answer = JSON.parse(String(run.stdout)) as MonitorAnswer;
    if (typeof answer?.stalled !== 'boolean') return monitorFailure('the monitor gave no answer', started);
    const error = answer.error ? Object.assign(new Error(answer.error.message), { code: answer.error.code }) : null;
    const result = toSpawnResult({ ...answer, error }, opts.program ?? 'git');
    // A stalled run is a failure whatever the kill left behind.
    const exitCode = answer.stalled && result.exitCode === 0 ? 1 : result.exitCode;
    return { ...result, exitCode, stalled: answer.stalled, stillRunning: answer.stillRunning === true, counted: answer.counted === true };
  } catch (err) {
    return monitorFailure(`the monitor gave no readable answer: ${(err as Error).message}`, started);
  }
}

if (require.main === module) {
  runMain(async () => {
    const [mode, dir, lookMs] = process.argv.slice(2);
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7318: this file's own child process, started above, not a user's argv
    if (mode === '--monitor') await monitorProcess();
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7318: this file's own child process, started above, not a user's argv
    else if (mode === '--look') lookerProcess(dir, Number(lookMs));
  });
}

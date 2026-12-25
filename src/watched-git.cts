/**
 * Watched Git Module (#7318)
 *
 * Ends a git command that may take any time, `worktree remove` above all, only when the watched folder stops
 * getting smaller. `runWatchedGit` is synchronous: it waits for a monitor process (this file, `--monitor`),
 * which runs git and a looker process (`--look`) that counts the folder's entries. The monitor makes no file
 * system call on that folder, so a hung disk cannot hold it. Over `stallMs`, git is stalled on:
 *   silence: no finished count and no walk passing its furthest point (a dead disk, or no looker);
 *   no progress: no finished count lower than every one before it, decided when a walk finishes. Totals are
 *            compared only between walks that could not read the same folders; the first total of a new such
 *            set is a baseline, and with the window passed it does not end git, but only once in a row.
 * A monitor that started and is lost leaves git with nobody to end it: the result says it may still run.
 */

import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gitProcessEnv, toSpawnResult, type SpawnResultOutput } from './shell-command-projection.cjs';
import { readOnlyGitEnv } from './read-only-git-env.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 cli-exit.cts is an `export =` module
import cliExitModule = require('./cli-exit.cjs');

const { runMain } = cliExitModule;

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
    /** The lowest finished total per set of unread folders ('' for none). */
    const lowest = new Map<string, number>();
    /** The last finished count was a new set's baseline with the window passed. */
    let excused = false;
    /** `stallMs` have passed since the last finished count that was a new lowest (or the first one). */
    let windowPassed = false;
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
      const answer = { status, signal, stdout: stdout(), stderr: stderr(), error: null, stalled, stillRunning: false, counted: lowest.size > 0, ...extra };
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
      let message: { walking?: unknown; total?: unknown; unread?: unknown };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        return;
      }
      if (typeof message?.total === 'number') {
        heard();
        furthest = 0;
        const unread = typeof message.unread === 'string' ? message.unread : '';
        const best = lowest.get(unread);
        const excusedLast = excused;
        excused = false;
        if (best === undefined) {
          // The first total of this set of unread folders: a baseline.
          const first = lowest.size === 0;
          lowest.set(unread, message.total);
          if (first) startWindow();
          else if (windowPassed && excusedLast) onStall();
          else excused = windowPassed;
        } else if (message.total < best) {
          lowest.set(unread, message.total);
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

/**
 * The number of entries under `dir`. A folder is read only when lstat says, right before, that it is a real
 * directory, so a symlink or junction listed as one, `dir` itself included, is not followed. lstat checks only
 * the last part of a path: a parent swapped for a link after its children were listed is still followed (only a
 * count and a digest leave the looker). A folder that is gone counts as 0. One that cannot be read for any other
 * reason counts as 0 too and is named in `unread`, relative to `dir` ('' for `dir` itself). `onStep` gets a
 * number that rises by one for every entry and for every folder read or failed to read, so a walk over empty or
 * vanishing folders is heard too. One folder is read in one call and is silent for that long: reading it in
 * parts would hold a handle open, which on Windows can make git's rmdir of a parent fail.
 */
export function countEntries(dir: string, onStep: (steps: number) => void = () => {}): { total: number; unread: string[] } {
  const stack = [dir];
  const unread: string[] = [];
  let total = 0;
  let steps = 0;
  const step = (): void => { onStep(steps += 1); };
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try {
      if (fs.lstatSync(current).isDirectory()) entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') unread.push(path.relative(dir, current));
    }
    step();
    for (const entry of entries) {
      total += 1;
      if (entry.isDirectory()) stack.push(path.join(current, entry.name));
      step();
    }
  }
  return { total, unread };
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

async function monitorProcess(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MonitorRequest;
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
  const say = (message: Record<string, number | string>): void => {
    fs.writeSync(1, `${JSON.stringify(message)}\n`);
  };
  const look = (): void => {
    let saidAt = Date.now();
    const { total, unread } = countEntries(dir, (steps) => {
      // Several times per look interval, so that a long walk is never silent for a whole one.
      if (Date.now() - saidAt < lookMs / 4) return;
      saidAt = Date.now();
      say({ walking: steps });
    });
    // A digest, not the list: the monitor keeps only 200 characters of an unfinished line.
    say(unread.length === 0
      ? { total }
      : { total, unread: createHash('sha256').update(JSON.stringify(unread.sort())).digest('hex') });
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
      input: JSON.stringify(request),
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
    if (mode === '--monitor') await monitorProcess();
    else if (mode === '--look') lookerProcess(dir, Number(lookMs));
  });
}

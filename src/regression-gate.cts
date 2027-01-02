/**
 * #7879: the regression gate. Resolves the test command, runs it bounded by
 * `workflow.test_gate_timeout` (default 600s), and answers with the command, its
 * exit code and a block on any non-zero. Exit 124 is a timeout: the runner
 * likely stayed in watch/dev mode. A caller that gives no prior files has no
 * prior-phase tests to re-run, so the runner is not called.
 *
 * The runner is injectable so the gate can be tested without starting a
 * process. `regressionGate` is async; `runRegressionGate` is the same gate
 * for a synchronous caller.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { platformRemoveSync } from './shell-command-projection.cjs';

const MAX_CONFIG_BYTES = 1024 * 1024;

/** The file's text, or null when it is missing or larger than `maxBytes`. */
export function readBoundedFile(file: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = fs.fstatSync(fd);
    if (size > maxBytes) return null;
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString('utf-8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export interface RegressionGateInput {
  cwd: string;
  planningDir: string;
  priorFiles?: string[];
  command?: string;
  timeoutSeconds?: number;
}

export interface RegressionGateCall {
  command: string;
  timeoutSeconds: number;
  cwd: string;
}

export interface RegressionGateRunResult {
  exitCode: number;
  output: string;
}

export type RegressionGateRunner = (call: RegressionGateCall) => RegressionGateRunResult | Promise<RegressionGateRunResult>;

export interface RegressionGateAnswer {
  block: boolean;
  reason: string | null;
  message: string;
  command: string;
  exit_code: number;
}

/** The `workflow` section of `<planningDir>/config.json`, or `{}` when it cannot be read. */
function workflowConfig(planningDir: string): Record<string, unknown> {
  try {
    const text = readBoundedFile(path.join(planningDir, 'config.json'), MAX_CONFIG_BYTES);
    if (text === null) return {};
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { workflow?: unknown }).workflow === 'object'
      && (parsed as { workflow?: unknown }).workflow !== null) {
      return (parsed as { workflow: Record<string, unknown> }).workflow;
    }
  } catch {
    // No readable configuration: the gate falls back to its defaults.
  }
  return {};
}

function resolveCommand(input: RegressionGateInput, workflow: Record<string, unknown>): string {
  if (typeof input.command === 'string' && input.command.trim() !== '') return input.command;
  if (typeof workflow['test_command'] === 'string' && workflow['test_command'].trim() !== '') {
    return workflow['test_command'];
  }
  return 'true';
}

function resolveTimeoutSeconds(input: RegressionGateInput, workflow: Record<string, unknown>): number {
  // 0 is not a timeout: `spawn` with no deadline waits forever. A non-positive
  // value falls through to the configured value, then to the default.
  if (typeof input.timeoutSeconds === 'number' && Number.isFinite(input.timeoutSeconds) && input.timeoutSeconds > 0) {
    return input.timeoutSeconds;
  }
  const configured = workflow['test_gate_timeout'];
  const number = typeof configured === 'number' || (typeof configured === 'string' && configured.trim() !== '')
    ? Number(configured) : NaN;
  // The pre-existing default of the step file and of execute-run's gate.
  return Number.isFinite(number) && number > 0 ? number : 600;
}

// The runner runs in a helper process: a synchronous caller cannot poll a
// child while its own event loop is blocked, so the helper owns the child,
// kills its whole process group at the deadline, and writes the exit code.
// Only a deadline kill is a timeout (124); a signal death of the runner
// itself is reported with exit code 1, never as a timeout.
/** The `taskkill` arguments that kill a Windows process tree rooted at `pid`. */
export function win32TaskkillArgs(pid: number): string[] {
  return ['/T', '/F', '/PID', String(pid)];
}

export const RUNNER_HELPER = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [command, cwd, ms, resultFile] = process.argv.slice(1);
const child = spawn(command, [], { shell: true, cwd, detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true });
let timedOut = false;
const killGroup = (signal) => {
  if (child.pid !== undefined && process.platform !== 'win32') {
    try { process.kill(-child.pid, signal); return; } catch { /* group already gone */ }
  }
  if (process.platform === 'win32' && child.pid !== undefined) {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => { try { child.kill(signal); } catch { /* taskkill unavailable */ } });
      return;
    } catch { /* taskkill unavailable: fall through to child.kill */ }
  }
  child.kill(signal);
};
const timer = setTimeout(() => {
  timedOut = true;
  killGroup('SIGTERM');
  setTimeout(() => killGroup('SIGKILL'), 200);
}, Number(ms));
const done = (exitCode) => {
  clearTimeout(timer);
  try { fs.writeFileSync(resultFile, JSON.stringify({ exitCode })); } catch { /* the poller falls back to 1 */ }
};
child.on('exit', (code, signal) => done(timedOut ? 124 : signal !== null ? 1 : (code ?? 1)));
child.on('error', () => done(1));
`;

const RESULT_POLLER = `
const fs = require('node:fs');
const view = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(process.argv[1])) Atomics.wait(view, 0, 0, 10);
`;

function defaultRun(call: RegressionGateCall): RegressionGateRunResult {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-regression-gate-'));
  const resultFile = path.join(dir, 'result.json');
  try {
    const helper = spawn(process.execPath, ['-e', RUNNER_HELPER, call.command, call.cwd, String(call.timeoutSeconds * 1000), resultFile], {
      stdio: 'ignore',
      windowsHide: true,
    });
    helper.unref();
    const waited = spawnSync(process.execPath, ['-e', RESULT_POLLER, resultFile], {
      timeout: (call.timeoutSeconds + 10) * 1000,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (waited.error !== undefined || waited.status !== 0) return { exitCode: 1, output: '' };
    const parsed = JSON.parse(fs.readFileSync(resultFile, 'utf-8')) as { exitCode?: unknown };
    return { exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : 1, output: '' };
  } catch {
    return { exitCode: 1, output: '' };
  } finally {
    platformRemoveSync(dir, { recursive: true, force: true });
  }
}

function answerFor(call: RegressionGateCall, rawExitCode: number): RegressionGateAnswer {
  // A shell reports a signal death as 128 + signal number (e.g. 137 for
  // SIGKILL); that is a test failure with exit 1, never a timeout. Only the
  // deadline kill (124) is a timeout.
  const exitCode = rawExitCode > 128 ? 1 : rawExitCode;
  if (exitCode === 124) {
    return {
      block: true, reason: 'timeout',
      message: `REGRESSION GATE ABORTED — test runner did not exit within ${call.timeoutSeconds}s, likely stuck in watch/dev mode (e.g. vitest without 'run'). Run tests one-shot (e.g. 'vitest run'), set workflow.test_command, or raise workflow.test_gate_timeout.`,
      command: call.command, exit_code: exitCode,
    };
  }
  if (exitCode !== 0) {
    return {
      block: true, reason: 'test-failed',
      message: `Regression gate failed with exit code ${exitCode}: ${call.command}`,
      command: call.command, exit_code: exitCode,
    };
  }
  return { block: false, reason: null, message: '', command: call.command, exit_code: exitCode };
}

/** The gate, for a synchronous caller. The runner must answer synchronously. */
export function runRegressionGate(
  input: RegressionGateInput,
  deps: { run?: RegressionGateRunner } = {},
): RegressionGateAnswer {
  const workflow = workflowConfig(input.planningDir);
  const call: RegressionGateCall = {
    command: resolveCommand(input, workflow),
    timeoutSeconds: resolveTimeoutSeconds(input, workflow),
    cwd: input.cwd,
  };
  if (input.priorFiles !== undefined && input.priorFiles.length === 0) {
    return { block: false, reason: null, message: '', command: call.command, exit_code: 0 };
  }
  const result = (deps.run ?? defaultRun)(call);
  if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
    return {
      block: true, reason: 'async-runner',
      message: `Regression gate runner returned a promise for ${call.command}; the synchronous gate requires a synchronous runner.`,
      command: call.command, exit_code: 1,
    };
  }
  return answerFor(call, (result as RegressionGateRunResult | undefined)?.exitCode ?? 1);
}

/** The gate, for an async caller. The runner may answer synchronously or with a promise. */
export async function regressionGate(
  input: RegressionGateInput,
  deps: { run?: RegressionGateRunner } = {},
): Promise<RegressionGateAnswer> {
  const workflow = workflowConfig(input.planningDir);
  const call: RegressionGateCall = {
    command: resolveCommand(input, workflow),
    timeoutSeconds: resolveTimeoutSeconds(input, workflow),
    cwd: input.cwd,
  };
  if (input.priorFiles !== undefined && input.priorFiles.length === 0) {
    return { block: false, reason: null, message: '', command: call.command, exit_code: 0 };
  }
  const result = await (deps.run ?? defaultRun)(call);
  return answerFor(call, result?.exitCode ?? 1);
}

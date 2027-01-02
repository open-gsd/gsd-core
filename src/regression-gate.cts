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

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(planningDir, 'config.json'), 'utf-8'));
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
  if (typeof input.timeoutSeconds === 'number' && Number.isFinite(input.timeoutSeconds) && input.timeoutSeconds >= 0) {
    return input.timeoutSeconds;
  }
  const configured = workflow['test_gate_timeout'];
  const number = typeof configured === 'number' || (typeof configured === 'string' && configured.trim() !== '')
    ? Number(configured) : NaN;
  // The pre-existing default of the step file and of execute-run's gate.
  return Number.isFinite(number) && number >= 0 ? number : 600;
}

function defaultRun(call: RegressionGateCall): RegressionGateRunResult {
  const result = spawnSync(call.command, [], {
    shell: true,
    cwd: call.cwd,
    timeout: call.timeoutSeconds * 1000,
    killSignal: 'SIGTERM',
    stdio: 'ignore',
    windowsHide: true,
  });
  const timedOut = (result.error as { code?: string } | undefined)?.code === 'ETIMEDOUT'
    || (result.status === null && result.signal !== null);
  return { exitCode: timedOut ? 124 : result.status ?? 1, output: '' };
}

function answerFor(call: RegressionGateCall, exitCode: number): RegressionGateAnswer {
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
  const result = (deps.run ?? defaultRun)(call) as RegressionGateRunResult;
  return answerFor(call, result.exitCode ?? 1);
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
  return answerFor(call, result.exitCode ?? 1);
}

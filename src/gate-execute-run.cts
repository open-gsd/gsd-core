/**
 * #7879: the gates and probes of an execute-phase run, as one gate module of the check router
 * (ADR-5057 §4). The run is the global `--run`; src/execute-run.cts reads the plan, the phase and the
 * stored state from its record.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: execute-run.cts is an export= CommonJS module
import executeRun = require('./execute-run.cjs');
import { readGateArgs } from './gate-args.cjs';
import { gateUnreadable, gateUsageFailure, gateVerdict, GATE_FAILURE_CODE } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import type { ProjectContext } from './project-context.cjs';

type Judged = ReturnType<typeof executeRun.planIsolation>;

export function evaluateExecuteRunGate({
  ctx,
  verb,
  args,
  runId,
}: {
  ctx: ProjectContext;
  verb: string;
  args: readonly string[];
  runId: string | undefined;
}): GateResult {
  const read = readGateArgs(verb, args);
  if ('failure' in read) return read;
  // `sequential-dispatch` reads no run: quick.md and execute-plan.md ask it too, and `--ws` names the workstream there.
  if (verb === 'sequential-dispatch') {
    const asked = executeRun.sequentialDispatch(ctx);
    if (!asked.ok) return gateUsageFailure(asked.reason, asked.message);
    return gateVerdict(asked.value.outcome as Exclude<typeof asked.value.outcome, 'unreadable'>, asked.value.block, asked.value.payload);
  }
  if (!runId) return gateUsageFailure(GATE_FAILURE_CODE.USAGE, `check ${verb} requires --run <id>`);
  const flag = (name: string): string => {
    const value = read.flags[name];
    return typeof value === 'string' ? value : '';
  };
  if (verb === 'prior-verifications') {
    const listed = executeRun.priorVerifications(ctx, runId);
    if (!listed.ok) return gateUsageFailure(listed.reason, listed.message);
    return gateVerdict('pass', false, { block: false, reason: null, message: '', ...listed.value });
  }
  const gates: Record<string, () => Judged> = {
    'executor-prompt': () => executeRun.executorPrompt(ctx, runId, flag('plan'), { create: read.flags['create'] === true }),
    'hook-gate': () => executeRun.hookGate(ctx, runId, flag('point'), flag('cap')),
    'orchestrator-root': () => executeRun.orchestratorRoot(ctx),
    'plan-completion': () => executeRun.planCompletion(ctx, runId, flag('plan')),
    'plan-isolation': () => executeRun.planIsolation(ctx, runId, flag('plan'), flag('use-worktrees')),
    'plan-progress': () => executeRun.planProgress(ctx, runId, flag('plan'), { harnessWorktree: read.flags['harness-worktree'] === true }),
    'safe-resume': () => executeRun.safeResume(ctx, runId, flag('plan')),
  };
  const judge = gates[verb];
  if (judge === undefined) return gateUsageFailure(GATE_FAILURE_CODE.USAGE, `no run gate is named ${verb}`);
  const judged = judge();
  if (!judged.ok) return gateUsageFailure(judged.reason, judged.message);
  const { outcome, block, payload } = judged.value;
  // The step reads the prompt with `--pick prompt`, which leaves the message out of standard output.
  if (verb === 'executor-prompt' && block) process.stderr.write(`${String(payload['message'])}\n`);
  return outcome === 'unreadable' ? gateUnreadable(block, payload) : gateVerdict(outcome, block, payload);
}

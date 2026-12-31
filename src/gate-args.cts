/**
 * Gate argv parsing (#5139, epic #5056, design D2/D3; #6089): the one reading of a `check` verb's
 * flags and words, against the verb's declared spec in `cli-surface.cts`. A gate module takes the
 * argv after its verb and calls this first. Pure; no I/O.
 */

import { gateUsageFailure, GATE_FAILURE_CODE } from './gate-verdict.cjs';
import type { GateUsageFailure } from './gate-verdict.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6089: command-arg-projection.cts is an export= CommonJS module
import projection = require('./command-arg-projection.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6089: cli-surface.cts is an export= CommonJS module
import cliSurface = require('./cli-surface.cjs');

export interface GateArgs {
  flags: projection.ParsedNamedArgs;
  words: string[];
}

/** The flags and words of `check <verb> <args>`, or the usage failure for one the verb does not declare. */
export function readGateArgs(verb: string, args: readonly string[]): GateArgs | GateUsageFailure {
  const argv = ['check', verb, ...args];
  const spec = cliSurface.specFor(`check.${verb}`);
  const parsed = projection.parseNamedArgs(argv, spec);
  if (!parsed.ok) return gateUsageFailure(GATE_FAILURE_CODE.USAGE, parsed.reason);
  return { flags: parsed.data, words: projection.positionalWords(argv, spec, 2) };
}

/** A quick task's flag, in either form. */
const QUICK_FLAG_RE = /^--quick(?:-modes)?(?:=|$)/;
/**
 * The `check` verb that may be given one (#6533, ADR-6178 D3: a quick id is never passed as a phase number):
 * `evaluation-scope` resolves `--quick <id>` itself (and refuses `--quick-modes`). Every other verb answers for a
 * phase or the whole checkout, so the flag is refused: no verdict is delivered, and the gate follows its
 * `onError`. A quick task's `predicate` gate is run without the flags.
 */
const QUICK_FLAG_VERB = 'evaluation-scope';

/**
 * The refusal of a quick task's flag, or null. `argv` is `check <verb> <args>`. The `check` router asks, and so does
 * the launcher for `check dispatch-gate`, which it holds itself (#7888). Each of them reports it as a usage error.
 */
export function quickFlagRefusal(verb: unknown, argv: readonly string[]): string | null {
  if (verb === QUICK_FLAG_VERB || !argv.slice(2).some((a) => QUICK_FLAG_RE.test(a))) return null;
  return `check ${JSON.stringify(verb)} does not answer for a quick task: --quick and --quick-modes are refused`;
}

/** The last value of a repeatable value flag; undefined when the flag carries none. */
export function lastValue(flags: projection.ParsedNamedArgs, name: string): string | undefined {
  return (flags[name] as string[] | undefined)?.at(-1);
}

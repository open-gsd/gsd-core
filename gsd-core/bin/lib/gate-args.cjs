"use strict";
/**
 * Gate argv parsing (#5139, epic #5056, design D2/D3; #6089): the one reading of a `check` verb's
 * flags and words, against the verb's declared spec in `cli-surface.cts`. A gate module takes the
 * argv after its verb and calls this first. Pure; no I/O.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.readGateArgs = readGateArgs;
exports.lastValue = lastValue;
const gate_verdict_cjs_1 = require("./gate-verdict.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6089: command-arg-projection.cts is an export= CommonJS module
const projection = require("./command-arg-projection.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6089: cli-surface.cts is an export= CommonJS module
const cliSurface = require("./cli-surface.cjs");
/** The flags and words of `check <verb> <args>`, or the usage failure for one the verb does not declare. */
function readGateArgs(verb, args) {
    const argv = ['check', verb, ...args];
    const spec = cliSurface.specFor(`check.${verb}`);
    const parsed = projection.parseNamedArgs(argv, spec);
    if (!parsed.ok)
        return (0, gate_verdict_cjs_1.gateUsageFailure)(gate_verdict_cjs_1.GATE_FAILURE_CODE.USAGE, parsed.reason);
    return { flags: parsed.data, words: projection.positionalWords(argv, spec, 2) };
}
/** The last value of a repeatable value flag; undefined when the flag carries none. */
function lastValue(flags, name) {
    return flags[name]?.at(-1);
}

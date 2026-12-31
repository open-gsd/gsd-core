'use strict';

// Shared by the tests that hold the `gsd_run` calls of workflow fences to the workstream-forwarding rule
// (gsd-core/references/workstream-flag.md § Routing Propagation).

/** The single-token call-site expansion: `--ws=<name>` or nothing. */
const FLAG_EXPANSION = '${GSD_WS:+--ws=${GSD_WS##* }}';

/** `--run {run}`: the run that the workflow started holds the workstream (#7877, ADR-7874 D3). */
const RUN_FLAG_RE = /(?<!\S)--run \{run\}(?=\s|`|$)/;

/** True when a fence of `fences` starts a run. */
const startsRun = (fences) => fences.some((fence) => fence.lines.some((line) => /^\s*gsd_run run start /.test(line.text)));

/**
 * The calls of `fences` (`[{ lines: [{ text, no }] }]`) that match `callRe`; comment lines are skipped.
 * With `perCall`, each `gsd_run` of a line is its own call; without it, a line is one call.
 */
function gsdRunCalls(fences, callRe, { perCall = false } = {}) {
  const out = [];
  const started = startsRun(fences);
  for (const fence of fences) {
    fence.lines.forEach((line, idx) => {
      if (/^\s*#/.test(line.text)) return;
      for (const text of perCall ? line.text.split(/(?=\bgsd_(?:run|exec)\s)/) : [line.text]) {
        if (!callRe.test(text)) continue;
        // new-milestone.md keeps its own persisted GSD_WS_ARG file.
        const viaFile = text.includes('GSD_WS_ARG');
        const expected = viaFile ? FLAG_EXPANSION.split('GSD_WS').join('GSD_WS_ARG') : FLAG_EXPANSION;
        // `: "${GSD_WS?}"` stops a shell that lacks the assignment the workflow orders, so it binds the name too.
      const sets = (l) => (viaFile ? /^\s*GSD_WS_ARG=/ : /^\s*(?:GSD_WS=|: "\$\{GSD_WS\?\}"$)/).test(l.text);
        out.push({
          no: line.no,
          text,
          expected,
          viaFile,
          flagged: text.includes(expected),
          run: started && RUN_FLAG_RE.test(text),
          assigned: fence.lines.some(sets),
          assignedBefore: fence.lines.slice(0, idx).some(sets),
        });
      }
    });
  }
  return out;
}

/**
 * Every call matching `callRe` that reaches no workstream: it has no `--run {run}` of a started run, and it lacks the
 * flag, or its fence never assigns the variable.
 */
function unforwardedCalls(fences, callRe) {
  const bad = [];
  for (const call of gsdRunCalls(fences, callRe)) {
    if (call.run) continue;
    if (!call.flagged) {
      bad.push(`line ${call.no}: call does not carry ${call.expected}: ${call.text.trim()}`);
    } else if (!call.assigned) {
      bad.push(`line ${call.no}: fence never assigns ${call.viaFile ? 'GSD_WS_ARG' : 'GSD_WS'} before using it: ${call.text.trim()}`);
    }
  }
  return bad;
}

module.exports = { FLAG_EXPANSION, gsdRunCalls, startsRun, unforwardedCalls };

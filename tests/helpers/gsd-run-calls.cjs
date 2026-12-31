'use strict';

// Shared by the tests that hold the `gsd_run` calls of workflow fences to the workstream-forwarding rule
// (gsd-core/references/workstream-flag.md § Routing Propagation).

const { tokenize } = require('../../scripts/lib/shipped-command-scan.cjs');
const { shellFences } = require('../../scripts/lib/shipped-markdown.cjs');

/** The single-token call-site expansion: `--ws=<name>` or nothing. */
const FLAG_EXPANSION = '${GSD_WS:+--ws=${GSD_WS##* }}';

/**
 * Each `gsd_run` command of `fence`, as `{ words, no }`. The shipped shell tokenizer splits it, so a comment and a
 * heredoc body are no words, and a command inside `$(…)` is its own command.
 */
function commandsOf(fence) {
  const source = fence.lines.map((line) => line.text).join('\n');
  const lineAt = (offset) => fence.lines[source.slice(0, offset).split('\n').length - 1].no;
  const out = [];
  const read = (tokens, no) => {
    let group = [];
    const end = () => {
      const at = group.findIndex((token) => token.value === 'gsd_run' || token.value === 'gsd_exec');
      if (at !== -1) out.push({ words: group.slice(at).map((token) => token.value), no: no ?? lineAt(group[at].start) });
      group = [];
    };
    for (const token of tokens) {
      if (token.op) { end(); continue; }
      group.push(token);
      // The offsets of a substitution start at its own text, so its calls take the line of the word that holds it.
      for (const sub of token.subs ?? []) read(sub, no ?? lineAt(token.start));
    }
    end();
  };
  read(tokenize(source, { shell: true }));
  return out;
}

/**
 * The `gsd_run` commands of the shell fences of a markdown text, with file line numbers. Prose is never read as shell:
 * one apostrophe in it would hide every later command.
 */
const markdownCommands = (markdown) => shellFences(markdown).flatMap((fence) => commandsOf({
  lines: fence.body.split('\n').map((text, i) => ({ text, no: fence.startLine + 1 + i })),
}));

/** True when a fence of `fences` starts a run. */
const startsRun = (fences) => fences.some((fence) => commandsOf(fence).some(({ words }) => words[1] === 'run' && words[2] === 'start'));

/** `--run {run}`: the run that the workflow started holds the workstream (#7877, ADR-7874 D3). */
const passesRun = (words) => words.some((word, i) => word === '--run' && words[i + 1] === '{run}');

/**
 * The calls of `fences` (`[{ lines: [{ text, no }] }]`) that match `callRe`; comment lines are skipped.
 * With `perCall`, each `gsd_run` of a line is its own call; without it, a line is one call.
 */
function gsdRunCalls(fences, callRe, { perCall = false } = {}) {
  const out = [];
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
  const started = startsRun(fences);
  for (const fence of fences) {
    for (const { words, no } of commandsOf(fence)) {
      const text = words.join(' ');
      if (!callRe.test(text) || (started && passesRun(words))) continue;
      // One command as a one-line fence: the flag is its own, the assignment may stand on any line of the fence.
      const own = { lines: [{ text, no }, ...fence.lines.filter((line) => /^\s*(?:GSD_WS(?:_ARG)?=|: "\$\{GSD_WS\?\}"$)/.test(line.text))] };
      const [call] = gsdRunCalls([own], callRe);
      if (!call.flagged) {
        bad.push(`line ${no}: call does not carry ${call.expected}: ${text}`);
      } else if (!call.assigned) {
        bad.push(`line ${no}: fence never assigns ${call.viaFile ? 'GSD_WS_ARG' : 'GSD_WS'} before using it: ${text}`);
      }
    }
  }
  return bad;
}

module.exports = { FLAG_EXPANSION, commandsOf, markdownCommands, gsdRunCalls, startsRun, unforwardedCalls };

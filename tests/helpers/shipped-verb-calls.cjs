'use strict';

/**
 * Every call of a `gsd-tools` verb of the #6088 families that the shipped markdown
 * makes, as the argv the router would see. Words are split by the shell tokenizer of
 * shipped-command-scan.cjs; variables and placeholders get a neutral value.
 */

const fs = require('node:fs');
const path = require('node:path');
const { tokenize, bareCommandName } = require('./shipped-command-scan.cjs');
const { GLOBAL_FLAGS } = require('../../gsd-core/bin/lib/cli-surface.cjs');

const ROOTS = ['gsd-core', 'agents', 'commands', 'skills', 'capabilities'];
const FAMILIES = new Set([
  'init', 'state', 'phase', 'phases', 'roadmap', 'verify', 'validate', 'verification', 'milestone', 'audit-open', 'audit-uat',
]);
const BINARY_RE = /^(?:gsd_run|gsd-sdk|(?:.*[/\\])?gsd-tools(?:\.cjs)?|\$\{?GSD_(?:TOOLS|SDK)\}?)$/;
// A bare unquoted variable named like a bundle of flags expands to flags or to nothing.
const FLAG_BUNDLE_RE = /^\$\{?[A-Za-z_]*(?:FLAGS?|OPTS?|PARAM|FLAG_ARG)\}?$/;
const NEUTRAL = '3';

function markdownFiles(root) {
  const found = [];
  for (const dir of ROOTS) {
    const top = path.join(root, dir);
    if (!fs.existsSync(top)) continue;
    for (const entry of fs.readdirSync(top, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) found.push(path.join(entry.parentPath, entry.name));
    }
  }
  return found.sort();
}

/** The stretches of a document that can hold a command: fenced lines, inline code spans, command lines. */
function segments(text) {
  const out = [];
  let fenced = false;
  let pending = '';
  let first = 0;
  text.split(/\r?\n/).forEach((raw, index) => {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      return;
    }
    if (pending === '') first = index + 1;
    if (/\\$/.test(raw)) {
      pending += `${raw.slice(0, -1)} `;
      return;
    }
    const line = pending + raw;
    pending = '';
    const spans = line.split('`');
    if (fenced) spans.forEach((s) => out.push({ text: s, line: first }));
    else if (/^\s*(?:\$ )?(?:gsd_run|gsd-sdk|gsd-tools|node\s)/.test(line)) out.push({ text: line, line: first });
    else spans.forEach((s, i) => { if (i % 2 === 1) out.push({ text: s, line: first }); });
  });
  return out;
}

/** `<N>`, `{phase}`, `$X` and `${X}` become the neutral value. */
function neutral(value) {
  return value
    .replace(/\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$\d/g, NEUTRAL)
    .replace(/\{[^{}"']*\}/g, NEUTRAL);
}

/** The index of the bracket that closes the one opened at `open`, or -1. */
function closing(text, open, left, right) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === left) depth += 1;
    else if (text[i] === right && --depth === 0) return i;
  }
  return -1;
}

/**
 * One command line, split into itself and the commands inside its `$(…)`, each of
 * which leaves a neutral word behind. `${X:+…}` adds flags or nothing, so it goes;
 * any other `${X<operator>…}` is a value.
 */
function commandLines(source) {
  // A `<placeholder>` would tokenize as a redirection.
  const text = source.replace(/<[A-Za-z][A-Za-z0-9 _./|-]*>/g, NEUTRAL);
  let line = '';
  const inner = [];
  for (let i = 0; i < text.length; i++) {
    const pair = text.slice(i, i + 2);
    const end = pair === '$(' ? closing(text, i + 1, '(', ')') : pair === '${' ? closing(text, i + 1, '{', '}') : -1;
    if (pair === '$(' && end === -1) {
      inner.push(...commandLines(text.slice(i + 2)));
      line += NEUTRAL;
      break;
    }
    if (end === -1) {
      line += text[i];
      continue;
    }
    const body = text.slice(i + 2, end);
    if (pair === '$(') {
      inner.push(...commandLines(body));
      // `$([ … ] && echo --flag)` adds the flag or nothing.
      if (!/\becho\s+["']?--/.test(body)) line += NEUTRAL;
    } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(body)) {
      line += text.slice(i, end + 1);
    } else {
      // The fallback of `${X:-$(…)}` is a command too.
      inner.push(...commandLines(body).slice(1));
      if (!/^[A-Za-z_][A-Za-z0-9_]*:?\+/.test(body)) line += NEUTRAL;
    }
    i = end;
  }
  return [line, ...inner];
}

/** The argv after the binary name, up to the end of the command. */
function argvAfter(segment, tokens, at) {
  const argv = [];
  for (let i = at + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.op) break;
    if (token.redir) continue;
    const quoted = /["']/.test(segment.slice(token.start, token.end));
    let value = token.value;
    // Synopsis markup: `[--flag <v>]` is an optional flag, `...` repeats, `|` separates alternatives.
    if (!quoted) value = value.replace(/^\[+|\]+$/g, '').replace(/\.\.\.$|…$/g, '');
    if (value === '\u2026') value = '';
    if (!quoted && FLAG_BUNDLE_RE.test(value)) value = '';
    if (value !== '' || quoted) argv.push(neutral(value));
  }
  return argv;
}

/** Drop what `main()` consumes before a router sees the argv, and split a dotted verb. */
function routerArgv(argv) {
  const valued = new Set(GLOBAL_FLAGS.valueFlags.map((f) => `--${f}`));
  const switches = new Set([...GLOBAL_FLAGS.booleanFlags.map((f) => `--${f}`), '--raw', '--json-errors']);
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') break;
    if (valued.has(token)) i += 1;
    else if (!switches.has(token) && !/^--(?:cwd|ws|project-dir|exit-contract)=/.test(token)) out.push(token);
  }
  if (out[0] === 'query') out.shift();
  const dot = out[0] ? out[0].indexOf('.') : -1;
  if (dot > 0 && dot < out[0].length - 1) out.splice(0, 1, out[0].slice(0, dot), out[0].slice(dot + 1));
  return out;
}

/** @returns {{file: string, line: number, argv: string[], source: string}[]} */
function shippedVerbCalls(root) {
  const calls = [];
  for (const file of markdownFiles(root)) {
    for (const segment of segments(fs.readFileSync(file, 'utf8'))) {
      for (const text of commandLines(segment.text)) {
        const tokens = tokenize(text);
        tokens.forEach((token, at) => {
          if (token.op || token.redir || !BINARY_RE.test(bareCommandName(token))) return;
          const argv = routerArgv(argvAfter(text, tokens, at));
          // `init *` in prose names a family of calls, not a call.
          if (argv.length === 0 || !FAMILIES.has(argv[0]) || argv[1] === '*') return;
          calls.push({ file: path.relative(root, file).replace(/\\/g, '/'), line: segment.line, argv, source: text.trim() });
        });
      }
    }
  }
  return calls;
}

module.exports = { shippedVerbCalls, segments, routerArgv };

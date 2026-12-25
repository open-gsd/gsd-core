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

/** The non-empty values the document itself assigns to a variable, those computed by a command left out. */
function literalValues(document, name) {
  const assignment = new RegExp(`(?:^|[\\s;&|(\`])${name}=(?:"([^"]*)"|'([^']*)'|([^\\s;&|)\`]*))`, 'gm');
  return [...new Set([...document.matchAll(assignment)].map((m) => m[1] ?? m[2] ?? m[3]))]
    .filter((value) => value !== '' && !value.includes('$('));
}

/**
 * The segment once per optional flag it can add, each with that one flag written out:
 * `${X:+--flag}`, `$(… && echo --flag)`, and a flag-bundle variable with each literal
 * value the document assigns it. A bundle variable with no literal value is returned
 * in `unresolved`, because its flags cannot be checked.
 */
function flagVariants(source, document) {
  const variants = [];
  const unresolved = [];
  const put = (from, to, flags) => variants.push(source.slice(0, from) + flags + source.slice(to));
  for (let i = 0; i < source.length; i++) {
    const pair = source.slice(i, i + 2);
    if (pair !== '$(' && pair !== '${') continue;
    const end = closing(source, i + 1, source[i + 1], pair === '$(' ? ')' : '}');
    if (end === -1) continue;
    const body = source.slice(i + 2, end);
    const flags = pair === '$('
      ? /\becho\s+["']?(--[A-Za-z][\w-]*)/.exec(body)?.[1]
      : /^[A-Za-z_]\w*:?\+(--[\s\S]*)$/.exec(body)?.[1];
    // A global flag is consumed by main() before any spec sees it, and `${GSD_WS:+--ws}`
    // spells only half of its pair, the value being a second construct.
    if (flags && !/^--(?:ws|cwd|project-dir|exit-contract|pick|default|raw|json-errors)\b/.test(flags)) put(i, end + 1, flags);
  }
  for (const token of tokenize(source.replace(/<[A-Za-z][A-Za-z0-9 _./|-]*>/g, (m) => NEUTRAL.padEnd(m.length)))) {
    if (token.op || token.redir) continue;
    const written = source.slice(token.start, token.end);
    if (!FLAG_BUNDLE_RE.test(written)) continue;
    const name = written.replace(/[${}]/g, '');
    const values = literalValues(document, name);
    if (values.length === 0) unresolved.push(name);
    for (const value of values) put(token.start, token.end, value);
  }
  return { variants, unresolved };
}

/** The family calls one segment makes. */
function callsIn(source) {
  const found = [];
  for (const text of commandLines(source)) {
    const tokens = tokenize(text);
    tokens.forEach((token, at) => {
      if (token.op || token.redir || !BINARY_RE.test(bareCommandName(token))) return;
      const argv = routerArgv(argvAfter(text, tokens, at));
      // `init *` in prose names a family of calls, not a call.
      if (argv.length === 0 || !FAMILIES.has(argv[0]) || argv[1] === '*') return;
      found.push({ argv, source: text.trim() });
    });
  }
  return found;
}

/**
 * `calls`: every call as written with its optional flags left off, then, marked
 * `variant`, the same call with each optional flag written out. `unresolved`: the
 * `file variable` pairs of bundle variables whose flags the scan cannot know.
 *
 * @returns {{calls: {file: string, line: number, argv: string[], source: string, variant: boolean}[], unresolved: string[]}}
 */
function shippedVerbCalls(root) {
  const calls = [];
  const unresolved = new Set();
  for (const path_ of markdownFiles(root)) {
    const file = path.relative(root, path_).replace(/\\/g, '/');
    const document = fs.readFileSync(path_, 'utf8');
    for (const segment of segments(document)) {
      const base = callsIn(segment.text);
      if (base.length === 0) continue;
      calls.push(...base.map((c) => ({ file, line: segment.line, ...c, variant: false })));
      const optional = flagVariants(segment.text, document);
      for (const name of optional.unresolved) unresolved.add(`${file} ${name}`);
      for (const text of optional.variants) {
        calls.push(...callsIn(text).map((c) => ({ file, line: segment.line, ...c, variant: true })));
      }
    }
  }
  return { calls, unresolved: [...unresolved].sort() };
}

module.exports = { shippedVerbCalls, segments, routerArgv };

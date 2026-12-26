'use strict';

/**
 * Every call of a `gsd-tools` verb of the #6088 families that the shipped markdown
 * and the documentation make, as the argv the router would see. Words are split by
 * the shell tokenizer of shipped-command-scan.cjs; variables and placeholders get a
 * neutral value.
 */

const fs = require('node:fs');
const path = require('node:path');
const { tokenize, bareCommandName } = require('../../scripts/lib/shipped-command-scan.cjs');
const { CLI_SURFACE, GLOBAL_FLAGS } = require('../../gsd-core/bin/lib/cli-surface.cjs');

const ROOTS = ['gsd-core', 'agents', 'commands', 'skills', 'capabilities', 'docs'];
// Records of what was decided or found, not instructions to run.
const NOT_INSTRUCTIONS_RE = /^docs\/(?:adr|research)\/|(?:^|\/)CHANGELOG\.md$/;
const FAMILIES = new Set([
  'init', 'state', 'phase', 'phases', 'roadmap', 'verify', 'validate', 'verification', 'milestone', 'audit-open', 'audit-uat',
  // The five orchestration and gate families (#6089).
  'quick-batch', 'claude-orchestration', 'refactor', 'graphify', 'check',
  // The families declared last (#6090).
  'agent', 'capability', 'eval', 'git', 'intel', 'planning', 'requirements', 'task', 'windows', 'worktree',
]);
// Verbs without a subcommand (#6090): the word after the name is an argument, or there is none.
const SINGLE_WORD_VERBS = new Set([
  'docs-init', 'estimate-calibrate', 'estimate-calibration', 'estimate-check', 'extract-messages', 'from-gsd2',
  'gap-analysis', 'generate-claude-md', 'generate-claude-profile', 'generate-dev-preferences', 'generate-slug',
  'profile-questionnaire', 'profile-sample', 'run-with-timeout', 'scan-sessions', 'skill-manifest', 'smart-entry',
  'write-profile',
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
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const file = path.join(entry.parentPath, entry.name);
      if (!NOT_INSTRUCTIONS_RE.test(path.relative(root, file).replace(/\\/g, '/'))) found.push(file);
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
    // In a table row `\|` is how markdown writes a pipe that does not end the cell.
    const joined = pending + raw;
    const line = !fenced && /^\s*\|/.test(joined) ? joined.replace(/\\\|/g, '|') : joined;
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
  const text = source
    // `<identifier flags…>` stands for flags named elsewhere, not for a word.
    // One blank, not nothing: a deletion could join its neighbours into a new `<…>`.
    .replace(/<[^<>]*\bflags\b[^<>]*>/g, ' ')
    // A `<placeholder>` would tokenize as a redirection.
    .replace(/<[A-Za-z][A-Za-z0-9 _./|,:@…-]*>/g, NEUTRAL)
    // In a usage form `|` is a choice, not a pipe: one of the values of `--type a|b`
    // stands for them, and both flags of `(--a | --b)` are checked.
    .replace(/(--[a-z][\w-]*[ =][\w.-]+)(?:\|[\w.-]+)+/g, '$1')
    .replace(/(?<!\$)([[(])(\s*-[^[\]()$]*)([\])])/g, (_, open, body, close) => open + body.replace(/\|/g, ' ') + close);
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

/** One word of a command line as the scan reads it: its text, and whether it was quoted. */
function word(line, token) {
  const quoted = /["']/.test(line.slice(token.start, token.end));
  // Synopsis markup: `[--flag <v>]` is an optional flag, `...` repeats, `|` separates alternatives.
  const value = quoted ? token.value : token.value.replace(/^[[(]+|[\])]+$/g, '').replace(/\.\.\.$|…$/g, '');
  return { quoted, value: value === '\u2026' ? '' : value };
}

/** The variable name of a word that stands for a bundle of flags, or null. */
function bundleName(line, token) {
  const { quoted, value } = word(line, token);
  return !quoted && FLAG_BUNDLE_RE.test(value) ? value.replace(/[${}]/g, '') : null;
}

/** The argv after the binary name, up to the end of the command. */
function argvAfter(line, tokens, at) {
  const argv = [];
  for (let i = at + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.op) break;
    if (token.redir) continue;
    const { quoted, value } = word(line, token);
    // In a diagram, what follows an arrow says what the call gives back.
    if (value === '→' || value === '◄──') break;
    if (bundleName(line, token) !== null) continue;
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

/**
 * What the document itself assigns (`=` or `+=`) to a variable: the non-empty literal
 * values, and whether the scan cannot know them all, because there is no literal or
 * a command computes one of them.
 */
function assignedValues(document, name) {
  const assignment = new RegExp(`(?:^|[\\s;&|(\`])${name}\\+?=(?:"([^"]*)"|'([^']*)'|(\\$\\(|[^\\s;&|)\`]*))`, 'gm');
  const all = [...new Set([...document.matchAll(assignment)].map((m) => m[1] ?? m[2] ?? m[3]))];
  const literals = all.filter((value) => value !== '' && !value.includes('$('));
  return { literals, unknown: literals.length === 0 || all.some((value) => value.includes('$(')) };
}

// A global flag is consumed by main() before any spec sees it, and `${GSD_WS:+--ws}`
// spells only half of its pair, the value being a second construct.
const GLOBAL_RE = /^--(?:ws|cwd|project-dir|exit-contract|pick|default|raw|json-errors)(?![\w-])/;

/**
 * The segment once per flag that `${X:+--flag}` or `$(… && echo --flag)` can add, with that one written out.
 * In `${X:+--flag} ${X:+"$X"}` one variable adds the flag and its value (two words, since zsh does not split
 * an unquoted expansion), so both are written out.
 */
function optionalVariants(source) {
  const variants = [];
  const put = (from, to, flags) => {
    if (!GLOBAL_RE.test(flags)) variants.push(source.slice(0, from) + flags + source.slice(to));
  };
  for (let i = 0; i < source.length; i++) {
    const pair = source.slice(i, i + 2);
    if (pair !== '$(' && pair !== '${') continue;
    const end = closing(source, i + 1, source[i + 1], pair === '$(' ? ')' : '}');
    if (end === -1) continue;
    const body = source.slice(i + 2, end);
    if (pair === '$(') {
      for (const [, flag] of body.matchAll(/\becho\s+["']?(--[A-Za-z][\w-]*)/g)) put(i, end + 1, flag);
    } else {
      const [, name, colon, , flags] = /^([A-Za-z_]\w*)(:?)\+(["']?)(--[\s\S]*)\3$/.exec(body) ?? [];
      if (!flags) continue;
      // `${X:+--flag} ${X:+"$X"}`, the zsh-safe form, adds the flag and its value together. Only `:+` on
      // both sides with a quoted value does so for every X; any other pair can leave the flag alone.
      const value = colon
        && new RegExp(`^\\s+\\$\\{${name}:\\+"(\\$\\{?\\w+\\}?)"\\}`).exec(source.slice(end + 1));
      if (value) put(i, end + 1 + value[0].length, `${flags} "${value[1]}"`);
      else put(i, end + 1, flags);
    }
  }
  return variants;
}

/** The family calls of one line that commandLines returned. */
function callsInLine(line) {
  const found = [];
  const tokens = tokenize(line);
  tokens.forEach((token, at) => {
    if (token.op || token.redir || !BINARY_RE.test(bareCommandName(token))) return;
    const argv = routerArgv(argvAfter(line, tokens, at));
    if (argv.length === 0) return;
    if (SINGLE_WORD_VERBS.has(argv[0])) {
      found.push({ argv, source: line.trim() });
      return;
    }
    if (!FAMILIES.has(argv[0])) return;
    // In prose, `init`, `init *`, `init <workflow>` and `state update/patch` name a family, not a call.
    if (!argv[0].startsWith('audit-') && !/^(?:--)?[a-z][a-z-]*$/.test(argv[1] ?? '')) return;
    found.push({ argv, source: line.trim() });
  });
  return found;
}

const callsIn = (source) => commandLines(source).flatMap(callsInLine);

/**
 * `roadmap analyze --json` in the docs names a call without the binary: a declared
 * verb followed by at least one flag. Only its flags are a claim about the CLI, since
 * such a mention leaves the arguments out.
 */
function mentionsIn(line) {
  const argv = routerArgv(argvAfter(line, tokenize(line), -1));
  const oneWord = SINGLE_WORD_VERBS.has(argv[0]) || argv[0]?.startsWith('audit-');
  const declared = oneWord ? Object.hasOwn(CLI_SURFACE, argv[0]) : FAMILIES.has(argv[0]) && Object.hasOwn(CLI_SURFACE, `${argv[0]}.${argv[1]}`);
  if (!declared || !argv.some((token) => token.startsWith('--'))) return [];
  return [{ argv, source: line.trim() }];
}

/**
 * The line once per literal value of each bundle variable in it, and the names of the
 * variables whose values cannot all be known. It reads the line argvAfter reads, so
 * no bundle argvAfter drops can go unseen.
 */
function bundleVariants(line, document) {
  const variants = [];
  const unresolved = [];
  for (const token of tokenize(line)) {
    const name = token.op || token.redir ? null : bundleName(line, token);
    if (name === null) continue;
    const { literals, unknown } = assignedValues(document, name);
    if (unknown) unresolved.push(name);
    for (const value of literals) {
      const flags = value.replace(/<[A-Za-z][A-Za-z0-9 _./|-]*>/g, NEUTRAL);
      variants.push(line.slice(0, token.start) + flags + line.slice(token.end));
    }
  }
  return { variants, unresolved };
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
      const add = (found, variant) => calls.push(...found.map((c) => ({ file, line: segment.line, ...c, variant })));
      const lines = commandLines(segment.text);
      if (!lines.some((line) => callsInLine(line).length > 0)) {
        if (file.startsWith('docs/')) calls.push(...lines.flatMap(mentionsIn).map((c) => ({ file, line: segment.line, ...c, variant: false, mention: true })));
        continue;
      }
      for (const line of lines) {
        const base = callsInLine(line);
        if (base.length === 0) continue;
        add(base, false);
        const bundles = bundleVariants(line, document);
        for (const name of bundles.unresolved) unresolved.add(`${file} ${name}`);
        add(bundles.variants.flatMap(callsInLine), true);
      }
      add(optionalVariants(segment.text).flatMap(callsIn), true);
    }
  }
  return { calls, unresolved: [...unresolved].sort() };
}

module.exports = { shippedVerbCalls, segments, routerArgv, SINGLE_WORD_VERBS };

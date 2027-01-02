'use strict';

/**
 * Judges the `gsd_run` calls of shipped texts against the CLI registry: R1, R2,
 * R3 and R3b (ADR-4909 D4, #6053). The CLI's own parser judges the words; an
 * undeclared flag is a finding also where the CLI ignores it.
 *
 * Limits: a call with a lone ellipsis has only its flags judged, as has one with
 * a word the lint cannot read, which may pass any number of words. A variable
 * takes each literal the file assigns, one at a time; unquoted it is split as
 * bash splits it, while zsh passes one word. Silent: a flag that is the value of
 * `--default`, or that `config-set <key>` stores, also after a bundle. R1 reads
 * the name after `query` anywhere; else only shell fences and launcher code
 * spans are read, and a verb with call-site flags on every line.
 */

const { buildManifest } = require('./gen-cli-surface-manifest.cjs');
const { CLI_SURFACE, withoutIgnoredFlags } = require('../gsd-core/bin/lib/cli-surface.cjs');
const { isFlagToken, parseNamedArgs } = require('../gsd-core/bin/lib/command-arg-projection.cjs');
const { locateFrontmatterFence } = require('../gsd-core/bin/lib/frontmatter-fence.cjs');
const { fencedBlocks, shellFences, logicalLines, readFence } = require('./lib/shipped-markdown.cjs');
const { tokenize, verbOfArgv } = require('./lib/shipped-command-scan.cjs');
const { BINDING_FORMS, MAX_PROSE_LINE, WORKSTREAM_SENTENCE } = require('./lib/shipped-bindings.cjs');

const LAUNCHERS = new Set(['gsd_run', 'gsd_exec', 'gsd-tools', 'gsd-tools.cjs', 'gsd-exec.cjs']);
const LAUNCHER_PATH_RE = /(?:^|\/)gsd-(?:tools|exec)(?:\.cjs)?$|GSD_TOOLS\}?$/;
/** A name or path that runs the launcher of `gsd_exec`. */
const EXEC_PATH_RE = /(?:^|\/)gsd[-_]exec(?:\.cjs)?$/;
const DYNAMIC_RE = /[$`{<]/;
/** `${X:+…}` and `${X+…}`: the words the shell passes only when X is set. */
const CONDITIONAL_RE = /^\$\{[A-Za-z_]\w*:?\+([\s\S]*)\}$/;
/** An expansion that may hold any number of words and flags. */
const BUNDLE_RE = /^\$(?:[@*]|\{[@*]\}|\{[A-Za-z_]\w*\[[@*]\]\}|\{?(?:ARGUMENTS|ARGS|[A-Z0-9_]*_(?:ARGS|OPTS))\}?)$/;
/** An expansion that holds flags, and no positional word. */
const FLAG_BUNDLE_RE = /^\$\{?[A-Z0-9_]*_(?:FLAG|FLAGS|PARAM|PARAMS|FLAG_ARG)\}?$/;
const PLACEHOLDER = '{GSD_WS}';
/** The placeholder as a launcher argument or a flag's value; `${GSD_WS}` is the shell's own expansion. */
const PLACEHOLDER_ARG_RE = /^(?:--[\w-]+=)?\{GSD_WS\}$/;
const EXPANSION_RE = /\$\{?GSD_WS\b/;
const FILLED_RE = /(?<!\$)\{GSD_WS\}/;
const HELD_RE = /\$\{?GSD_WS\b|(?<!\$)\{GSD_WS\}/;
const ARGUMENTS_RE = /\$ARGUMENTS|GSD_ARGS|<arguments>/;
/** An argument that is one variable and nothing else: `$X`, `${X}`, `${X:-}` or `${X:+$X}`. */
const WHOLE_RE = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?::?-|:?\+\$\{?\2\}?)?\})$/;
/** A value that only reads `GSD_WS` again: the variable keeps what it held. */
const SELF_RE = /^\$(?:GSD_WS|\{GSD_WS(?::?[-=]|:?\+\$\{?GSD_WS\}?)?\})$/;
/**
 * The variables with which a call chooses its workstream itself
 * (src/active-workstream-store.cts). `--ws` comes first, then GSD_WORKSTREAM,
 * then the stored pointer, which GSD_SESSION_KEY, first of the session keys,
 * selects. So an ambient GSD_WORKSTREAM outranks a GSD_SESSION_KEY prefix. The
 * exemption holds for that prefix all the same: the call asks for the pointer of
 * a session it names instead of the run's workstream, and what then outranks it
 * is a workstream the user set for this shell.
 */
const WORKSTREAM_CHOOSERS = new Set(['GSD_WORKSTREAM', 'GSD_SESSION_KEY']);
/** Innermost expansion or substitution of a value: what is left without them is text of its own. */
const INNER_EXPANSION_RE = /\$\{[^{}]*\}|\$\([^()]*\)|`[^`]*`|\$(?:\w+|[$!#?@*-])/g;
/** `${X:+}`: empty whatever X holds. */
const EMPTY_RE = /^(?:\$\{[A-Za-z_]\w*:?\+\})?$/;
/** `${GSD_WS:=}`: sets the variable to nothing, so no guard after it stops the block. */
const DEFAULTED_RE = /\$\{GSD_WS:?=\}/;
/** One expansion: the variable and what follows its name. A command substitution is computed, so it is none. */
const EXPANDED_RE = /\$\{?([A-Za-z_]\w*)/g;
/** The operators that leave the name of a `--ws <name>` value. */
const STRIPPED_RE = /^(?:##?\*(?: |\[\[:space:\]\])|#--ws )\}/;
/** `--ws` and its name in one word of a conditional: zsh does not split it. */
const JOINED_RE = /^--ws\s+\S/;
/** `${GSD_WS?…}`: the shell stops the block when the variable is unset. */
const GUARD_RE = /^\$\{GSD_WS\?[^}]*\}$/;
/** `${GSD_WS+…}`: empty only when the variable is unset. */
const IS_SET_RE = /^\$\{GSD_WS\+[^}]*\}$/;
/** The end of a sentence before the next one, and the markers that open a block. */
const SENTENCE_END_RE = /[.!?][*_)"'`]*$/;
const BLOCK_MARKERS_RE = /^\s*(?:>\s*)*(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+)?/;

/**
 * The inputs that a verb takes from the record of `--run <id>` (#7888), so R3 does not ask the call for them. The
 * router of `quick-batch` fills them; tests/quick-batch-modes.process.test.cjs runs those calls.
 */
const RUN_SUPPLIES = Object.freeze({
  'quick-batch.create': ['file'],
  'quick-batch.complete': ['batch', 'description', 'date'],
  'quick-batch.effective-concurrency': ['jobs'],
  'quick-batch.resume': ['batch'],
  'quick-batch.update': ['batch'],
  'quick-batch.item': ['batch'],
  'quick-batch.merge-manifest': ['batch'],
  // Its one input is the run itself.
  'quick-tasks-log': ['run'],
  // The run gives the quick id and the modes; `run` meets both of its groups.
  'quick-tasks-task-json': ['run'],
});

let surface;
function loadSurface() {
  if (surface) return surface;
  const manifest = buildManifest();
  const verbs = new Map();
  for (const entry of manifest.verbs) {
    for (const name of [entry.verb, ...entry.aliases]) verbs.set(name.replace(/ /g, '.'), entry);
  }
  const families = new Set([...verbs.keys()].filter((name) => name.includes('.')).map((name) => name.split('.')[0]));
  surface = { verbs, families, global: manifest.global.flags };
  return surface;
}

/** The arguments the launcher gets from `call`, or null when `call` does not run it. */
function launcherArgs({ name, args }) {
  if (LAUNCHERS.has(name)) return args;
  if (name === 'node' && LAUNCHER_PATH_RE.test(args[0] ?? '')) return args.slice(1);
  return null;
}

/** The launcher that `call` runs: `gsd_exec` in any of its spellings, else `gsd_run`. */
const launcherOf = ({ name, args }) => (EXEC_PATH_RE.test(name === 'node' ? args[0] ?? '' : name) ? 'gsd_exec' : 'gsd_run');

/** `--ws x`, `--ws=x` or a conditional expansion that passes one of them. */
const isWsFlag = (token) =>
  token === '--ws' || token.startsWith('--ws=') || /^--ws(?:[=\s]|$)/.test(CONDITIONAL_RE.exec(token)?.[1] ?? '');

const wholeName = (token) => {
  const match = WHOLE_RE.exec(token);
  return match ? match[1] ?? match[2] : null;
};

/** A value composed from the workstream starts with an expansion of `GSD_WS`. */
const FROM_WORKSTREAM_RE = /^\$\{?GSD_WS\b/;
/**
 * The assignment that gives `name` its value before `pos`, when that value is
 * taken from `GSD_WS`; else undefined. One that reads `name` again keeps it.
 * `assignments` are in text order, and the last one in that order decides,
 * whatever the order the shell would run them in.
 */
function derivation(assignments, name, pos) {
  const again = new RegExp(`^\\$\\{?${name}(?![A-Za-z0-9_])`);
  const last = assignments.findLast((a) => a.name === name && a.pos < pos
    && (EMPTY_RE.test(a.value ?? '') || !again.test(a.value ?? '')));
  const value = last?.value ?? '';
  return FROM_WORKSTREAM_RE.test(value) && !EMPTY_RE.test(value) ? last : undefined;
}

/** Whether no part of the token was quoted: a quoted word is no keyword. */
const bare = (token) => !token.qmask?.includes('1');
const conditionalWords = (token) => CONDITIONAL_RE.exec(token)?.[1].trim() ?? null;

/** `$X` for every spelling of one variable, so its name alone says what it may hold. */
const asVariable = (token) => {
  const name = wholeName(token);
  return name === null ? token : `$${name}`;
};
const isBundle = (token) => BUNDLE_RE.test(asVariable(token));
const isFlagBundle = (token) => FLAG_BUNDLE_RE.test(asVariable(token));

/**
 * Whether `value` expands `GSD_WS` with the `--ws ` it holds, itself or through
 * the variables of `assignments`. The head of `${X:+…}` passes nothing.
 */
function holdsPrefix(value, assignments) {
  const places = new Map();
  assignments.forEach((a, at) => (places.get(a.name) ?? places.set(a.name, []).get(a.name)).push(at));
  /** The last assignment of `name` ahead of the one at `end`, or undefined. */
  const ahead = (name, end) => {
    const all = places.get(name) ?? [];
    let low = 0;
    let high = all.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (all[middle] < end) low = middle + 1;
      else high = middle;
    }
    return all[low - 1];
  };
  const seen = new Set();
  const pending = [[value, assignments.length]];
  while (pending.length) {
    const [text, end] = pending.pop();
    if (text === undefined || text.includes('$(')) continue;
    for (const match of text.matchAll(EXPANDED_RE)) {
      const rest = text.slice(match.index + match[0].length);
      if (STRIPPED_RE.test(rest) || /^:?\+/.test(rest)) continue;
      if (match[1] === 'GSD_WS') return true;
      const at = ahead(match[1], end);
      if (at === undefined || seen.has(at)) continue;
      seen.add(at);
      pending.push([assignments[at].value, at]);
    }
  }
  return false;
}

/**
 * How `call` passes the workstream. `words` holds the positions of the arguments
 * that do, so R3 does not count them. A form that zsh passes as one word is
 * `unsplit`, one that passes `--ws <name>` as the name is `unstripped`; `reads`
 * lists the offsets at which `GSD_WS` must have been set. `reaching` are the
 * assignments that reach the block's own shell, `written` all of them.
 */
function workstreamOf({ args, pos }, reaching, written) {
  const words = new Set();
  const reads = [];
  const conditions = new Set();
  let forwards = false;
  let unsplit = false;
  let unstripped = false;
  const before = written.filter((a) => a.pos < pos);
  // #7877: `--run <id>` gives a verb the workstream of the run. The family `run` takes no workstream from it.
  const verb = args.find((token) => token !== 'query' && !isFlagToken(token));
  const ofRun = verb !== 'run' && !verb?.startsWith('run.');
  /** Notes what `value` passes as the name. */
  const named = (value) => { unstripped ||= holdsPrefix(value, before); };
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (EXPANSION_RE.test(token)) reads.push(pos);
    if (token === PLACEHOLDER) {
      forwards = true;
      words.add(i);
      continue;
    }
    if (ofRun && (token === '--run' || token.startsWith('--run='))) {
      forwards = true;
      words.add(i);
      if (token === '--run' && args[i + 1] !== undefined) words.add(i += 1);
      continue;
    }
    if (isWsFlag(token)) {
      forwards = true;
      words.add(i);
      const inner = conditionalWords(token);
      if (inner !== null) {
        // The flag passes only when this variable is set, so it has to be set.
        const condition = /^\$\{([A-Za-z_]\w*)/.exec(token)[1];
        if (condition !== 'GSD_WS') conditions.add(condition);
        if (JOINED_RE.test(inner)) unsplit = true;
      }
      // `--ws x`, and `${X:+--ws} ${X:+"$X"}`: the next argument is the name.
      const next = args[i + 1];
      const bare = token === '--ws' || inner === '--ws';
      const written = inner ?? token;
      if (written.startsWith('--ws=')) named(written.slice('--ws='.length));
      if (bare && next !== undefined) {
        if (EXPANSION_RE.test(next)) reads.push(pos);
        named(conditionalWords(next) ?? next);
        i += 1;
        words.add(i);
      }
      continue;
    }
    const name = wholeName(token);
    if (name === null) continue;
    if (name === 'GSD_WS') {
      unsplit = true;
      words.add(i);
      continue;
    }
    const from = derivation(reaching, name, pos);
    if (!from) continue;
    words.add(i);
    if (EXPANSION_RE.test(from.value)) reads.push(from.pos);
    if (!/--ws=/.test(from.value)) unsplit = true;
    else {
      forwards = true;
      named(token);
    }
  }
  return { words, reads, forwards, unsplit, unstripped, conditions: [...conditions] };
}

/** The one global flag that takes its value only after `=`. */
const EXIT_CONTRACT_RE = /^--exit-contract=/;

/**
 * `words` is `args` from the verb on; `flags` holds the names of the flags that
 * stand before it, beside `query` and the workstream forwards.
 */
function beforeVerb(args, global) {
  const flags = [];
  let query = false;
  let at = 0;
  while (at < args.length) {
    const token = args[at];
    if (isFlagToken(token)) {
      const name = token.slice(2).split('=')[0];
      if (!EXIT_CONTRACT_RE.test(token)) flags.push(name);
      at += global[name] === 'value' && !token.includes('=') ? 2 : 1;
    } else if (token === PLACEHOLDER || CONDITIONAL_RE.test(token) || wholeName(token) === 'GSD_WS') {
      at += 1;
    } else if (token === 'query' && !query) {
      query = true;
      at += 1;
    } else break;
  }
  return { words: args.slice(at), flags };
}

/** The word `text` starts with, as a verb name is written, without trailing `.` and `-`; or null. */
const nameWord = (text) => /^[A-Za-z0-9][\w.-]*/.exec(text)?.[0].replace(/[.-]+$/, '') ?? null;

/** The second word of a call that names `first`: null after a dotted name, and where it is built at run time. */
const secondWord = (first, word) => (word === undefined || first.includes('.') || DYNAMIC_RE.test(word) ? null : nameWord(word));

/** `{ entry, used, head? }` for the verb at the start of `words`, `{ unknown }`, or null when it is not judged. */
function resolveVerb(words) {
  const { verbs, families } = loadSurface();
  const [first, second] = words;
  if (first === undefined || DYNAMIC_RE.test(first) || first.startsWith('-')) return null;
  const spelled = first === 'check' && second !== undefined ? [first, second.replace(/\./g, '-'), ...words.slice(2)] : words;
  const verb = verbOfArgv(spelled, (key) => verbs.has(key));
  if (verb) return { entry: verbs.get(verb.key), used: verb.used, head: verb.head };
  if (second !== undefined && families.has(first) && DYNAMIC_RE.test(second)) return null;
  // `state` with no subcommand loads the state.
  if (first === 'state' && (second === undefined || second.startsWith('-'))) return { entry: verbs.get('state.load'), used: 1 };
  return { unknown: families.has(first) && second !== undefined ? `${first} ${second}` : first };
}

/**
 * What the words after the verb pass: flag names, the number of positionals, and
 * whether a bundle hides more. `skip` tells which words pass the workstream.
 */
function readInputs(entry, args, skip, raws) {
  const { global } = loadSurface();
  const passed = new Set();
  /** Flag name to the value it takes, where one is written: `{ value, raw }`, `raw` with its quotes. */
  const values = new Map();
  const given = (i) => ({ value: args[i], raw: raws[i] ?? '' });
  // `--flag="$X"`, and `"--flag=$X"` as a whole quoted word.
  const inlineGiven = (i) => {
    const raw = raws[i] ?? '';
    const tail = raw.slice(raw.indexOf('=') + 1);
    return { value: args[i].slice(args[i].indexOf('=') + 1), raw: raw.startsWith('"') ? `"${tail}` : tail };
  };
  /** The flags that the verb does not declare, also where its router takes them without a word. */
  const unknown = [];
  let positionals = 0;
  let bundle = false;
  let flagBundle = false;
  if (entry.verb === 'run-with-timeout') {
    // Every word belongs to the command it runs.
    return { passed, values, unknown, positionals: args.filter((t, i) => t !== '--' && !skip(i)).length, bundle, flagBundle };
  }
  // The flags of these verbs are fields of the caller or of a third party.
  const judged = !entry.openFields && !entry.thirdParty;
  const known = (name) => Object.hasOwn(entry.flags, name) || (entry.ignored ?? []).includes(name) || Object.hasOwn(global, name);
  const take = (flag) => {
    const name = flag.slice(2).split('=')[0];
    passed.add(name);
    values.delete(name);
    if (judged && !known(name) && !EXIT_CONTRACT_RE.test(flag)) unknown.push(name);
    return { name, kind: entry.flags[name] ?? global[name], inline: flag.includes('=') };
  };
  const consumes = (kind) => kind !== undefined && kind !== 'boolean';
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--') break;
    if (skip(i)) continue;
    if (isBundle(token)) { bundle = true; continue; }
    if (isFlagBundle(token)) { flagBundle = true; continue; }
    const conditional = CONDITIONAL_RE.exec(token);
    if (conditional) {
      const inner = conditional[1].split(/\s+/).filter(Boolean);
      const flags = inner.filter((word) => word.startsWith('--')).map(take);
      // `${X:+--flag} ${X:+$X}`: the next conditional word is the flag's value.
      const last = flags.at(-1);
      if (last && !last.inline && consumes(last.kind) && inner.at(-1).startsWith('--') && CONDITIONAL_RE.test(args[i + 1] ?? '')) i += 1;
      else if (!flags.length) positionals += 1;
      continue;
    }
    // `config-set <key> <value>` stores the word after the key, also one that starts with `--`.
    const storedValue = entry.verb === 'config-set' && positionals === 1 && !known(token.slice(2).split('=')[0]);
    if (isFlagToken(token) && !storedValue) {
      const { name, kind, inline } = take(token);
      if (inline) values.set(name, inlineGiven(i));
      if (inline || !consumes(kind)) continue;
      const verbatim = (entry.verbatim ?? []).includes(name);
      const many = kind === 'list' || kind === 'multiword';
      if (i + 1 < args.length && (verbatim || !isFlagToken(args[i + 1]))) values.set(name, given(i + 1));
      while (i + 1 < args.length && (verbatim || !isFlagToken(args[i + 1]))) {
        if (isBundle(args[i + 1])) bundle = true;
        if (isFlagBundle(args[i + 1])) flagBundle = true;
        i += 1;
        if (!many) break;
      }
      continue;
    }
    positionals += 1;
  }
  return { passed, values, unknown: [...new Set(unknown)], positionals, bundle, flagBundle };
}

/** A word that stands for what is left out of a command. */
const ELLIPSIS = new Set(['...', '…']);
/** One whole `{phase_dir}` or `<phase_dir>`. */
const PLACEHOLDER_VALUE_RE = /^(?:\{[^{}$]+\}|<[^<>$]+>)$/;

/** Whether `value` is one command substitution and nothing else. */
function isSubstitution(value) {
  if (/^`[^`]*`$/.test(value)) return true;
  if (!value.startsWith('$(') || value.startsWith('$((')) return false;
  let depth = 0;
  let quote = null;
  for (let i = 1; i < value.length; i += 1) {
    const char = value[i];
    if (char === '\\' && quote !== "'") i += 1;
    else if (quote) quote = char === quote ? null : quote;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return i === value.length - 1;
    }
  }
  return false;
}

/**
 * What is wrong with what a call gives a call-site flag (`given` as readInputs
 * keeps it). It takes the variable named like the flag in double quotes, a
 * placeholder, a command substitution or, where `elidable` (no shell runs the
 * text), an ellipsis, and nothing else. Single quotes and `\$` make literal text.
 */
function callSiteValueProblem(flag, given, elidable) {
  const name = flag.toUpperCase().replace(/-/g, '_');
  const ask = `pass --${flag} "\${${name}}", a placeholder or a command substitution`;
  if (!given) return `--${flag} gets no value: ${ask}`;
  const { value, raw } = given;
  if (PLACEHOLDER_VALUE_RE.test(value) || (elidable && ELLIPSIS.has(value))) return null;
  if (isSubstitution(value) && !/^(?:\$?'|\\)/.test(raw)) return null;
  if (raw === `"$${name}"` || raw === `"\${${name}}"`) return null;
  return value.trim() === '' ? `--${flag} gets an empty value: ${ask}` : `--${flag} gets ${raw}: ${ask}`;
}

/** Whether an ellipsis among `args` leaves words out: one that is not the value of a flag before it. */
function leavesOut(args) {
  if (!args.some((word) => ELLIPSIS.has(word))) return false;
  const { global } = loadSurface();
  const kinds = { ...global, ...resolveVerb(beforeVerb(args, global).words)?.entry?.flags };
  const valueOf = (flag) => flag !== undefined && isFlagToken(flag) && !flag.includes('=') && kinds[flag.slice(2)] !== 'boolean';
  return args.some((word, i) => ELLIPSIS.has(word) && !valueOf(args[i - 1]));
}

const countOf = (member) => Number(/^<(\d+)>$/.exec(member)?.[1] ?? 0);
const describeMember = (member) =>
  (countOf(member) ? `${countOf(member)} positional argument(s)` : `--${member}`);

/** A word whose text the lint cannot know; any word the parser takes for a value. */
const NEUTRAL = '3';
const neutral = (word) =>
  word.replace(/\$\([^()]*\)|`[^`]*`|\$\{[^{}]*\}|\$\w+|\$[@*#?!$-]|\{[^{}]*\}|<[A-Za-z][^<>]*>/g, NEUTRAL);
/** A word the lint replaced ends with this mark and a number; no word of a source holds it. */
const MARK = '\u0001';
/** One word of an unquoted text: an expansion or a placeholder holds its blanks. */
const WORD_RE = /(?:\$\{[^{}]*\}|\$\([^()]*\)|`[^`]*`|\{[^{}]*\}|<[^<>]*>|\S)+/g;
/** A variable or a command substitution; `$((…))` is one number. */
const EXPANSION_WORD_RE = /\$(?!\(\()[\w{(@*#?!$-]|`/;
/** Whether the shell may split what `text`, as written, expands to: an expansion outside quotes. */
const unread = (text) => EXPANSION_WORD_RE.test(text.replace(/'[^']*'|"[^"]*"/g, ''));
/** The commands a substitution may hold beside `echo` and still pass only what its echoes put out. */
const QUIET = new Set(['[', '[[', 'test', 'true', ':']);
const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', '!', 'esac', 'in']);
/** Words that may stand before an `echo`, but hide how often it runs. */
const BLOCK_WORDS = new Set(['{', '}', 'do', 'done']);
const ASSIGNS_RE = /^[A-Za-z_]\w*\+?=/;

/**
 * The words that the `echo` commands of a substitution body put out, one string
 * each; not those of an `echo` in a pipe or redirected. `open` tells that another
 * command stands in the body, so it may put out anything.
 */
function echoesOf(body) {
  // `&>` is one redirection; the lexer would read its `&` as the end of the command.
  const text = body.replace(/\n/g, ';').replace(/&(?=>)/g, ' ');
  const commands = [{ tokens: [], piped: false }];
  const tokens = tokenize(text);
  const branches = tokens.some((token) => token.value === 'case');
  for (const token of tokens) {
    // The `a)` of a `case` branch: what follows it is a command.
    if (branches && !token.op && /^\(?[^()]*\)$/.test(token.value)) commands.push({ tokens: [], piped: false });
    else if (!token.op) commands.at(-1).tokens.push(token);
    else {
      const piped = token.value === '|' || token.value === '|&';
      commands.at(-1).piped ||= piped;
      commands.push({ tokens: [], piped });
    }
  }
  const written = commands.filter((command) => command.tokens.length);
  const put = new Set();
  let open = false;
  for (const { tokens, piped } of written) {
    const words = tokens.filter((token) => !token.redir);
    let at = 0;
    for (; at < words.length; at += 1) {
      const { value } = words[at];
      if (BLOCK_WORDS.has(value)) open = true;
      else if (!SHELL_KEYWORDS.has(value) && !ASSIGNS_RE.test(value)) break;
    }
    const name = words[at]?.value;
    if (name === undefined || QUIET.has(name)) continue;
    // Any other command may put out anything; `case` is one, since its branch is not read.
    if (name !== 'echo') { open = true; continue; }
    // A redirection of stderr (`2>`) leaves the output where it is.
    const redirected = tokens.filter((token) => token.redir && text[token.start - 1] !== '2');
    // `>&2` sends the words to stderr: nothing is put out.
    if (redirected.some((token) => token.value === '>&2')) continue;
    if (piped || redirected.length) { open = true; continue; }
    const said = words.slice(at + 1).map((w) => text.slice(w.start, w.end)).join(' ');
    put.add(said.replace(/^(?:-[neE]+\s+)+/, ''));
  }
  return { put: [...put], open, conditional: written.length > 1 };
}

/** The flags that an assigned value writes out, outside its expansions. */
function writtenFlags(value) {
  let text = value;
  let before;
  do { before = text; text = text.replace(INNER_EXPANSION_RE, NEUTRAL); } while (text !== before);
  return text.split(/\$\(|`/)[0].split(/\s+/).map((word) => word.replace(/["']/g, '')).filter((word) => /^--[A-Za-z]/.test(word));
}

/**
 * What one word of a call can pass to the CLI: `options`, each a list of argv
 * words; words with the same `key` choose the same option. `open`: the shell may
 * pass any number of words here. `shown` takes the written text of each word
 * that is not passed as written.
 */
function choicesOf({ value, raw }, at, assigned, elidable, shown) {
  const quoted = /^\$?["']/.test(raw);
  const single = /^\$?'/.test(raw);
  const mark = (source, text) => {
    const word = source.replaceAll(MARK, '\uFFFD');
    const plain = neutral(word);
    if (plain === word || word.startsWith('-')) return plain;
    const marked = `${plain}${MARK}${shown.size}`;
    shown.set(marked, text);
    return marked;
  };
  const split = (text) => (text.match(WORD_RE) ?? []).map((word) => mark(word.replace(/["']/g, ''), word));
  const name = wholeName(value);
  const conditional = single ? null : CONDITIONAL_RE.exec(value);
  // A quoted word is one word; only `"$@"` and an array may be several.
  const several = (isBundle(value) || isFlagBundle(value)) && value.includes('@');
  if (name !== null && !quoted) {
    const values = assigned(name);
    const filled = values.filter((text) => text !== '');
    const given = filled.length ? filled : values;
    const word = [mark(value, raw)];
    const options = given.map((text) => {
      if (!/[$`]/.test(text)) return split(text);
      // What the value starts with stays a word, so a flag after it is not its value.
      const passed = [...(/^[$`]/.test(text) ? word : []), ...writtenFlags(text)];
      return passed.length ? passed : word;
    });
    if (!options.length) options.push(word, ...(conditional ? [[]] : []));
    return { key: name, options, open: !given.length || given.some((text) => /[$`]/.test(text)) };
  }
  if (conditional) {
    const key = /^\$\{(\w+)/.exec(value)[1];
    // Quoted, the expansion is one word: what it holds, or the empty word.
    const options = quoted ? [[mark(conditional[1].replace(/["']/g, ''), raw)], ['']] : [split(conditional[1]), []];
    return { key, options, open: several || (!quoted && unread(conditional[1])) };
  }
  if (!quoted && /^(?:\$\((?!\()|`)/.test(value) && isSubstitution(value)) {
    const echoed = echoesOf(value.slice(value[0] === '`' ? 1 : 2, -1));
    const options = echoed.put.map(split);
    if (!options.length) options.push(echoed.open ? [mark(value, raw)] : []);
    else if (echoed.conditional) options.push([]);
    return { key: `echo ${at}`, options, open: echoed.open || echoed.put.some(unread) };
  }
  const text = elidable && !quoted ? value.replace(/^\[+|\]+$/g, '').replace(/(?:\.\.\.|…)$/, '') : value;
  return { key: at, options: [text === '' && !quoted ? [] : [mark(text, raw)]], open: several || (!quoted && unread(raw)) };
}

/** `words` as the router gets them: without the global flags that main() takes first. */
function withoutGlobals(words) {
  const { global } = loadSurface();
  const kept = [];
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === '--') return [...kept, ...words.slice(i)];
    const name = isFlagToken(words[i]) ? words[i].slice(2).split('=')[0] : null;
    if (EXIT_CONTRACT_RE.test(words[i])) continue;
    if (name === null || !Object.hasOwn(global, name)) kept.push(words[i]);
    else if (global[name] === 'value' && !words[i].includes('=')) i += 1;
  }
  return kept;
}

/** The finding of one refusal of the parser. */
function refusalOf(entry, { arg, reason }, shown) {
  if (reason.startsWith('unexpected positional')) {
    const word = shown.get(arg) ?? arg;
    return { rule: 'R2', reason: 'surplus_word', detail: `${entry.verb} takes no further word: ${word || '""'}` };
  }
  const flag = arg.slice(2).split('=')[0];
  const declared = Object.hasOwn(entry.flags, flag) || entry.ignored?.includes(flag);
  if (arg !== `--${flag}` || !declared) {
    const detail = declared ? `${entry.verb} does not take --${flag}=value: write --${flag} value`
      : `${entry.verb} has no flag --${flag}`;
    return { rule: 'R2', reason: 'unknown_flag', detail };
  }
  if (reason.endsWith('more than once')) return { rule: 'R2', reason: 'refused_call', detail: `${entry.verb}: ${reason}` };
  return { rule: 'R3', reason: 'missing_required_input', flag, detail: `${entry.verb}: ${reason}` };
}

/**
 * The flags of `argv` that the verb does not declare: the router of some verbs
 * takes them without a word.
 */
function undeclared(entry, argv, head) {
  const names = readInputs(entry, argv.slice(head.length), () => false, []).unknown;
  // `progress --json` names a format in its second word.
  return argv[0] === 'progress' && argv[1] === '--json' ? names.filter((name) => name !== 'json') : names;
}

/**
 * What the CLI refuses or ignores in the words after the verb, over every argv
 * they can make: each unknown flag, else the first refusal. `words` is
 * `{ value, raw }` each, `assigned(name)` the values the file gives a variable,
 * `head` the verb words of the argv.
 */
function cliRefusal(entry, words, assigned, elidable, head = entry.verb.split('.')) {
  // A lone ellipsis leaves words out, so only the flags of the call are judged.
  const elided = words.some(({ value }, i) => ELLIPSIS.has(value) && !(i > 0 && isFlagToken(words[i - 1].value)));
  const spec = CLI_SURFACE[entry.verb];
  /** A marked word of an argv to the text that it replaces. */
  const shown = new Map();
  const choices = words.map((word, at) => choicesOf(word, at, assigned, elidable, shown));
  const open = choices.some((choice) => choice.open);
  // Each option of each key once, the other keys at their first.
  const variants = [[null, 0]];
  for (const { key, options } of choices) {
    for (let i = 1; i < options.length; i += 1) variants.push([key, i]);
  }
  const found = new Map();
  for (const [varied, option] of variants) {
    const passed = choices.flatMap(({ key, options }) => (key === varied ? options[option] ?? options[0] : options[0]));
    // A call that passes an input in one of its cases has it, so an option that passes nothing misses none.
    const emptied = varied !== null && choices.some(({ key, options }) => key === varied && options[option]?.every((w) => w === ''));
    const argv = withoutIgnoredFlags([...head, ...withoutGlobals(passed)]);
    for (const name of undeclared(entry, argv, head)) {
      const detail = `${entry.verb} has no flag --${name}`;
      found.set(detail, { rule: 'R2', reason: 'unknown_flag', detail });
    }
    // After an unknown flag, or beside a word that may pass any number of words, only further unknown
    // flags count, and a flag given twice.
    let flagsOnly = open;
    while (!elided) {
      const result = parseNamedArgs(argv, spec);
      if (result.ok) break;
      const refusal = refusalOf(entry, result, shown);
      const unknown = refusal.reason === 'unknown_flag';
      const skipped = emptied && refusal.reason === 'missing_required_input';
      if (unknown || refusal.reason === 'refused_call' || (!flagsOnly && !skipped)) found.set(refusal.detail, refusal);
      if (!unknown && !flagsOnly) break;
      flagsOnly = true;
      const at = isFlagToken(result.arg) ? argv.indexOf(result.arg) : argv.lastIndexOf(result.arg);
      if (at === -1) break;
      argv.splice(at, 1);
    }
  }
  return [...found.values()];
}

/**
 * The R1, R2 and R3 findings of one launcher call, and the verb it names; `skip`
 * as in readInputs, `assigned` and `elidable` as in cliRefusal. `verbOnly` tells
 * that no argument follows the verb, `tail` holds those that do. `by` is the
 * launcher that runs the call: the registry names the one of each verb (#7875).
 */
function judgeCall(args, skip, raws, assigned, elidable = false, by = 'gsd_run') {
  const { global } = loadSurface();
  const { words, flags } = beforeVerb(args, global);
  const stray = flags.filter((name) => !Object.hasOwn(global, name))
    .map((name) => ({ rule: 'R2', reason: 'unknown_flag', detail: `gsd-tools has no flag --${name} before the verb` }));
  const resolved = resolveVerb(words);
  const name = words[0];
  const second = secondWord(name, words[1]);
  if (!resolved) return { found: stray, entry: null, name, second, verbOnly: words.length <= 1 };
  if (resolved.unknown) {
    return { found: [...stray, { rule: 'R1', reason: 'unknown_verb', detail: `gsd-tools has no verb ${resolved.unknown}` }],
      entry: null, name, second, verbOnly: words.length <= resolved.unknown.split(' ').length };
  }
  const { entry, used } = resolved;
  const offset = args.length - words.length + used;
  const tail = words.slice(used);
  const { passed, values, positionals, bundle, flagBundle } = readInputs(entry, tail, (i) => skip(i + offset), raws.slice(offset));
  // Global flags before the verb count as passed.
  for (const name of flags) if (Object.hasOwn(global, name)) passed.add(name);
  // #7878: `--run <id>` after the verb is skipped as a workstream forward, and it still meets a need for `run`.
  if (tail.some((word) => word === '--run' || word.startsWith('--run='))) passed.add('run');
  const found = [...stray];
  const declared = CLI_SURFACE[entry.verb.replace(/ /g, '.')];
  // A shipped text does not write through `gsd_run` what a verb may never write.
  const never = declared?.writeTargets?.some((target) => target.kind === 'never');
  const wanted = never ? 'gsd_exec' : declared?.launcher;
  // `gsd_exec` may also run a verb whose write targets the registry declares.
  const allowed = wanted === by || (by === 'gsd_exec' && declared?.writeTargets !== undefined);
  if (wanted && !allowed) {
    found.push({ rule: 'R1', reason: 'wrong_launcher', detail: `${entry.verb} runs through ${wanted}, not ${by}` });
  }
  /** The flags a finding already names. */
  const named = new Set();
  const groups = [...entry.needs, ...(entry.callSiteFlags ?? []).map((flag) => [flag])];
  const fromRun = args.some((word) => word === '--run' || word.startsWith('--run=')) ? RUN_SUPPLIES[entry.verb] ?? [] : [];
  const met = (member) => (countOf(member) ? positionals >= countOf(member) : passed.has(member) || fromRun.includes(member));
  for (const group of bundle ? [] : groups) {
    // A flag variable may hold any flag, so a group of flags only is not judged.
    if (flagBundle && !group.some(countOf)) continue;
    if (!group.some(met)) {
      for (const member of group) named.add(member);
      found.push({ rule: 'R3', reason: 'missing_required_input', detail: `${entry.verb} needs ${group.map(describeMember).join(' or ')}` });
    }
  }
  for (const flag of entry.callSiteFlags ?? []) {
    const problem = passed.has(flag) && callSiteValueProblem(flag, values.get(flag), elidable);
    if (!problem) continue;
    named.add(flag);
    found.push({ rule: 'R3', reason: 'missing_required_input', detail: `${entry.verb}: ${problem}` });
  }
  const after = tail.map((value, i) => ({ value, raw: raws[i + offset] ?? '' })).filter((word, i) => !skip(i + offset));
  found.push(...cliRefusal(entry, after, assigned, elidable, resolved.head).filter((finding) => !named.has(finding.flag)));
  return { found, entry, name, second, verbOnly: words.length <= used, tail };
}

/** Whether the file holds a workstream: it binds GSD_WS, reads --ws from its arguments, passes or writes it anywhere. */
function holdsWorkstream(text, readings) {
  if (HELD_RE.test(text) || readings.some((r) => r.assignments.some((a) => a.name === 'GSD_WS')
    || r.calls.some((call) => launcherArgs(call)?.some(isWsFlag)))) return true;
  return text.split(/\r\n?|\n/).some((line) => line.length <= MAX_PROSE_LINE
    && ((/--ws\b/.test(line) && ARGUMENTS_RE.test(line))
      || BINDING_FORMS.some((row) => [...row.prose(line)].includes('GSD_WS'))));
}

/** The last line of the command that starts on `line` and may go on after a `\`. */
function lastLine(lines, line) {
  let last = line;
  while (lines[last - 1]?.endsWith('\\')) last += 1;
  return last;
}

const SEQUENTIAL = (op) => op !== '&&' && op !== '||' && op !== '|' && op !== '|&';
const OPENERS = new Set(['{', 'if', 'for', 'while', 'until', 'case', 'select']);
const CLOSERS = new Set(['}', 'fi', 'done', 'esac']);
const PREFIXES = new Set(['then', 'do', 'else', 'elif', '!']);

/** `[[ -z "${GSD_WS+x}" ]]` and its spellings, with `-z` or `-n` as `flag`. */
function testsWhetherSet(words, flag) {
  const [head, ...rest] = words;
  const operands = head === '[[' && rest.at(-1) === ']]' ? rest.slice(0, -1)
    : head === '[' && rest.at(-1) === ']' ? rest.slice(0, -1)
      : head === 'test' ? rest : [];
  return operands.length === 2 && operands[0] === flag && IS_SET_RE.test(operands[1]);
}

/**
 * A fence's `guards`, the places from which the block's own shell has stopped
 * unless `GSD_WS` is set, and `top`, the offsets at which the words of a command
 * that always runs in that shell end. A guard is `: "${GSD_WS?}"`, or a test for unset
 * that exits, and it stands where it always runs: at the top level, not after
 * `&&` or `||`, not in a pipe or in the background. A quoted or escaped `$` is
 * no expansion, a test behind `!` is turned around, and after `${GSD_WS:=}` the
 * variable is set. A guard stands at `pos`, the offset from which it has
 * stopped the block, and is named by its `line`.
 */
function readTop(fence) {
  const tokens = [];
  for (const { line, tokens: words } of logicalLines(fence)) {
    for (const token of words) if (!token.redir) tokens.push({ token, line });
    const last = tokens.at(-1)?.token;
    if (last && !(last.op && ['&&', '||', '|', '|&', '('].includes(last.value))) tokens.push({ token: { op: true, value: ';' }, line });
  }
  const guards = [];
  const top = new Set();
  const stack = [];
  let ends = [];
  let words = [];
  let start = 0;
  let before = ';';
  let armed = null;
  let negated = false;
  let defaulted = false;
  const guard = (at, pos) => {
    if (defaulted) return;
    guards.push({ line: fence.startLine + fence.body.slice(0, at).split('\n').length, pos });
  };
  const end = (after) => {
    if (words.length) {
      const frame = stack.at(-1);
      const [head] = words;
      const always = stack.length === 0 && SEQUENTIAL(before);
      if (always && !['|', '|&', '&'].includes(after)) for (const at of ends) top.add(at);
      if (always && head === ':' && words.length === 2 && GUARD_RE.test(words[1]) && SEQUENTIAL(after) && after !== '&') guard(start, ends.at(-1));
      if (head === 'exit' && armed !== null && before === armed.op) guard(armed.at, ends[0]);
      if (head === 'exit' && frame?.exits && SEQUENTIAL(before)) guard(frame.at, ends[0]);
      if (frame?.kind === 'if' && !frame.body) {
        frame.conditions += 1;
        frame.test = !negated && frame.top && frame.conditions === 1 && testsWhetherSet(words, '-z');
      }
      armed = null;
      if (!negated && always && testsWhetherSet(words, '-z') && after === '&&') armed = { at: start, op: '&&' };
      if (!negated && always && testsWhetherSet(words, '-n') && after === '||') armed = { at: start, op: '||' };
    }
    words = [];
    ends = [];
    negated = false;
    before = after;
  };
  const open = (kind, at) => {
    const top = stack.length === 0 && SEQUENTIAL(before);
    const exits = kind === '{' && armed !== null && before === armed.op;
    stack.push({ kind, at: exits ? armed.at : at, top, exits, conditions: 0, body: false, test: false });
    armed = null;
    before = ';';
  };
  for (const { token } of tokens) {
    const { value } = token;
    if (token.op) {
      const inCase = stack.at(-1)?.kind === 'case';
      end(value === '(' || value === ')' ? ';' : value);
      if (value === '(' && !inCase) open('(', token.start);
      else if (value === ')' && !inCase) stack.pop();
      continue;
    }
    const keyword = bare(token) ? value : null;
    if (!words.length && keyword !== null) {
      if (OPENERS.has(keyword)) { open(keyword, token.start); continue; }
      if (CLOSERS.has(keyword)) { stack.pop(); continue; }
      if (PREFIXES.has(keyword)) {
        if (keyword === '!') negated = true;
        const frame = stack.at(-1);
        if (frame?.kind === 'if' && keyword !== '!') {
          frame.body = keyword === 'then';
          frame.exits = keyword === 'then' && frame.test;
          if (keyword !== 'then') frame.test = false;
        }
        continue;
      }
    }
    if (words[0] === 'function' && keyword === '{') { words = []; open('{', token.start); continue; }
    if (!words.length) start = token.start;
    ends.push(token.end);
    const raw = fence.body.slice(token.start, token.end);
    words.push(raw.startsWith("'") || raw.includes('\\$') ? `literal ${value}` : value);
    if (DEFAULTED_RE.test(value)) defaulted = true;
  }
  return { guards, top };
}

/** A line of markup only, such as `<process>` or `<step name="a">`. */
const TAG_LINE_RE = /^[^\S\n]*<\/?[A-Za-z][^<>]*>[^\S\n]*$/;
/** A heading or list item, also quoted: it opens a block of its own. */
const OPENS_BLOCK_RE = /^[^\S\n]*(?:>[^\S\n]*)*(?:#{1,6}|[-*+]|\d+[.)])[^\S\n]/;
const HEADING_RE = /^[^\S\n]*(?:>[^\S\n]*)*#{1,6}[^\S\n]/;
const LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])[^\S\n]/;
const INDENTED_RE = /^(?: {4}|\t)/;

/**
 * The prose of a text, one string for each paragraph, heading or list item:
 * without frontmatter, fences, HTML comments, tag lines and indented code.
 */
function proseBlocks(text) {
  const lines = text.split(/\r\n?|\n/);
  for (const block of fencedBlocks(text)) {
    const end = block.closed ? block.startLine + block.body.split('\n').length : lines.length - 1;
    for (let at = block.startLine - 1; at <= end; at += 1) lines[at] = '';
  }
  const joined = lines.join('\n');
  const frontmatter = locateFrontmatterFence(joined);
  const shown = joined.slice(frontmatter?.closed ? frontmatter.closingFenceEnd : 0)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const blocks = [];
  let block = [];
  let inList = false;
  let afterGap = true;
  const end = () => {
    if (block.length) blocks.push(block.join(' ').replace(/\s+/g, ' ').trim());
    block = [];
  };
  for (const line of shown.split('\n')) {
    // Indented code cannot interrupt a paragraph, and in a list the indent is the item's own.
    if (!line.trim() || TAG_LINE_RE.test(line) || (afterGap && !inList && INDENTED_RE.test(line))) {
      end();
      afterGap = true;
      continue;
    }
    afterGap = false;
    if (!/^\s/.test(line)) inList = LIST_ITEM_RE.test(line);
    if (OPENS_BLOCK_RE.test(line)) end();
    block.push(line.replace(BLOCK_MARKERS_RE, ''));
    if (HEADING_RE.test(line)) end();
  }
  end();
  return blocks;
}

/** Whether `sentence` stands in a block as a sentence of its own, bold or not. */
function states(blocks, sentence) {
  return blocks.some((block) => {
    for (let at = block.indexOf(sentence); at !== -1; at = block.indexOf(sentence, at + 1)) {
      const before = block.slice(Math.max(0, at - 12), at).replace(/[\s*_]+$/, '');
      if (before === '' || SENTENCE_END_RE.test(before)) return true;
    }
    return false;
  });
}

/** Whether the call's own prefix sets a chooser to a value that cannot be empty. */
function choosesWorkstream(call) {
  return (call.prefix ?? []).some((assignment) => {
    const at = assignment.indexOf('=');
    if (!WORKSTREAM_CHOOSERS.has(assignment.slice(0, at))) return false;
    let text = assignment.slice(at + 1);
    let before;
    do { before = text; text = text.replace(INNER_EXPANSION_RE, ''); } while (text !== before);
    return text.trim() !== '';
  });
}

/** A code span of prose, which may wrap but holds no blank line. */
const SPAN_RE = /(?<!`)(`+)(?!`)((?:(?!\n[^\S\n]*\n)[\s\S])+?)(?<!`)\1(?!`)/g;
const SPAN_LAUNCHER_RE = /\b(?:gsd_run|gsd_exec|gsd-(?:tools|exec)(?:\.cjs)?["']?)\s/;
/** The guard first, or an assignment that is a command of its own. */
const SPAN_GUARD_RE = /^\s*: "\$\{GSD_WS\?\}"\s*(?:;|&&)/;
const SPAN_ASSIGNMENT_RE = /(?:^|[;&(]\s*|\bexport\s+)GSD_WS=(?:"[^"]*"|'[^']*'|[^\s;&|]*)\s*(?:;|&&)/;

/** The code spans of prose that run the launcher, each `{ line, command }`. */
function launcherSpans(text) {
  const lines = text.split(/\r\n?|\n/);
  for (const block of fencedBlocks(text)) {
    const end = block.closed ? block.startLine + block.body.split('\n').length : lines.length - 1;
    for (let at = block.startLine - 1; at <= end; at += 1) lines[at] = '';
  }
  const prose = lines.join('\n');
  return [...prose.matchAll(SPAN_RE)].filter((match) => SPAN_LAUNCHER_RE.test(match[2]))
    .map((match) => ({ line: prose.slice(0, match.index).split('\n').length, command: match[2] }));
}

/**
 * Whether a command in prose expands GSD_WS with nothing before it that stops on a forgotten
 * assignment. Whoever runs a code span runs it in a shell of its own.
 */
function expandsUnguarded(command) {
  const use = command.search(EXPANSION_RE);
  if (use === -1 || SPAN_GUARD_RE.test(command)) return false;
  const assigned = SPAN_ASSIGNMENT_RE.exec(command);
  return !assigned || assigned.index >= use;
}

/** A command of prose read as a script of one line. */
function readSpan(command) {
  // A code span that wraps is one command, and `<phase>` stands for an argument, not a redirection.
  const body = command.replace(/\s*\n\s*(?:>\s*)?/g, ' ').replace(/<[A-Za-z][^<>]*>/g, '{x}');
  return readFence({ body, startLine: 1 });
}

/** The arguments that launcherArgs keeps of `call`, as written. */
const rawsOf = (call, args) => call.raws.slice(call.args.length - args.length);

/**
 * The commands of prose that state a launcher call, each `{ line, end, reading }`: not one in which an ellipsis
 * leaves words out, which only names a call. R1 to R4 read these.
 */
function statedSpans(text) {
  return launcherSpans(text)
    .map(({ line, command }) => ({ line, end: line + command.split('\n').length - 1, reading: readSpan(command) }))
    .filter(({ reading }) => {
      const stated = reading.calls.map(launcherArgs).filter(Boolean);
      return stated.length > 0 && !stated.some(leavesOut);
    });
}

/** `assigned(name)`: the values that any of `readings` gives the variable. */
const assignedIn = (readings) => (name) => readings.flatMap((reading) => reading.assignments)
  .filter((a) => a.name === name && a.value !== undefined).map((a) => a.value);

/**
 * R1, R2 and R3 of one command of prose: none for a bare verb, which only names it.
 * `file` holds the readings of the text's shell fences.
 */
function judgeStated(call, args, reading, file) {
  const ws = workstreamOf({ args, pos: call.pos }, reading.assignments, reading.assignments);
  const { found, entry, name, second, verbOnly, tail } = judgeCall(args, (i) => ws.words.has(i), rawsOf(call, args),
    assignedIn([...file, reading]), true, launcherOf(call));
  return { found: verbOnly ? [] : found, entry, name, second, verbOnly, tail };
}

/** The R1, R2 and R3 findings of the commands in code spans; `read` gets each call that was read. */
function judgeSpans(text, lines, file, read) {
  return statedSpans(text).flatMap(({ line, end, reading }) => reading.calls.flatMap((call) => {
    const args = launcherArgs(call);
    if (!args) return [];
    const { found, name, second, verbOnly } = judgeStated(call, args, reading, file);
    // A bare verb in prose is not judged here, so judgeWritten still reads it.
    if (!verbOnly) read.push({ by: 'span', line, last: Math.max(end, lastLine(lines, line)), name, second });
    return found.map((finding) => ({ ...finding, line, last: lastLine(lines, line) }));
  }));
}

/**
 * The `lines` of `text` without its shell fences and its launcher code spans (what neither reader above reads), and
 * in `fenced` the indexes of all lines that a fence holds.
 */
function looseLines(text) {
  const lines = text.split(/\r\n?|\n/);
  const blocks = fencedBlocks(text);
  const range = (block) => [block.startLine - 1,
    block.closed ? block.startLine + block.body.split('\n').length : lines.length - 1];
  const prose = [...lines];
  for (const [from, to] of blocks.map(range)) prose.fill('', from, to + 1);
  const loose = prose.join('\n')
    .replace(SPAN_RE, (span, ticks, command) => (SPAN_LAUNCHER_RE.test(command) ? span.replace(/[^\n]/g, ' ') : span))
    .split('\n');
  const shell = new Set(shellFences(text).map((block) => block.startLine));
  const fenced = new Set();
  for (const block of blocks) {
    const [from, to] = range(block);
    for (let at = from; at <= to; at += 1) {
      fenced.add(at);
      if (!shell.has(block.startLine)) loose[at] = lines[at];
    }
  }
  return { loose, fenced };
}

/** A line that goes on the sentence of the line before it: it opens no block and writes no call of its own. */
const wraps = (line) => line.trim() !== '' && !/^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|\||```|~~~|<\/?[A-Za-z])/.test(line)
  && !SPAN_LAUNCHER_RE.test(`${line} `);

/**
 * The command text that starts on line `at`: with the lines a `\` joins to it
 * and, in prose, the lines that wrap its paragraph. `next` is the last line the
 * `\` joined.
 */
function wholeLine({ loose, fenced }, at) {
  const parts = [loose[at]];
  let next = at;
  while (next + 1 < loose.length && loose[next].endsWith('\\')) {
    parts[parts.length - 1] = parts.at(-1).slice(0, -1);
    next += 1;
    parts.push(loose[next]);
  }
  if (!fenced.has(at) && !/^\s*(?:#|\|)/.test(loose[at])) {
    for (let i = next + 1; i < loose.length && !fenced.has(i); i += 1) {
      const line = loose[i].replace(/^\s*>\s?/, '');
      if (!wraps(line)) break;
      parts.push(line);
    }
  }
  return { line: parts.join(' '), next };
}

// Where a sentence ends: its mark before a new sentence or the end of the text, and a comma or colon after a word.
const SENTENCE_STOP_RE = /(?<![\s.])[.!?](?=\s+[A-Z`(]|\s*$)|(?<=["'}>)\w])[,:](?=\s|$)/g;

/** `rest` up to the end of its sentence, outside quotes: the mark is no part of the last word. */
function firstSentence(rest) {
  const open = { "'": false, '"': false };
  let from = 0;
  for (const stop of rest.matchAll(SENTENCE_STOP_RE)) {
    for (; from < stop.index; from += 1) {
      if (Object.hasOwn(open, rest[from])) open[rest[from]] = !open[rest[from]];
    }
    if (!open["'"] && !open['"']) return rest.slice(0, stop.index);
  }
  return rest;
}

const LAUNCHER_AT_RE = new RegExp(SPAN_LAUNCHER_RE.source, 'g');

/** Each command `line` writes, from a launcher to the next one, a closing tag or the backtick that opened it. */
function writtenCommands(line) {
  const matches = [...line.matchAll(LAUNCHER_AT_RE)];
  return matches.map((match, i) => {
    let rest = line.slice(match.index + match[0].length, matches[i + 1]?.index).split(/<\/[A-Za-z]/)[0];
    if (line[match.index - 1] === '`') rest = rest.split('`')[0];
    return `${/^gsd[-_]exec/.test(match[0]) ? 'gsd_exec' : 'gsd_run'} ${firstSentence(rest)}`;
  });
}

/** Whether what follows the verb is an argument of a command: words alone are a sentence about a verb of flags. */
function statesArguments(entry, tail) {
  if (entry.needs.some((group) => group.some(countOf))) return tail.length > 0;
  return tail.some((word) => isFlagToken(word) || word.startsWith('$'));
}

/**
 * A verb with call-site flags is judged wherever a text writes its call: also
 * in a fence of another language, in prose without backticks and in `<code>`.
 */
function judgeLoose(text, lines, file, read) {
  const written = looseLines(text);
  const found = [];
  for (let at = 0; at < written.loose.length; at += 1) {
    if (!SPAN_LAUNCHER_RE.test(`${written.loose[at]} `)) continue;
    const { line, next } = wholeLine(written, at);
    for (const command of writtenCommands(line)) {
      const reading = readSpan(command);
      for (const call of reading.calls) {
        const args = launcherArgs(call);
        if (!args || leavesOut(args)) continue;
        const stated = judgeStated(call, args, reading, file);
        if (!stated.entry?.callSiteFlags || !statesArguments(stated.entry, stated.tail)) continue;
        read.push({ by: 'loose', line: at + 1, last: lastLine(lines, at + 1), name: stated.name, second: stated.second });
        // A sentence that goes on after a call adds words to it, so a surplus word is not judged here.
        found.push(...stated.found.filter((finding) => finding.reason !== 'surplus_word')
          .map((finding) => ({ ...finding, line: at + 1, last: lastLine(lines, at + 1) })));
      }
    }
    at = next;
  }
  return found;
}

/**
 * How each launcher call of a command in prose passes the workstream. `missing` is the entry of a
 * verb that depends on it, gets none and has an argument of its own: a bare verb only names it.
 */
function spanForwards(command) {
  const { calls, assignments } = readSpan(command);
  return calls.flatMap((call) => {
    const args = launcherArgs(call);
    if (!args) return [];
    const ws = workstreamOf({ args, pos: call.pos }, assignments, assignments);
    const { words } = beforeVerb(args, loadSurface().global);
    const resolved = resolveVerb(words);
    const missing = !ws.forwards && !choosesWorkstream(call) && resolved?.entry?.workstreamScoped
      && words.length > resolved.used ? resolved.entry : null;
    return [{ unsplit: ws.unsplit, unstripped: ws.unstripped, missing }];
  });
}

const UNSPLIT = 'zsh passes this as one word: write ${GSD_WS:+--ws=${GSD_WS##* }}';
const UNSTRIPPED = 'GSD_WS holds "--ws <name>", so this passes all of it as the name: write ${GSD_WS:+--ws=${GSD_WS##* }}';

/** `<launcher> query <name>` wherever a text writes it; the name is the last group. */
const WRITTEN_NAME_RE = /(?:\bgsd_run|\bgsd_exec|\bgsd-(?:tools|exec)(?:\.cjs)?["']?|\bGSD_TOOLS\}?["']?)[ \t]+(?:--[\w-]+(?:=\S+)?[ \t]+)*query(?:[ \t]|\\\r?\n)+([A-Za-z0-9][\w.-]*)/g;
/** What fills a name that a text leaves open. */
const OPEN_NAME_RE = /^(?:[<{$*[]|…|\.\.)/;
/** The second word of a name: a subcommand, where the name has no dot. */
const SECOND_WORD_RE = /^(?:[ \t]|\\\n)+([A-Za-z0-9][\w.-]*)/;
/** What continues a word: not `</code>`, a closing quote or backtick, or an escaped line end or quote of a string. */
const GOES_ON_RE = /^(?:[${]|<(?!\/)|["'`](?=[\w$-])|\\(?![nrt"'`]))/;
const CODE_TAG_RE =/<code\b[^>]*>[\s\S]*?<\/code>/g;

/** `inCode(offset)`: whether a fence, a code span or `<code>` holds it. `text` has \n line ends. */
function codeIn(text) {
  const lines = text.split('\n');
  const starts = [];
  lines.reduce((at, line) => { starts.push(at); return at + line.length + 1; }, 0);
  const ranges = [];
  const prose = [...lines];
  for (const block of fencedBlocks(text)) {
    const from = block.startLine - 1;
    const to = Math.min(lines.length - 1, block.closed ? block.startLine + block.body.split('\n').length : lines.length - 1);
    ranges.push([starts[from], starts[to] + lines[to].length]);
    for (let at = from; at <= to; at += 1) prose[at] = ' '.repeat(lines[at].length);
  }
  for (const pattern of [SPAN_RE, CODE_TAG_RE]) {
    for (const match of prose.join('\n').matchAll(pattern)) ranges.push([match.index, match.index + match[0].length]);
  }
  return (offset) => ranges.some(([from, to]) => from <= offset && offset < to);
}

/**
 * R1 for the written command names that no command reader read (`read`, as judgeText
 * collects it): every name in code, in plain prose one with a dot.
 */
function judgeWritten(source, read) {
  const text = source.replace(/\r\n?/g, '\n');
  const inCode = codeIn(text);
  const taken = new Set();
  /**
   * Whether a reader read this site: each of its calls answers for one site. A second
   * word has to agree where the site writes one (`second`); else the first word does.
   */
  const readAt = (line, name, second) => {
    const here = read.filter((call) => !taken.has(call) && call.line <= line && line <= call.last
      && nameWord(call.name ?? '') === name && (second === null || call.second === second));
    // A site without a readable second word leaves the calls that have one to their sites.
    if (second === null) here.sort((a, b) => (a.second === null ? 0 : 1) - (b.second === null ? 0 : 1));
    const mine = new Map();
    for (const call of here) if (!mine.has(call.by)) mine.set(call.by, call);
    for (const call of mine.values()) taken.add(call);
    return mine.size > 0;
  };
  return [...text.matchAll(WRITTEN_NAME_RE)].flatMap((match) => {
    const end = match.index + match[0].length;
    const after = text.slice(end);
    const line = text.slice(0, match.index).split('\n').length;
    const name = match[1].replace(/[.-]+$/, '');
    const word = name === match[1] && !name.includes('.') ? SECOND_WORD_RE.exec(after) : null;
    // What goes on as a variable, a placeholder, a brace list or a glued quote is not the word as written.
    const rest = word ? after.slice(word[0].length) : '';
    const open = GOES_ON_RE.test(rest) ||(/[._-]$/.test(word?.[1] ?? '') && OPEN_NAME_RE.test(rest));
    const second = word && !open ? nameWord(word[1]) : null;
    if (readAt(line, name, second)) return [];
    // `<verb>` never matches; `init.<workflow>`, `init.*` and `init...` name no verb either.
    if (/\.\.|…$/.test(match[1]) || (/[._-]$/.test(match[1]) && OPEN_NAME_RE.test(after))) return [];
    if (!name.includes('.') && !inCode(match.index)) return [];
    const written = word ? nameWord(word[1]) : null;
    // A family with no subcommand written is known.
    if (written === null && loadSurface().families.has(name)) return [];
    const unknown = resolveVerb(written === null ? [name] : [name, written])?.unknown;
    if (!unknown) return [];
    const at = text.slice(0, end).split('\n').length;
    return [{ rule: 'R1', reason: 'unknown_verb', line: at, last: at, detail: `gsd-tools has no verb ${unknown}` }];
  });
}

/** The findings of one file: `{ rule, reason, line, last, detail }`. */
function judgeText(text) {
  const fences = shellFences(text);
  const readings = fences.map(readFence);
  const held = holdsWorkstream(text, readings);
  const lines = text.split(/\r\n?|\n/);
  const guardedAt = [];
  /** The calls a command reader read, each `{ by, line, last, name, second }`. */
  const read = [];
  const found = readings.flatMap((reading, fenceAt) => {
    const fence = readTop(fences[fenceAt]);
    // `read` and `unset` take a value away; a guard after `unset` can still stop the block.
    const removed = reading.calls.filter((c) => c.name === 'read' || c.name === 'unset')
      .flatMap((c) => c.args.map((name) => ({ name, value: '', pos: c.pos, line: c.line, unset: c.name === 'unset' })));
    const written = [...reading.assignments, ...removed].sort((a, b) => a.pos - b.pos);
    // A value counts where it always reaches the block's own shell; nothing, wherever it stands.
    const reaching = written.filter((a) => (a.value === undefined ? a.name !== 'GSD_WS'
      : EMPTY_RE.test(a.value) || fence.top.has(a.at) || (a.name === 'GSD_WS' && SELF_RE.test(a.value))));
    const sets = reaching.filter((a) => a.name === 'GSD_WS');
    // A variable the fence itself sets to nothing is set, so no guard stops the block.
    const guards = fence.guards.filter(({ pos }) => {
      const prior = sets.findLast((a) => a.pos < pos);
      return !prior || prior.unset || !(EMPTY_RE.test(prior.value) || SELF_RE.test(prior.value));
    });
    guardedAt.push(...guards.map((guard) => guard.line));
    // The last value the fence gives the variable decides; without one, a guard does.
    const setAt = (pos) => {
      const last = sets.findLast((a) => a.pos < pos && !SELF_RE.test(a.value));
      if (last && !last.unset) return !EMPTY_RE.test(last.value);
      return guards.some((guard) => guard.pos < pos && (!last || guard.pos > last.pos));
    };
    const filled = sets.filter((a) => FILLED_RE.test(a.value)).map((a) => ({ rule: 'R3b', reason: 'placeholder_in_call',
      detail: `${PLACEHOLDER} fills a prompt, not a shell line: set GSD_WS as the sentence of CONTRIBUTING.md says`,
      line: a.line, last: lastLine(lines, a.line) }));
    return filled.concat(reading.calls.flatMap((call) => {
      const args = launcherArgs(call);
      if (!args) return [];
      const ws = workstreamOf({ args, pos: call.pos }, reaching, written);
      const { found, entry, name, second } = judgeCall(args, (i) => ws.words.has(i), rawsOf(call, args), assignedIn(readings), false, launcherOf(call));
      read.push({ by: 'fence', line: call.line, last: lastLine(lines, call.line), name, second });
      // A variable of another name is set when the fence takes it from a `GSD_WS` that is set.
      const taken = ws.conditions.map((name) => [name, derivation(reaching, name, call.pos)]);
      const untaken = taken.find(([, from]) => !from)?.[0];
      const reads = [...ws.reads, ...taken.flatMap(([, from]) => (from ? [from.pos] : []))];
      const r3b = (reason, detail) => found.push({ rule: 'R3b', reason, detail });
      if (ws.unsplit) {
        r3b('unsplit_workstream_forward', UNSPLIT);
      } else if (ws.unstripped) {
        r3b('unstripped_workstream_forward', UNSTRIPPED);
      } else if (entry && held && entry.workstreamScoped && !ws.forwards && !choosesWorkstream(call)) {
        r3b('missing_workstream_forward', `${entry.verb} depends on the workstream: forward \${GSD_WS:+--ws=\${GSD_WS##* }}`);
      }
      if (reads.some((pos) => !setAt(pos))) {
        r3b('unbound_workstream_forward', 'GSD_WS is neither set from a value nor guarded before it is read here: '
          + 'add : "${GSD_WS?}" before the first use, or set it at the top level of this block '
          + '(for a condition: GSD_WS="${N:+--ws $N}")');
      } else if (untaken) {
        r3b('unbound_workstream_forward', `${untaken} is not taken from GSD_WS in this block: assign it from GSD_WS after `
          + `: "\${GSD_WS?}", or pass --ws "$${untaken}"`);
      }
      if (args.some((token) => PLACEHOLDER_ARG_RE.test(token))) {
        r3b('placeholder_in_call', `${PLACEHOLDER} fills a prompt, not a shell line: forward \${GSD_WS:+--ws=\${GSD_WS##* }}`);
      }
      return found.map((finding) => ({ ...finding, line: call.line, last: lastLine(lines, call.line) }));
    }));
  });
  for (const { line, command } of launcherSpans(text)) {
    const r3b = (reason, detail) => found.push({ rule: 'R3b', reason, line, last: lastLine(lines, line), detail });
    if (expandsUnguarded(command)) {
      r3b('unbound_workstream_forward', 'a command in prose runs in a shell of its own: start it with '
        + ': "${GSD_WS?}"; or assign GSD_WS first');
    }
    for (const { unsplit, unstripped, missing } of spanForwards(command)) {
      if (unsplit) {
        r3b('unsplit_workstream_forward', UNSPLIT);
      } else if (unstripped) {
        r3b('unstripped_workstream_forward', UNSTRIPPED);
      } else if (held && missing) {
        r3b('missing_workstream_forward', `${missing.verb} depends on the workstream: start the command with : "\${GSD_WS?}"; `
          + 'and forward ${GSD_WS:+--ws=${GSD_WS##* }}');
      }
    }
  }
  if (guardedAt.length && !states(proseBlocks(text), WORKSTREAM_SENTENCE)) {
    const line = guardedAt[0];
    found.push({ rule: 'R3b', reason: 'workstream_sentence_missing', line, last: lastLine(lines, line),
      detail: 'the file guards GSD_WS without saying what to put in it: add the sentence of CONTRIBUTING.md' });
  }
  const all = found.concat(judgeSpans(text, lines, readings, read), judgeLoose(text, lines, readings, read));
  return all.concat(judgeWritten(text, read));
}

const judged = new WeakMap();

/** The findings of rule `id` over the corpus of lint-shipped-contract. */
function callFindings(id, corpus) {
  if (!judged.has(corpus)) {
    judged.set(corpus, corpus.files.flatMap(({ file, text }) => judgeText(text).map((finding) => ({ file, ...finding }))));
  }
  return judged.get(corpus).filter((finding) => finding.rule === id);
}

module.exports = { callFindings, statedSpans };

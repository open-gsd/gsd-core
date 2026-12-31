'use strict';

// A failed or missing GSD call stops its shipped block (#7876). In every shipped shell block, a call of gsd_run,
// gsd_exec or gsd-tools keeps its error output visible and its status readable: a failure never reads as a normal
// answer. The rule has no baseline and no allowlist of files. The words come from the tokenizer of
// scripts/lib/shipped-command-scan.cjs; this file only reads the statement structure of those tokens.
// A self-check expects more than MIN_CALLS calls, so a rotted scan root or reader fails instead of passing over nothing.
//
// Limits of the reader: a command name built at run time is not followed; a script in a string (`bash -c '…'`,
// `eval`) or in a quoted heredoc is data; a fence that is not marked as shell is not read. That a handler's value is
// told apart later is proven by the tests of the blocks, not here. Also not decided from the text: whether a helper
// prints the captured error output; whether a command other than `rm` that names a redirect file again reads it;
// a read of a saved status without `$` (arithmetic); which sentence after a block reads a status that `&& RC=0 ||
// RC=$?` saves; the status of a handler that ends in another command, which is a finding; and a call that a wrapper
// outside the lists below runs.

const { tokenize } = require('../../lib/shipped-command-scan.cjs');
const { fencedBlocks } = require('../../lib/shipped-markdown.cjs');

const MARKDOWN_ROOTS = ['gsd-core', 'agents', 'commands', 'skills', 'capabilities', 'pi'];
const SHELL_ROOTS = ['hooks'];
const SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh']);
const MIN_CALLS = 1000;

const ACCEPTED = Object.freeze({
  stderr_dropped: 'keep the error output of the call visible (no 2>/dev/null, &>, 2>&- or unread capture of 2>&1)',
  status_replaced: '`X=$(gsd_run …) || exit`, `|| { echo … >&2; <value that names the failure>; }`, or for a call whose '
    + 'output nobody captures `|| echo … >&2`',
  status_lost_pipe: 'give the call an assignment of its own with `|| exit`, then pipe the value',
  status_lost_declaration: 'declare first, then `X=$(gsd_run …) || exit` without local or export',
  status_lost_word: '`X=$(gsd_run …) || exit` first, then use "$X"',
  unchecked_capture: '`X=$(gsd_run …) || exit`, or a status read (`|| RC=$?` and a use of RC)',
  unchecked_call: '`gsd_run … || exit`, or the call as the last command of the block',
  condition_without_else: '`if gsd_run …; then … else … fi` with an else branch for the failure',
  loop_condition: 'call before the loop with `|| exit`, then loop on the value',
  unreadable_block: 'write the block so that it parses as shell',
});

// ---------- structure ----------

const bare = (token) => !(token.qmask || '').includes('1');
const isWord = (token, value) => Boolean(token) && !token.op && !token.redir && bare(token) && token.value === value;
const isOp = (token, value) => Boolean(token) && token.op === true && token.value === value;
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
const CASE_BREAK_RE = /^(;;&?|;&)$/;

/** The statement tree of one token list. `loose` collects the substitutions of unquoted heredoc bodies. */
function parse(tokens) {
  let at = 0;
  const loose = [];
  const skipLines = () => {
    while (isOp(tokens[at], '\n') || isOp(tokens[at], ';')) at += 1;
  };
  const until = (...words) => (token) => words.some((word) => isWord(token, word));

  function list(stop) {
    const items = [];
    for (;;) {
      const token = tokens[at];
      if (!token) break;
      if (token.redir && token.value === '' && token.subs) {
        loose.push(token);
        at += 1;
        continue;
      }
      if (isOp(token, '\n') || isOp(token, ';') || isOp(token, '&')) {
        at += 1;
        continue;
      }
      if (stop && stop(token)) break;
      const before = at;
      const item = andOr(stop);
      if (at === before) at += 1;
      else {
        item.background = isOp(tokens[at], '&');
        items.push(item);
      }
    }
    return items;
  }

  function andOr(stop) {
    const parts = [{ op: null, pipeline: pipeline(stop) }];
    while (isOp(tokens[at], '&&') || isOp(tokens[at], '||')) {
      const op = tokens[at].value;
      at += 1;
      while (isOp(tokens[at], '\n')) at += 1;
      parts.push({ op, pipeline: pipeline(stop) });
    }
    const first = parts[0].pipeline.cmds[0];
    const lastPipeline = parts[parts.length - 1].pipeline;
    return { parts, start: first.start, end: lastPipeline.cmds[lastPipeline.cmds.length - 1].end };
  }

  function pipeline(stop) {
    let negated = false;
    while (isWord(tokens[at], '!')) {
      negated = !negated;
      at += 1;
    }
    const cmds = [command(stop)];
    while (isOp(tokens[at], '|')) {
      at += 1;
      while (isOp(tokens[at], '\n') || isOp(tokens[at], '&')) at += 1;
      cmds.push(command(stop));
    }
    return { negated, cmds };
  }

  function command(stop) {
    const start = tokens[at]?.start ?? 0;
    const node = compound(stop);
    while (tokens[at]?.redir && !(tokens[at].value === '' && tokens[at].subs)) {
      node.redirs.push(tokens[at]);
      at += 1;
    }
    node.start = start;
    node.end = tokens[at - 1]?.end ?? start;
    return node;
  }

  function compound(stop) {
    const token = tokens[at];
    const redirs = [];
    if (!token) return { type: 'simple', words: [], redirs };
    if (isWord(token, 'if')) {
      at += 1;
      const clauses = [];
      let otherwise = null;
      for (;;) {
        const condition = list(until('then'));
        at += 1;
        clauses.push({ condition, body: list(until('elif', 'else', 'fi')) });
        if (isWord(tokens[at], 'elif')) {
          at += 1;
          continue;
        }
        if (isWord(tokens[at], 'else')) {
          at += 1;
          otherwise = list(until('fi'));
        }
        if (isWord(tokens[at], 'fi')) at += 1;
        break;
      }
      return { type: 'if', clauses, otherwise, redirs };
    }
    if (isWord(token, 'while') || isWord(token, 'until')) {
      at += 1;
      const condition = list(until('do'));
      at += 1;
      const body = list(until('done'));
      at += 1;
      return { type: 'loop', condition, body, redirs };
    }
    if (isWord(token, 'for') || isWord(token, 'select')) {
      at += 1;
      const head = [];
      while (tokens[at] && !isWord(tokens[at], 'do')) {
        if (!tokens[at].op) head.push(tokens[at]);
        at += 1;
      }
      at += 1;
      const body = list(until('done'));
      at += 1;
      return { type: 'loop', head, body, redirs };
    }
    if (isWord(token, 'case')) {
      at += 1;
      const head = [];
      while (tokens[at] && !isWord(tokens[at], 'in')) {
        head.push(tokens[at]);
        at += 1;
      }
      at += 1;
      const arms = [];
      for (;;) {
        skipLines();
        if (!tokens[at] || isWord(tokens[at], 'esac')) break;
        while (tokens[at] && !isOp(tokens[at], ')')) at += 1;
        at += 1;
        arms.push(list((t) => isWord(t, 'esac') || (t.op === true && CASE_BREAK_RE.test(t.value))));
        if (tokens[at]?.op) at += 1;
      }
      at += 1;
      return { type: 'case', head, arms, redirs };
    }
    if (isWord(token, '{')) {
      at += 1;
      const body = list(until('}'));
      at += 1;
      return { type: 'group', body, redirs };
    }
    if (isOp(token, '(')) {
      at += 1;
      const body = list((t) => isOp(t, ')'));
      at += 1;
      return { type: 'subshell', body, redirs };
    }
    const words = [];
    if (isWord(token, '[[')) {
      while (tokens[at] && !isWord(tokens[at], ']]')) {
        if (!tokens[at].op) words.push(tokens[at]);
        at += 1;
      }
    }
    while (tokens[at] && !tokens[at].op) {
      (tokens[at].redir ? redirs : words).push(tokens[at]);
      at += 1;
    }
    const named = words.length === 2 && words[0].value === 'function' ? words.slice(1) : words;
    if (named.length === 1 && isOp(tokens[at], '(') && isOp(tokens[at + 1], ')')) {
      at += 2;
      while (isOp(tokens[at], '\n')) at += 1;
      return { type: 'function', name: named[0].value, body: command(stop), redirs };
    }
    return { type: 'simple', words, redirs };
  }

  return { items: list(null), loose };
}

// ---------- commands ----------

const LAUNCHER_RE = /(^|\/)(gsd_run|gsd_exec|gsd-tools)$/;
const WRAPPERS = new Set(['command', 'env', 'exec', 'nohup', 'time']);
const DECLARERS = new Set(['declare', 'export', 'local', 'readonly', 'typeset']);
// These take values of their own before the command, so the launcher is found further along the words.
const RUNNERS = new Set(['gtimeout', 'nice', 'stdbuf', 'timeout', 'xargs']);

/** Index of the word that names the command of a simple command, or -1. */
function headAt(words) {
  let at = words.findIndex((word) => !ASSIGNMENT_RE.test(word.value));
  while (at !== -1 && WRAPPERS.has(words[at]?.value)) {
    if (words[at].value === 'command' && /^-[a-zA-Z]*[vV]/.test(words[at + 1]?.value ?? '')) return -1;
    at += 1;
    while (words[at] && (words[at].value.startsWith('-') || ASSIGNMENT_RE.test(words[at].value))) at += 1;
  }
  if (RUNNERS.has(words[at]?.value)) {
    const run = words.findIndex((word, i) => i > at && (LAUNCHER_RE.test(word.value) || word.value === 'node'));
    if (run !== -1) return run;
  }
  return words[at] ? at : -1;
}

function launcherOf(words) {
  const at = headAt(words);
  if (at === -1) return null;
  const { value } = words[at];
  if (LAUNCHER_RE.test(value)) return words[at];
  if (value === 'node' && /(^|\/)gsd-tools\.cjs$/.test(words[at + 1]?.value ?? '')) return words[at + 1];
  return null;
}

const simpleName = (cmd) => (cmd.type === 'simple' ? cmd.words[headAt(cmd.words)]?.value : undefined);
const onlyAssignments = (cmd) => cmd.type === 'simple' && cmd.words.length > 0
  && cmd.words.every((word) => ASSIGNMENT_RE.test(word.value));
const assignedName = (word) => word.value.slice(0, word.value.search(/[[+=]/));

/** Every command of a list, the bodies of its compounds included, substitutions not. */
function* commandsOf(items) {
  for (const item of items) {
    for (const { pipeline } of item.parts) {
      for (const cmd of pipeline.cmds) yield* inside(cmd);
    }
  }
}
function* inside(cmd) {
  yield cmd;
  if (cmd.type === 'if') {
    for (const clause of cmd.clauses) {
      yield* commandsOf(clause.condition);
      yield* commandsOf(clause.body);
    }
    yield* commandsOf(cmd.otherwise ?? []);
  } else if (cmd.type === 'loop') yield* commandsOf([...(cmd.condition ?? []), ...cmd.body]);
  else if (cmd.type === 'case') for (const arm of cmd.arms) yield* commandsOf(arm);
  else if (cmd.type === 'group' || cmd.type === 'subshell') yield* commandsOf(cmd.body);
}

/** The only command of a statement that has one command and no `&&` or `||`. */
const soleCommand = (item) => (item && item.parts.length === 1 && item.parts[0].pipeline.cmds.length === 1
  ? item.parts[0].pipeline.cmds[0] : undefined);
/** The statement that holds `cmd` alone. */
const statement = (cmd) => ({ parts: [{ op: null, pipeline: { negated: false, cmds: [cmd] } }] });
const printsToError = (cmd) => ['echo', 'printf'].includes(simpleName(cmd))
  && redirected({ out: 'stdout', err: 'inherit' }, cmd.redirs).out === 'inherit';
/** A status that leaves a handler and keeps the failure. */
const keeps = (status) => status === 'kept' || status === 'failure';

/**
 * The status that `cmd` leaves with, or null when it is no way out here: `kept`, `failure` (a constant that is not
 * 0), `zero`, `left turn` or `unknown`. `last` says what `$?` holds; `saved` is the name that holds the status of
 * the failed call. `return` outside a function, and `break` outside a loop, are errors that the shell goes past.
 */
function exitOf(cmd, scope, saved, last) {
  const name = simpleName(cmd);
  if ((name === 'break' || name === 'continue') && scope.inLoop) return 'left turn';
  if (name !== 'exit' && !(name === 'return' && scope.inFunction)) return null;
  const status = cmd.words[headAt(cmd.words) + 1]?.value;
  if (status === undefined || status === '$?') return last === 'call' ? 'kept' : last;
  if (/^0+$/.test(status)) return 'zero';
  if (/^[1-9][0-9]*$/.test(status)) return 'failure';
  return saved && (status === `$${saved}` || status === `\${${saved}}`) ? 'kept' : 'unknown';
}

/** A statement that is a way out which keeps the failure, so no status before it is read. */
const failsAnyway = (item, scope) => {
  const cmd = soleCommand(item);
  return Boolean(cmd) && keeps(exitOf(cmd, scope, scope.saved, 'unknown'));
};

/** The name of the first command `rc=$?` of a handler, or null when there is none or rc is set again. */
function savedName(items) {
  const [first, ...rest] = items;
  const save = soleCommand(first);
  if (!save || !onlyAssignments(save) || save.words.length !== 1) return null;
  const name = /^([A-Za-z_]\w*)=\$\?$/.exec(save.words[0].value)?.[1];
  if (!name) return null;
  const setsAgain = (cmd) => {
    if (cmd.type === 'loop') return (cmd.head ?? [])[0]?.value === name;
    if (cmd.type !== 'simple') return false;
    if (cmd.words.some((word) => ASSIGNMENT_RE.test(word.value) && assignedName(word) === name)) return true;
    return ['read', 'unset', 'printf', ...DECLARERS].includes(simpleName(cmd))
      && cmd.words.some((word) => word.value === name);
  };
  return [...commandsOf(rest)].some(setsAgain) ? null : name;
}

/**
 * Which status leaves a handler: its commands in order, the last one deciding. `leaves` says that a command ends the
 * handler by `exit`, `return`, `break` or `continue`; without it, `status` is what the handler ends with. A way out
 * that is conditional or nested has to keep the failure too, or the status is `unknown`. `printed` says that the
 * handler wrote to stderr before it left.
 */
function leaving(items, scope) {
  const saved = savedName(items);
  let last = 'call';
  let printed = false;
  let unsure = false;
  for (const [at, item] of items.entries()) {
    const cmd = soleCommand(item);
    if (!cmd || cmd.type !== 'simple') {
      const nested = [...commandsOf([item])].map((inner) => exitOf(inner, scope, saved, 'unknown'));
      if (nested.some((status) => status !== null && !keeps(status))) unsure = true;
      printed ||= [...commandsOf([item])].some(printsToError);
      last = 'unknown';
      continue;
    }
    const status = exitOf(cmd, scope, saved, last);
    if (status !== null) return { leaves: true, status: unsure ? 'unknown' : status, printed };
    const name = simpleName(cmd);
    if (at === 0 && saved) last = 'zero';
    else if (name === 'echo' || name === 'printf' || onlyAssignments(cmd)) {
      printed ||= printsToError(cmd);
      last = 'zero';
    } else last = name === 'false' ? 'failure' : 'unknown';
  }
  return { leaves: false, status: unsure || last === 'call' ? 'unknown' : last, printed };
}

// ---------- redirections ----------

/** Where stdout and stderr go after `redirs`, from `fds`. */
function redirected(fds, redirs) {
  let { out, err } = fds;
  for (const token of redirs) {
    const { redirect, value } = token;
    if (!redirect || !redirect.op.startsWith('>')) continue;
    const { fd, op } = redirect;
    if (op === '>&' && (fd === '' || fd === '1' || fd === '2') && /^([0-9]|-)$/.test(value)) {
      const source = value === '1' ? out : value === '2' ? err : value === '-' ? 'closed' : 'other';
      if (fd === '2') err = source;
      else out = source;
    } else if (fd === '&' || (op === '>&' && fd === '')) {
      out = value;
      err = value;
    } else if (fd === '2') err = value;
    else if (fd === '' || fd === '1') out = value;
  }
  return { out, err };
}

// ---------- the rule ----------

// A variable or a value with such a word names the failure; any other literal reads as a normal answer.
// The word stands alone or between `_`, a digit or punctuation: `deferred` and `override` name nothing.
const NAMES_FAILURE_RE = /(?<![a-z])(err|errors?|errored|fail|failed|failure|unknown|unavailable|unresolved|unresolvable|missing|broken|could not|cannot)(?![a-z])/i;
// With such a value a name like ERRORS says that there was no failure.
const NO_FAILURE_VALUE_RE = /^(|0|false|no|off|none|null)$/i;

/** `{ calls, findings }` of one shell script, `after` its following text; a finding is `{ offset, kind }`. */
function checkShell(source, after = '') {
  const findings = [];
  const seen = new Set();
  let calls = 0;
  const report = (offset, kind) => {
    const key = `${offset}:${kind}`;
    if (!seen.has(key)) findings.push({ offset, kind });
    seen.add(key);
  };

  const tokens = tokenize(source, { shell: true });
  if (tokens.errors.length && /gsd_(run|exec)|gsd-tools/.test(source)) report(tokens.errors[0].at, 'unreadable_block');
  const tree = parse(tokens);

  // Functions of the block that call a launcher: a call of one is a call of the launcher.
  const functions = new Map();
  for (const cmd of commandsOf(tree.items)) {
    if (cmd.type !== 'function' || /^gsd_(run|exec)$/.test(cmd.name)) continue;
    const body = source.slice(cmd.body.start, cmd.body.end);
    if (!/(?<![\w-])(gsd_run|gsd_exec|gsd-tools)(?![\w-])/.test(body)) continue;
    // Its status is not a call's when each failure exits and the last statement is no unhandled call.
    const exitsOnFailure = /\|\|\s*(\{[^}]*)?exit\b/;
    const items = cmd.body.body ?? [];
    const last = items.length ? source.slice(items[items.length - 1].start, items[items.length - 1].end) : '';
    functions.set(cmd.name, { exits: exitsOnFailure.test(body)
      && (exitsOnFailure.test(last) || !/(?<![\w-])(gsd_run|gsd_exec|gsd-tools)(?![\w-])/.test(last)) });
  }

  /** Whether the assignment `word` gives a value that reads as a failure and not as a normal answer. */
  const namesFailure = (word) => {
    const value = word.value.slice(word.value.indexOf('=') + 1);
    return NAMES_FAILURE_RE.test(value) || (NAMES_FAILURE_RE.test(assignedName(word)) && !NO_FAILURE_VALUE_RE.test(value));
  };

  const readsVariable = (name, from) => new RegExp(`\\$\\{?[#!]?${name}(?![A-Za-z0-9_])`).test(source.slice(from));

  /** Whether the error output of a call at `offset` reaches somebody. */
  function hidden(fds, scope, offset) {
    if (fds.err === '/dev/null' || fds.err === 'closed') return true;
    if (fds.err === 'inherit' || fds.err === 'stdout') return false;
    if (fds.err === 'capture') {
      // The message is in the captured value: it must be printed again, where a failed call still arrives.
      const name = scope.captured;
      if (!name) return true;
      const prints = new RegExp(`(echo|printf)[^\\n]*\\$\\{?${name}(?![A-Za-z0-9_])`);
      const handler = scope.handler?.pipeline?.cmds[0];
      if (handler && leaving(handler.type === 'group' ? handler.body : [statement(handler)], scope.handler.scope).leaves) {
        return !prints.test(source.slice(handler.start, handler.end));
      }
      if (!handler && scope.errexit && scope.status === 'next') return true;
      return !prints.test(source.slice(offset));
    }
    // A file of its own: the block must name it again, and a removal does not read it.
    const after = source.slice(source.indexOf(fds.err, offset) + fds.err.length)
      .replace(/(^|[\n;&|({][ \t]*)rm[ \t][^\n;&|)}]*/g, '$1');
    return !after.includes(fds.err);
  }

  /**
   * `scope` states what happens to a status that is not 0:
   *   status   'last'      it is the status of the block
   *            'next'      a later command replaces it (`next` is that statement)
   *            'condition' it selects a branch of `node`
   *            'loop'      it ends a loop
   *            'lost'      the shell drops it (`kind` says how)
   *   captured the variable that takes the output; subshell: exit ends a child shell only
   */
  function judge(cmd, offset, scope) {
    const { status } = scope;
    if (status === 'lost') return report(offset, scope.kind);
    if (status === 'loop') return report(offset, 'loop_condition');
    const uncheckedKind = scope.captured ? 'unchecked_capture' : 'unchecked_call';
    if (status === 'condition') return judgeCondition(offset, scope);
    if (status === 'next') {
      if (failsAnyway(scope.next, scope)) return undefined;
      if (scope.errexit) return undefined;
      // A `$?` in a single-quoted word is text.
      const text = scope.next ? source.slice(scope.next.start, scope.next.end).replace(/(^|[ \t=])'[^']*'/g, '$1') : '';
      if (text.includes('$?')) {
        const saved = /^\s*([A-Za-z_]\w*)=\$\?/.exec(text);
        if (!saved || readsVariable(saved[1], scope.next.end)) return undefined;
      }
      return report(offset, uncheckedKind);
    }
    // The last command of the block: the status is the answer, a capture is not.
    return scope.captured && !scope.errexit ? report(offset, 'unchecked_capture') : undefined;
  }

  function branchSpeaks(body, scope) {
    for (const cmd of commandsOf(body)) {
      const name = simpleName(cmd);
      if (name === 'echo' || name === 'printf') return true;
      const status = exitOf(cmd, scope, null, 'unknown');
      if (status !== null && status !== 'zero') return true;
    }
    return false;
  }

  /**
   * A branch that does nothing, ends with status 0, or only gives variables ordinary values reads a failure
   * as an answer.
   */
  function readsAsAnswer(body, scope) {
    const cmds = [...commandsOf(body)];
    // A way out of the branch keeps the failure, by the same rule as in a handler.
    const left = leaving(body, scope);
    if (left.leaves && left.status !== 'left turn' && !keeps(left.status)) return true;
    if (cmds.every((cmd) => simpleName(cmd) === ':' || simpleName(cmd) === 'true')) return true;
    return cmds.every((cmd) => onlyAssignments(cmd)
      && cmd.words.every((word) => !namesFailure(word) && !word.value.endsWith('=$?')));
  }

  function judgeCondition(offset, scope) {
    const { node, clause, negated } = scope;
    const failure = negated ? node.clauses[clause].body : node.otherwise;
    if (!failure || failure.length === 0) return report(offset, 'condition_without_else');
    if (readsAsAnswer(failure, scope)) return report(offset, 'status_replaced');
    if (negated && !branchSpeaks(failure, scope)&& ![...commandsOf(failure)].some(onlyAssignments)) {
      return report(offset, 'condition_without_else');
    }
    return undefined;
  }

  /**
   * Judges a call whose failure goes to `handler`, the pipeline after `||`. Accepted: a way out that keeps the
   * status or fails, a printed `break` or `continue`, a failing status, a status that is read, and values that name
   * the failure. Everything else, a status that the reader cannot tell included, is a finding.
   */
  function judgeHandler(handler, offset, scope) {
    const [cmd] = handler.cmds;
    if (handler.cmds.length > 1) return report(offset, 'status_replaced');
    const left = leaving(cmd.type === 'group' ? cmd.body : [statement(cmd)], scope);
    if (left.leaves) {
      if (left.status === 'left turn') return left.printed ? undefined : report(offset, 'status_replaced');
      if (!keeps(left.status)) return report(offset, 'status_replaced');
      // In a child shell the status still has to be read outside.
      return scope.subshell ? settle(cmd, offset, scope) : undefined;
    }
    // `false`: the statement fails, and what follows it is judged as for the call itself.
    if (left.status === 'failure') return settle(cmd, offset, scope);
    // Advisory: a call whose output nobody captures, with a handler that only prints, to stderr at least once.
    const printers = (cmd.type === 'group' ? cmd.body : [statement(cmd)]).map(soleCommand);
    if (!scope.captured && scope.status !== 'condition' && printers.length
      && printers.every((c) => c && ['echo', 'printf'].includes(simpleName(c))) && printers.some(printsToError)) {
      return undefined;
    }
    // `RC=$?` is a status read when the block uses RC. With `&& RC=0` before it, the block, or the text after it up to
    // the next heading, may be the reader: it names RC, or `*_SUFFIX` of RC, outside an assignment, or speaks of the
    // exit status or of an exit number. In the block an exit number counts in a comment only: `exit 1` is a command.
    const savedBy = (word) => {
      if (!word.value.endsWith('=$?')) return false;
      const variable = assignedName(word);
      if (readsVariable(variable, cmd.end)) return true;
      if (!new RegExp(`&&\\s*${variable}=0\\s*\\|\\|\\s*$`).test(source.slice(0, cmd.start))) return false;
      const suffix = variable.includes('_') ? `|\\*${variable.slice(variable.lastIndexOf('_'))}(?![A-Za-z0-9_])` : '';
      const comments = (source.match(/(?<=^|[ \t;])#.*$/gm) ?? []).join('\n');
      return new RegExp(`(?<![A-Za-z0-9_])${variable}(?![A-Za-z0-9_=])${suffix}`).test(`${source}\n${after}`)
        || /exit status/i.test(`${source}\n${after}`)
        || /\bexit\s+`?[0-9]/i.test(`${comments}\n${after}`);
    };
    if (!onlyAssignments(cmd) && cmd.type !== 'group') return report(offset, 'status_replaced');
    const all = cmd.type === 'group' ? [...commandsOf(cmd.body)] : [cmd];
    const assignments = all.filter(onlyAssignments).flatMap((c) => c.words);
    if (assignments.some(savedBy)) return undefined;
    // The value form: the handler ends well and each value that it gives names the failure.
    if (left.status !== 'zero' || !assignments.length || !assignments.every(namesFailure)) {
      return report(offset, 'status_replaced');
    }
    // An assignment in a child shell reaches nobody. A group of assignments alone needs no line: the error output of
    // the call itself says what failed.
    const alone = !scope.subshell && all.every(onlyAssignments);
    const prints = cmd.type === 'group' && all.some((c) => simpleName(c) === 'echo' || simpleName(c) === 'printf');
    return alone || prints ? undefined : report(offset, 'status_replaced');
  }

  function walkList(items, scope) {
    let { errexit, fds } = scope;
    items.forEach((item, index) => {
      const next = items[index + 1];
      let here = { ...scope, errexit, fds };
      if (item.background) here = { ...here, status: 'next', next: undefined, errexit: false, handler: null };
      else if (next) {
        // A later statement follows: only it can read this status.
        here = { ...here, status: 'next', next, handler: null, tailErrexit: undefined };
      } else if (scope.tailErrexit !== undefined) here.errexit = scope.tailErrexit;
      walkAndOr(item, here, next);
      const [first] = item.parts[0].pipeline.cmds;
      if (simpleName(first) === 'set') {
        const args = first.words.slice(headAt(first.words) + 1).map((word) => word.value);
        args.forEach((arg, at) => {
          if (/^[-+][a-z]*e/.test(arg)) errexit = arg.startsWith('-');
          else if (arg === 'errexit') errexit = Boolean(args[at - 1]?.startsWith('-'));
        });
      }
      // `exec` with redirections alone moves the output of each later statement.
      if (first.type === 'simple' && first.words.length === 1 && first.words[0].value === 'exec') {
        fds = redirected(fds, first.redirs);
      }
    });
  }

  function walkAndOr(item, scope, next) {
    item.parts.forEach((part, index) => {
      const orAt = item.parts.findIndex((p, i) => i > index && p.op === '||');
      let here = scope;
      // The `||` after an enclosing compound or assignment takes the status of its last command.
      let { handler } = scope;
      // Errexit does not stop a command that stands before `||` or `&&`.
      if (index < item.parts.length - 1) here = { ...scope, errexit: false };
      // A path that ends in `exit N` reads no status.
      if (orAt !== -1) handler = failsAnyway(next, scope) ? { pipeline: null, scope } : { pipeline: item.parts[orAt].pipeline, scope };
      // The commands of a `||` handler may save the status of the failed call and end with it.
      const [only] = part.pipeline.cmds;
      if (part.op === '||' && only.type === 'group') here = { ...here, saved: savedName(only.body) };
      walkPipeline(part.pipeline, here, handler);
    });
  }

  function walkPipeline(pipeline, scope, handler) {
    const pipefail = /(^|\n|\(|;)[ \t]*set[ \t]+([^\n;]*[ \t])?-[a-z]*o[ \t]+pipefail/.test(source);
    pipeline.cmds.forEach((cmd, index) => {
      let here = { ...scope, handler, negated: Boolean(scope.negated) !== pipeline.negated };
      // `!` turns a failure into status 0. In a condition it swaps the branches instead.
      if (pipeline.negated && scope.status !== 'condition') here = { ...here, status: 'lost', kind: 'status_replaced', handler: null };
      if (pipeline.cmds.length > 1) {
        const lost = index < pipeline.cmds.length - 1 && !pipefail;
        here = childScope(lost ? { ...here, status: 'lost', kind: 'status_lost_pipe', handler: null } : here,
          { fds: here.fds, errexit: here.errexit });
      }
      walkCommand(cmd, here);
    });
  }

  const settle = (cmd, offset, scope) => {
    if (scope.status === 'lost') return report(offset, scope.kind);
    const { handler } = scope;
    if (handler) return handler.pipeline ? judgeHandler(handler.pipeline, offset, { ...handler.scope, captured: scope.captured }) : undefined;
    return judge(cmd, offset, scope);
  };

  function walkSubstitutions(word, scope) {
    for (const sub of word.subs ?? []) {
      const inner = parse(sub);
      walkList(inner.items, scope);
      for (const loose of inner.loose) walkSubstitutions(loose, scope);
    }
  }

  /**
   * The scope of a child shell: `$( )`, a subshell or a part of a pipe. It inherits what is listed here and nothing
   * else. A loop of the parent is not one of these: `break` and `continue` do not leave the child's parent.
   */
  const childScope = (parent, { fds, errexit, captured = parent.captured, tailErrexit }) => ({
    // The shell state that a child has.
    fds, errexit, tailErrexit, inFunction: parent.inFunction, inLoop: false, subshell: true, captured,
    // What reads the status that the child ends with.
    status: parent.status, kind: parent.kind, next: parent.next, node: parent.node, clause: parent.clause,
    negated: parent.negated, handler: parent.handler,
  });

  // A substitution whose status the outer command does not take.
  const dropped = (scope, fds, kind) => childScope(
    { inFunction: scope.inFunction, status: 'lost', kind, handler: null },
    { fds: { out: 'capture', err: fds.err }, errexit: false, captured: null },
  );

  function walkSimple(cmd, scope) {
    const fds = redirected(scope.fds, cmd.redirs);
    const head = cmd.words[headAt(cmd.words)];
    const launcher = launcherOf(cmd.words);
    const invoked = head && functions.get(head.value);
    if (launcher || invoked) {
      const offset = (launcher ?? head).start;
      if (launcher) calls += 1;
      if (hidden(fds, scope, offset)) report(offset, 'stderr_dropped');
      // A function that exits on failure ends the script, unless it runs in a child shell.
      if (launcher || !invoked.exits || scope.subshell || scope.status === 'lost') settle(cmd, offset, scope);
    }
    const assignmentsOnly = onlyAssignments(cmd);
    const declaration = head && DECLARERS.has(head.value);
    const lastSubstitution = cmd.words.findLastIndex((word) => word.subs);
    cmd.words.forEach((word, index) => {
      if (assignmentsOnly && index === lastSubstitution) {
        // The status of the substitution is the status of the assignment.
        const captured = assignedName(word);
        // Only the status of the last substitution of the word is the status of the assignment.
        // `set -e` outside stops the block on the assignment, not on a statement before the last one inside.
        word.subs.forEach((sub, at) => walkSubstitutions({ subs: [sub] }, at === word.subs.length - 1
          ? childScope(scope, { fds: { out: 'capture', err: fds.err }, errexit: false, tailErrexit: scope.errexit, captured })
          : dropped(scope, fds, 'status_lost_word')));
      } else {
        const kind = declaration && ASSIGNMENT_RE.test(word.value) ? 'status_lost_declaration' : 'status_lost_word';
        walkSubstitutions(word, dropped(scope, fds, kind));
      }
    });
    for (const redir of cmd.redirs) walkSubstitutions(redir, dropped(scope, fds, 'status_lost_word'));
  }

  function walkCommand(cmd, scope) {
    if (cmd.type === 'simple') return walkSimple(cmd, scope);
    const fds = redirected(scope.fds, cmd.redirs);
    // The handler and the branches of the enclosing statement judge the status of the whole compound.
    const body = { ...scope, fds };
    if (cmd.type === 'function') {
      walkCommand(cmd.body, {
        fds, status: 'last', handler: null, captured: null, subshell: false, errexit: false, inFunction: true, inLoop: false,
      });
    } else if (cmd.type === 'group') {
      walkList(cmd.body, body);
    } else if (cmd.type === 'subshell') {
      walkList(cmd.body, childScope(scope, { fds, errexit: scope.errexit }));
    } else if (cmd.type === 'if') {
      cmd.clauses.forEach((clause, at) => {
        walkList(clause.condition, { ...body, status: 'condition', node: cmd, clause: at, negated: false, handler: null, errexit: false });
        walkList(clause.body, body);
      });
      walkList(cmd.otherwise ?? [], body);
    } else if (cmd.type === 'loop') {
      for (const word of cmd.head ?? []) walkSubstitutions(word, dropped(body, fds, 'status_lost_word'));
      walkList(cmd.condition ?? [], { ...body, status: 'loop', handler: null, errexit: false });
      // The status of one turn is replaced by the next turn.
      walkList(cmd.body, { ...body, status: 'next', next: undefined, inLoop: true });
    } else if (cmd.type === 'case') {
      for (const word of cmd.head) walkSubstitutions(word, dropped(body, fds, 'status_lost_word'));
      for (const arm of cmd.arms) walkList(arm, body);
    }
    for (const redir of cmd.redirs) walkSubstitutions(redir, dropped(body, fds, 'status_lost_word'));
    return undefined;
  }

  const top = {
    fds: { out: 'stdout', err: 'inherit' }, status: 'last', captured: null, subshell: false, errexit: false, handler: null,
    inFunction: false, inLoop: false,
  };
  walkList(tree.items, top);
  for (const word of tree.loose) walkSubstitutions(word, dropped(top, top.fds, 'status_lost_word'));
  return { calls, findings };
}

/** Shell blocks of markdown `text`, those inside another fence included, as `{ startLine, body }`. */
function shellBlocks(text, above = 0) {
  return fencedBlocks(text).flatMap((block) => {
    const startLine = above + block.startLine;
    return SHELL_LANGUAGES.has(block.language) ? [{ startLine, body: block.body }] : shellBlocks(block.body, startLine);
  });
}

/** The text after the block whose body starts at line index `from`, up to the next heading. */
function sectionAfter(lines, from, body) {
  const fence = /^\s*(```|~~~)/;
  let at = from + body.replace(/\n$/, '').split('\n').length;
  while (at < lines.length && !fence.test(lines[at])) at += 1;
  const section = [];
  let fenced = false;
  for (at += 1; at < lines.length && (fenced || !/^#{1,6}\s/.test(lines[at])); at += 1) {
    if (fence.test(lines[at])) fenced = !fenced;
    section.push(lines[at]);
  }
  return section.join('\n');
}

/** `{ calls, findings }` of the shell blocks of one file; a finding is `{ line, kind }`. */
function checkText(text, { script = false } = {}) {
  let calls = 0;
  const findings = [];
  const blocks = script ? [{ startLine: 0, body: text }] : shellBlocks(text);
  const lines = text.split('\n');
  for (const block of blocks) {
    // A script has no prose: what reads its statuses is in the script.
    const result = checkShell(block.body, script ? '' : sectionAfter(lines, block.startLine, block.body));
    calls += result.calls;
    for (const { offset, kind } of result.findings) {
      findings.push({ line: block.startLine + block.body.slice(0, offset).split('\n').length, kind });
    }
  }
  return { calls, findings: findings.sort((a, b) => a.line - b.line) };
}

module.exports = {
  id: 'gsd-call-failure',
  issue: '#7876',
  ACCEPTED,
  MIN_CALLS,
  checkShell,
  checkText,
  check(ctx) {
    let calls = 0;
    const files = [
      ...MARKDOWN_ROOTS.flatMap((root) => ctx.list(root, '.md', 'the shipped blocks are what the call-form scan covers')
        .map((rel) => ({ rel, script: false }))),
      ...SHELL_ROOTS.flatMap((root) => ctx.list(root, '.sh', 'the shipped scripts are what the call-form scan covers')
        .map((rel) => ({ rel, script: true }))),
    ];
    for (const { rel, script } of files) {
      const doc = ctx.doc(rel);
      const result = checkText(doc.text, { script });
      calls += result.calls;
      for (const { line, kind } of result.findings) ctx.fail(rel, `${kind}. Accepted: ${ACCEPTED[kind]}`, line);
    }
    if (calls <= MIN_CALLS) {
      ctx.fail('(shipped text)', `self-check: expected to read more than ${MIN_CALLS} GSD calls, read ${calls}; the scan roots or the reader rotted`);
    }
  },
};

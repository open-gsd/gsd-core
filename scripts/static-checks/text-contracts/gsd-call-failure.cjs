'use strict';

// A failed or missing GSD call stops its shipped block (#7876). In every shipped shell block, a call of gsd_run,
// gsd_exec or gsd-tools keeps its error output visible and its status readable: a failure never reads as a normal
// answer. No baseline, no allowlist of files. The words come from the tokenizer of scripts/lib/shipped-command-scan.cjs.
// A self-check expects more than MIN_CALLS calls, so a rotted scan root or reader fails instead of passing over nothing.
//
// The accepted forms are a closed list, at handlerForm and acceptedBranch below. Everything else is a finding.
// Also, for shipped blocks: the last command of the block; `RC=$?` as the next statement (the gates read a timeout
// status so); `false` ending a last `if`'s failure branch (the agent's shell stays); and `/dev/null` as the output of
// an advisory call (a record with no reader). `set -e` and `if [ $? …` do not count. The check finds mistakes in
// shipped text; its test runs the accepted forms in bash.
// Limits of the reader: a command name built at run time, or run by a wrapper outside the lists below, is not
// followed; a script in a string or a quoted heredoc is data; a fence that is not marked as shell is not read. Tests
// of the blocks prove how a handler's value is used. Also not decided from the text: whether a helper prints the
// captured error output, whether a command other than `rm` reads a redirect file, a read of a saved status without
// `$`, and which sentence after a block reads the status that `&& RC=0 || RC=$?` saves.

// Known limits too: a function that saves a status or flag and is called in `$( )`, a pipe or a condition;
// `trap … EXIT`; `coproc`; an array assignment `A=($(call))`; `(call; exit 1)` before a next command.

const { tokenize } = require('../../lib/shipped-command-scan.cjs');
const { fencedBlocks } = require('../../lib/shipped-markdown.cjs');

const MARKDOWN_ROOTS = ['gsd-core', 'agents', 'commands', 'skills', 'capabilities', 'pi'];
const SHELL_ROOTS = ['hooks'];
const SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh']);
const MIN_CALLS = 1000;

const ACCEPTED = Object.freeze({
  stderr_dropped: 'keep the error output of the call visible (no 2>/dev/null, &>, 2>&- or unread capture of 2>&1)',
  status_replaced: '`|| exit` or `|| return` (bare, "$?" or 1..255); `|| { rc=$?; …; exit "$rc"; }` or `|| { …; exit 1; }` '
    + 'with only echo, printf, rm and GSD calls between; a value that names the failure; `&& RC=0 || RC=$?` that is read; '
    + '`|| echo … >&2` for an output that nobody takes; or an `if` whose failure branch warns on stderr or exits 1..255',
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

// ---------- the accepted forms ----------

// A variable or a value with such a word names the failure; any other literal reads as a normal answer.
// The word stands alone or between `_`, a digit or punctuation: `deferred` and `override` name nothing.
const NAMES_FAILURE_RE = /(?<![a-z])(err|errors?|errored|fail|failed|failure|unknown|unavailable|unresolved|unresolvable|missing|broken|could not|cannot)(?![a-z])/i;
// With such a value a name like ERRORS says that there was no failure.
const NO_FAILURE_VALUE_RE = /^(|0|false|no|off|none|null)$/i;
const FAILING_STATUS_RE = /^([1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/;
const SAVE_RE = /^([A-Za-z_]\w*)=\$\?$/;

const valueOf = (word) => word.value.slice(word.value.indexOf('=') + 1);
// A value names the failure only as a literal: `$?`, a variable and `$( )` can hold anything, and `no error` none.
const namesFailure = (word) => {
  const value = valueOf(word);
  if (/[$`]/.test(value) || /\b(no|not|without|zero)\s+(err|errors?|fail|failures?|failed)\b/i.test(value)) return false;
  return NAMES_FAILURE_RE.test(value) || (NAMES_FAILURE_RE.test(assignedName(word)) && !NO_FAILURE_VALUE_RE.test(value));
};
// An expansion that can write a variable, so the saved status.
const WRITES_RE = /\$\{\w+:?=|\$\[|\$\(\(/;
/** `echo` or `printf` that writes no variable. */
const isPrint = (cmd) => ['echo', 'printf'].includes(simpleName(cmd)) && cmd.words[1]?.value !== '-v';
const hasText = (cmd) => cmd.words.slice(1).some((word) => word.value !== '');
/** A command that may stand before the way out, without `command`, `env` or an assignment before it. */
const isSupport = (cmd) => headAt(cmd.words) === 0
  && (isPrint(cmd) || simpleName(cmd) === 'rm' || Boolean(launcherOf(cmd.words)));
const bareWord = (cmd, name) => simpleName(cmd) === name && cmd.words.length === 1;
/** The name of the sole assignment `rc=$?`, or null. */
const savedName = (cmd) => (cmd && onlyAssignments(cmd) && cmd.words.length === 1
  ? SAVE_RE.exec(cmd.words[0].value)?.[1] ?? null : null);

/** The commands of a list of simple statements, or null when a statement is anything else. */
function plainList(items) {
  const cmds = items.map((item) => (item.background || item.parts[0].pipeline.negated ? undefined : soleCommand(item)));
  const plain = (cmd) => cmd?.type === 'simple' && ![...cmd.words, ...cmd.redirs].some((word) => WRITES_RE.test(word.value));
  return cmds.length && cmds.every(plain) ? cmds : null;
}

/** `bare`, `literal` or `saved` for an `exit` or a `return` that keeps a failure, else null. */
function wayOut(cmd, inFunction, saved) {
  const name = simpleName(cmd);
  if (name !== 'exit' && !(name === 'return' && inFunction)) return null;
  if (cmd.words[0].value !== name || cmd.words.length > 2 || cmd.redirs.length) return null;
  const status = cmd.words[1]?.value;
  if (status === undefined || status === '$?') return 'bare';
  if (FAILING_STATUS_RE.test(status)) return 'literal';
  return saved && (status === `$${saved}` || status === `\${${saved}}`) ? 'saved' : null;
}

/** The accepted form of the command after `||`: `leave`, `fail`, `advisory`, `value`, `saved` or null. */
function handlerForm(cmd, scope) {
  // A redirect of a whole group can take its print away from everybody.
  if (cmd.type !== 'simple' && (cmd.type !== 'group' || cmd.redirs.length)) return null;
  const cmds = cmd.type === 'group' ? plainList(cmd.body) : [cmd];
  if (!cmds) return null;
  const last = cmds[cmds.length - 1];
  const saved = cmd.type === 'group' ? savedName(cmds[0]) : null;
  const out = wayOut(last, scope.inFunction, saved);
  if (out) {
    if (out === 'bare') return cmds.length === 1 ? 'leave' : null;
    return cmds.slice(saved ? 1 : 0, -1).every(isSupport) ? 'leave' : null;
  }
  if (cmd.type === 'group' && bareWord(last, 'false') && cmds.slice(0, -1).every(isSupport)) return 'fail';
  const toError = (c) => hasText(c) && redirected(scope.fds, c.redirs).out === 'inherit';
  if (cmds.every(isPrint)) return cmds.some(toError) ? 'advisory' : null;
  if (cmd.type === 'simple' && savedName(cmd)) return 'saved';
  const values = cmds.filter(onlyAssignments).flatMap((c) => c.words);
  return cmds.every((c) => isPrint(c) || onlyAssignments(c)) && values.length && values.every(namesFailure) ? 'value' : null;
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
  // `$((` with a call is read as arithmetic, but bash can run it as two child shells.
  const doubled = source.search(/\$\(\(\s*gsd_(run|exec)\b/);
  if (doubled !== -1) report(doubled, 'unreadable_block');
  const tree = parse(tokens);

  // Functions of the block that call a launcher: a call of one is a call of the launcher.
  const functions = new Map();
  // A function that a substitution defines counts too.
  function* everyCommand(items) {
    for (const cmd of commandsOf(items)) {
      yield cmd;
      for (const word of [...(cmd.words ?? []), ...cmd.redirs]) {
        for (const sub of word.subs ?? []) yield* everyCommand(parse(sub).items);
      }
    }
  }
  for (const cmd of everyCommand(tree.items)) {
    if (cmd.type !== 'function' || /^gsd_(run|exec)$/.test(cmd.name)) continue;
    const body = source.slice(cmd.body.start, cmd.body.end);
    if (!/(?<![\w-])(gsd_run|gsd_exec|gsd-tools)(?![\w-])/.test(body)) continue;
    // Its status is not a call's when each failure exits and the last statement is no unhandled call.
    const exitsOnFailure = /\|\|\s*(\{[^}]*)?exit\b/;
    const items = cmd.body.body ?? [];
    const last = items.length ? source.slice(items[items.length - 1].start, items[items.length - 1].end) : '';
    // In `f() ( … )`, or with a child shell or a function inside, an exit may leave a child shell only.
    const nested = [...inside(cmd.body)].some((c) => c.type === 'subshell' || c.type === 'function');
    functions.set(cmd.name, { exits: !nested && exitsOnFailure.test(body)
      && (exitsOnFailure.test(last) || !/(?<![\w-])(gsd_run|gsd_exec|gsd-tools)(?![\w-])/.test(last)) });
  }

  const readAt = (name, from) => source.slice(from).search(new RegExp(`\\$\\{?[#!]?${name}(?![A-Za-z0-9_])`));
  /** A statement that writes `name` or unsets it. After `||` a write keeps a failure, so it does not count. */
  const writeOf = (name) => new RegExp('(?<=(?:^|[\\n;{(]|&&|\\bthen|\\bdo|\\belse|\\bif|\\bwhile)[ \\t]*)(?:'
    + `${name}\\+?=(?!\\$\\{${name}:?-)|unset[ \\t]+${name}\\b|for[ \\t]+${name}\\b`
    + `|read(?:[ \\t]+[^ \\t\\n;|&<>]+)*?[ \\t]+${name}\\b`
    + `|(?:local|export|declare|typeset|readonly)\\b[^;\\n]*?[ \\t]${name}\\b)`);
  const rewritten = (name, from) => {
    const set = source.slice(from).search(writeOf(name));
    const read = readAt(name, from);
    return set !== -1 && (read === -1 || set < read);
  };
  const isReadName = (name, from) => readAt(name, from) !== -1 && !rewritten(name, from);
  /**
   * In a loop a later turn can write `name` again. Then the read stands in the turn of the save, or the save can
   * only add a failure and nothing in the loop sets the name back. `null` when the loop leaves it to the caller.
   */
  const inTurns = (name, from, loop, adds) => {
    if (!loop) return null;
    if (isReadName(name, from) && from + readAt(name, from) < loop.end) return true;
    return adds && !writeOf(name).test(source.slice(loop.start, loop.end)) ? null : false;
  };
  // The text after the block reads a flag when it names it as something to check: `$FLAG` or `FLAG=1` in backquotes.
  const inText = (name) => new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])|\`${name}=`).test(after);
  const readLater = (name, from, loop, adds) => inTurns(name, from, loop, adds) ?? (isReadName(name, from) || inText(name));

  /** Whether the branch that a failed condition takes is an accepted one; `scope` is that of the `if`. */
  function acceptedBranch(body, scope, captured) {
    const cmds = plainList(body);
    if (!cmds) return false;
    const last = cmds[cmds.length - 1];
    const exits = wayOut(last, scope.inFunction) === 'literal';
    // `false` ends the block only as the last statement, with nothing that takes its status.
    const fails = bareWord(last, 'false') && scope.status === 'last' && !scope.handler && !scope.background && !scope.captured;
    const turns = bareWord(last, 'continue') && scope.inLoop;
    const rest = exits || fails || turns ? cmds.slice(0, -1) : cmds;
    const writes = (c) => onlyAssignments(c) && c.words.every((word) => valueOf(word) === '' || namesFailure(word));
    if (!rest.every((c) => isSupport(c) || writes(c))) return false;
    if (exits) return !scope.subshell;
    if (fails) return true;
    // Where a print of the branch goes: `inherit` is stderr, `stdout` the user, all else nobody.
    const target = (c) => (isPrint(c) && hasText(c) ? redirected(scope.fds, c.redirs).out : null);
    if (turns) return rest.some((c) => target(c) === 'inherit' || target(c) === 'stdout');
    // A captured output that the branch only warns about is empty, which reads as an answer.
    if (captured && rest.every(isPrint)) return false;
    const warns = (c) => target(c) === 'inherit'
      || (target(c) === 'stdout' && c.words.some((word) => NAMES_FAILURE_RE.test(word.value)));
    if (rest.some(warns)) return true;
    return !scope.subshell && rest.every((c) => onlyAssignments(c) && c.words.every(namesFailure))
      && rest.some((c) => c.words.some((word) => readLater(assignedName(word), last.end, scope.loop, assignedName(word) !== captured)));
  }

  /** Whether the error output of a call at `offset` reaches somebody. */
  function hidden(fds, scope, offset) {
    if (fds.err === '/dev/null' || fds.err === 'closed') return true;
    if (fds.err === 'inherit' || fds.err === 'stdout') return false;
    // Where a failed call still arrives: the handler that leaves or takes the value, the failure branch, or the rest.
    const handler = scope.handler?.pipeline?.cmds[0];
    const form = handler && handlerForm(handler, scope.handler.scope);
    const branch = scope.status === 'condition'
      ? (scope.negated ? scope.node.clauses[scope.clause].body : scope.node.otherwise) ?? [] : null;
    const path = (rest) => {
      if (branch) return branch.length ? source.slice(branch[0].start, branch[branch.length - 1].end) : '';
      const takes = form === 'leave' || (form === 'value' && fds.err === 'capture');
      return takes ? source.slice(handler.start, handler.end) : source.slice(rest);
    };
    const name = scope.captured;
    if (fds.err === 'capture' && !name) return true;
    let rest = offset;
    let shown;
    if (fds.err === 'capture') {
      // The message is in the captured value: it must be printed before the value is replaced.
      shown = (text) => {
        const print = text.search(new RegExp(`(echo|printf)[^\\n]*\\$\\{?${name}(?![A-Za-z0-9_])`));
        const set = text.search(new RegExp(`(?<![\\w$-])${name}\\+?=`));
        return print !== -1 && (set === -1 || print < set);
      };
    } else {
      // A file of its own: the block must name it again as a whole word, and a removal does not read it.
      rest = source.indexOf(fds.err, offset) + fds.err.length;
      shown = (text) => {
        const parts = text.replace(/(^|[\n;&|({][ \t]*)rm[ \t][^\n;&|)}]*/g, '$1').split(fds.err);
        return parts.slice(1).some((next, at) => !/[\w./$-]$/.test(parts[at]) && !/^[\w./-]/.test(next));
      };
    }
    // With a saved status the block goes on: the message is printed before a statement can leave it.
    const saved = form === 'saved' ? savedName(handler) : !branch && scope.status === 'next' && statusName(scope.next);
    // For a `$( )` call the statements after the assignment count, not those inside the substitution.
    return saved ? !shownBeforeLeaving(name ? scope.outerLater : scope.later, shown, saved) : !shown(path(rest));
  }

  /**
   * The one accepted job: `item` keeps `$!`; a later `wait` names that id, or the loop variable over the kept list,
   * with `|| RC=$?`; then `[ "$RC" -eq 0 ] || exit "$RC"`.
   */
  function awaited(item, loop) {
    const keep = item && soleCommand(item);
    if (!keep || !onlyAssignments(keep) || keep.words.length !== 1 || !keep.words[0].value.includes('$!')) return false;
    const id = assignedName(keep.words[0]);
    // The kept word holds its old value. `P=$!` alone keeps one job: outside a loop, with no other write of P.
    const { value } = keep.words[0];
    const appends = value.startsWith(`${id}+=`) || new RegExp(`\\$\\{?${id}(?!\\w)`).test(valueOf(keep.words[0]));
    if (!appends && (loop || source.match(new RegExp(`(?<![\\w$-])${id}\\+?=`, 'g')).length !== 1)) return false;
    const rest = source.slice(item.end).replace(/(^|[ \t;])#.*$/gm, '$1');
    const named = (name) => `"\\$\\{?${name}\\}?"`;
    const status = '[ \\t]*\\|\\|[ \\t]*([A-Za-z_]\\w*)=\\$\\?[ \\t]*(?=\\n|;|$)';
    const wait = new RegExp(`(?:^|\\n)[ \\t]*wait[ \\t]+${named(id)}${status}`).exec(rest)
      ?? new RegExp(`(?:^|\\n)[ \\t]*for[ \\t]+([A-Za-z_]\\w*)[ \\t]+in[ \\t][^\\n]*\\$\\{?${id}(?!\\w)[^\\n]*?`
        + `(?:;|\\n)[ \\t\\n]*do[ \\t\\n]+wait[ \\t]+"\\$\\{?\\1\\}?"${status}`).exec(rest);
    if (!wait) return false;
    const name = wait[wait.length - 1];
    const after = rest.slice(wait.index + wait[0].length);
    const out = new RegExp(`(?:^|\\n)[ \\t]*\\[[ \\t]+${named(name)}[ \\t]+-eq[ \\t]+0[ \\t]+\\][ \\t]*\\|\\|[ \\t]*`
      + `(?:exit|return)[ \\t]+${named(name)}`).exec(after);
    return Boolean(out) && !writeOf(name).test(after.slice(0, out.index));
  }

  const statusName = (item) => savedName(item?.parts[0].pipeline.cmds[0]);

  /**
   * Whether one of `items` prints the message before any of them can leave the block. A test of the saved status
   * `rc` counts as `[ "$rc" -ne 0 ]` or `[ "$rc" -eq 0 ]` only, with the print in the branch of a failed call.
   */
  function shownBeforeLeaving(items = [], shown, rc) {
    const text = (node) => source.slice(node.start, node.end);
    const list = (body) => (body?.length ? source.slice(body[0].start, body[body.length - 1].end) : '');
    const tests = new RegExp(`(?:\\[|\\(\\(|\\btest\\b|\\bcase\\b)[^\\n]*(?<![A-Za-z0-9_])${rc}(?![A-Za-z0-9_])`);
    const exact = `\\[ "?\\$\\{?${rc}\\}?"? -(ne|eq) 0 \\]`;
    for (const item of items) {
      const [first] = item.parts[0].pipeline.cmds;
      if (first.type === 'if') {
        const test = list(first.clauses[0].condition);
        const branches = [list(first.clauses[0].body), list(first.otherwise)];
        if (!tests.test(test)) {
          if (branches.some(shown)) return true;
        } else if (first.clauses.length === 1) {
          const status = new RegExp(`^${exact}$`).exec(test)?.[1];
          if (status && shown(branches[status === 'ne' ? 0 : 1])) return true;
          // The shape of progress.md: `-ne 0 && <one command>`, and both branches print.
          if (new RegExp(`^\\[ "\\$${rc}" -ne 0 \\] && [^&|;\\n]+$`).test(test) && branches.every(shown)) return true;
        }
      } else if (tests.test(text(item))) {
        const guard = new RegExp(`^${exact}[ \\t]*(\\|\\||&&)`).exec(text(item));
        if (guard && (guard[1] === 'eq') === (guard[2] === '||') && shown(text(item))) return true;
      } else if (shown(text(item))) return true;
      if (/(?:^|[;{&|\n]|\bthen|\belse|\bdo)[ \t]*(?:exit|return|break|continue)(?![\w-])/.test(text(item))) return false;
    }
    return false;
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
      return readByNext(scope) ? undefined : report(offset, uncheckedKind);
    }
    // The last command of the block: the status is the answer, a capture is not.
    return scope.captured ? report(offset, 'unchecked_capture') : undefined;
  }

  /**
   * The next statement is a failing way out, or saves `$?` under a name that is read in the same shell. A status
   * saved in a child shell reaches nobody.
   */
  function readByNext({ next, inFunction, saved, nextInChild, loop }) {
    if (!next) return false;
    const cmd = soleCommand(next);
    const out = cmd && wayOut(cmd, inFunction, saved);
    if (out === 'saved' || out === 'literal') return true;
    const [first] = next.parts[0].pipeline.cmds;
    const name = savedName(first);
    return Boolean(name) && !nextInChild && (inTurns(name, first.end, loop, false) ?? isReadName(name, first.end));
  }

  function judgeCondition(offset, scope) {
    const { node, clause, negated } = scope;
    const failure = negated ? node.clauses[clause].body : node.otherwise;
    if (!failure || failure.length === 0) return report(offset, 'condition_without_else');
    // The condition is the call alone, or its negation, and there is no `elif`. One more shape, which shipped blocks
    // use in an `elif` chain: `[ … ] && ! call`. A failed call that runs there always takes that branch.
    const { condition } = node.clauses[clause];
    const parts = condition.length === 1 ? condition[0].parts : [];
    const single = ({ pipeline }) => pipeline.cmds.length === 1 && pipeline.cmds[0].type === 'simple';
    const tested = (part) => single(part) && !part.pipeline.negated && simpleName(part.pipeline.cmds[0]) === '['
      && !launcherOf(part.pipeline.cmds[0].words);
    const alone = parts.length > 0 && single(parts[parts.length - 1])
      && parts.slice(0, -1).every((part, at) => tested(part) && parts[at + 1].op === '&&')
      && (negated ? parts[parts.length - 1].pipeline.negated : node.clauses.length === 1 && parts.length === 1);
    // `of` is the scope of the `if` itself: the condition may stand in a child shell that has no loop.
    return alone && acceptedBranch(failure, scope.of, scope.captured) ? undefined : report(offset, 'status_replaced');
  }

  // `RC=$?` is a status read when the block uses RC. With `&& RC=0` before it, the block, or the text after it up to
  // the next heading, may be the reader: it names RC, or `*_SUFFIX` of RC, outside an assignment, or speaks of the
  // exit status or of an exit number. In the block an exit number counts in a comment only: `exit 1` is a command.
  function isRead(cmd, loop) {
    const variable = savedName(cmd);
    const zeroed = new RegExp(`&&\\s*${variable}=0\\s*\\|\\|\\s*$`).test(source.slice(0, cmd.start));
    const turn = inTurns(variable, cmd.end, loop, !zeroed);
    if (turn !== null) return turn;
    if (rewritten(variable, cmd.end)) return false;
    if (readAt(variable, cmd.end) !== -1) return true;
    if (!zeroed) return false;
    const suffix = variable.includes('_') ? `|\\*${variable.slice(variable.lastIndexOf('_'))}(?![A-Za-z0-9_])` : '';
    const comments = (source.match(/(?<=^|[ \t;])#.*$/gm) ?? []).join('\n');
    return new RegExp(`(?<![A-Za-z0-9_])${variable}(?![A-Za-z0-9_=])${suffix}`).test(`${source}\n${after}`)
      || /exit status/i.test(`${source}\n${after}`)
      || /\bexit\s+`?[0-9]/i.test(`${comments}\n${after}`);
  }

  /** Judges a call whose failure goes to `handler`, the pipeline after `||`: an accepted form or a finding. */
  function judgeHandler({ pipeline, after: later }, offset, scope) {
    const [cmd] = pipeline.cmds;
    const form = pipeline.cmds.length === 1 && !pipeline.negated ? handlerForm(cmd, scope) : null;
    // In a child shell the status of a way out still has to be read outside.
    if (form === 'leave') return scope.subshell ? settle(cmd, offset, scope) : undefined;
    // `false`: the statement fails. A later `||` of the statement takes that failure; else it is judged as the call's.
    if (form === 'fail') {
      const next = later.findIndex((part) => part.op === '||');
      if (next === -1) return settle(cmd, offset, scope);
      return judgeHandler({ pipeline: later[next].pipeline, after: later.slice(next + 1) }, offset, scope);
    }
    if (form === 'advisory' && !scope.captured && scope.status !== 'condition' && !scope.inFunction
      && ['stdout', '/dev/null'].includes(scope.out)) return undefined;
    // A value that a child shell gives reaches nobody.
    // It sets the captured variable itself, or a variable that is read later: after a capture, a flag named for it.
    const { captured } = scope;
    const own = () => (cmd.type === 'group' ? [...commandsOf(cmd.body)] : [cmd]);
    // A warning on stderr shows the failure; without one, the block or the text after it must read the variable.
    const warns = () => own().some((c) => isPrint(c) && hasText(c) && redirected(scope.fds, c.redirs).out === 'inherit');
    const reaches = (word) => {
      const name = assignedName(word);
      if (captured && name !== captured && !NAMES_FAILURE_RE.test(name)) return false;
      return warns() || readLater(name, cmd.end, scope.loop, name !== captured);
    };
    const values = () => own().filter(onlyAssignments).flatMap((c) => c.words);
    if (form === 'value' && !scope.subshell && values().some(reaches)) return undefined;
    // The status in the captured variable would read as an answer.
    if (form === 'saved' && !scope.subshell && savedName(cmd) !== captured && isRead(cmd, scope.loop)) return undefined;
    return report(offset, 'status_replaced');
  }

  function walkList(items, scope) {
    let { fds } = scope;
    items.forEach((item, index) => {
      const next = items[index + 1];
      let here = { ...scope, fds, later: items.slice(index + 1) };
      // Nothing reads the status of a statement in the background.
      if (item.background) here = { ...here, background: true, job: next };
      // A later statement follows: only it can read this status.
      else if (next) here = { ...here, status: 'next', next, nextInChild: scope.subshell, handler: null };
      walkAndOr(item, here);
      const [first] = item.parts[0].pipeline.cmds;
      // `exec` with redirections alone moves the output of each later statement.
      if (first.type === 'simple' && first.words.length === 1 && first.words[0].value === 'exec') {
        fds = redirected(fds, first.redirs);
      }
    });
  }

  function walkAndOr(item, scope) {
    item.parts.forEach((part, index) => {
      const orAt = item.parts.findIndex((p, i) => i > index && p.op === '||');
      let here = scope;
      // The `||` after an enclosing compound or assignment takes the status of its last command.
      let { handler } = scope;
      if (orAt !== -1) handler = { pipeline: item.parts[orAt].pipeline, after: item.parts.slice(orAt + 1), scope };
      // The commands of a `||` handler may save the status of the failed call and end with it.
      const [only] = part.pipeline.cmds;
      if (part.op === '||' && only.type === 'group') here = { ...here, saved: savedName(soleCommand(only.body[0])) };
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
        here = childScope(lost ? { ...here, status: 'lost', kind: 'status_lost_pipe', handler: null } : here, { fds: here.fds });
      }
      walkCommand(cmd, here);
    });
  }

  const settle = (cmd, offset, scope) => {
    if (scope.background) return report(offset, 'status_replaced');
    if (scope.status === 'lost') return report(offset, scope.kind);
    const { handler, captured, out } = scope;
    // A handler in a condition leaves the branch to the status of the handler, not of the call.
    if (handler && handler.scope.status === 'condition') return report(offset, 'status_replaced');
    if (handler) return judgeHandler(handler, offset, { ...handler.scope, captured, out });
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
  const childScope = (parent, { fds, captured = parent.captured }) => ({
    // The shell state that a child has.
    fds, inFunction: parent.inFunction, inLoop: false, subshell: true, captured,
    // What reads the status that the child ends with.
    status: parent.status, kind: parent.kind, next: parent.next, node: parent.node, clause: parent.clause,
    negated: parent.negated, handler: parent.handler, background: parent.background, of: parent.of,
    saved: parent.saved, later: parent.later, outerLater: parent.outerLater, nextInChild: parent.nextInChild, loop: parent.loop,
  });

  // A substitution whose status the outer command does not take.
  const dropped = (scope, fds, kind) => childScope(
    { inFunction: scope.inFunction, status: 'lost', kind, handler: null },
    { fds: { out: 'capture', err: fds.err }, captured: null },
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
      // A job in the background loses its status, unless the block waits for it as review.md does.
      const dropped = scope.background && !(/^[ \t]*&/.test(source.slice(cmd.end)) && awaited(scope.job, scope.loop));
      if (launcher || !invoked.exits || scope.subshell || dropped || scope.status === 'lost') {
        settle(cmd, offset, { ...scope, out: fds.out });
      }
    }
    const assignmentsOnly = onlyAssignments(cmd);
    const declaration = head && DECLARERS.has(head.value);
    const lastSubstitution = cmd.words.findLastIndex((word) => word.subs);
    cmd.words.forEach((word, index) => {
      if (assignmentsOnly && index === lastSubstitution) {
        // The status of the substitution is the status of the assignment.
        const captured = assignedName(word);
        // Only the status of the last substitution of the word is the status of the assignment.
        word.subs.forEach((sub, at) => walkSubstitutions({ subs: [sub] }, at === word.subs.length - 1
          ? childScope({ ...scope, outerLater: scope.later }, { fds: { out: 'capture', err: fds.err }, captured })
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
        fds, status: 'last', handler: null, captured: null, subshell: false, inFunction: true, inLoop: false,
      });
    } else if (cmd.type === 'group') {
      walkList(cmd.body, body);
    } else if (cmd.type === 'subshell') {
      walkList(cmd.body, childScope(scope, { fds }));
    } else if (cmd.type === 'if') {
      cmd.clauses.forEach((clause, at) => {
        walkList(clause.condition, {
          ...body, status: 'condition', of: body, node: cmd, clause: at, negated: false, handler: null,
        });
        walkList(clause.body, body);
      });
      walkList(cmd.otherwise ?? [], body);
    } else if (cmd.type === 'loop') {
      for (const word of cmd.head ?? []) walkSubstitutions(word, dropped(body, fds, 'status_lost_word'));
      walkList(cmd.condition ?? [], { ...body, status: 'loop', handler: null });
      // The status of one turn is replaced by the next turn.
      walkList(cmd.body, { ...body, status: 'next', next: undefined, inLoop: true, loop: { start: cmd.start, end: cmd.end } });
    } else if (cmd.type === 'case') {
      for (const word of cmd.head) walkSubstitutions(word, dropped(body, fds, 'status_lost_word'));
      for (const arm of cmd.arms) walkList(arm, body);
    }
    for (const redir of cmd.redirs) walkSubstitutions(redir, dropped(body, fds, 'status_lost_word'));
    return undefined;
  }

  const top = {
    fds: { out: 'stdout', err: 'inherit' }, status: 'last', captured: null, subshell: false, handler: null,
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

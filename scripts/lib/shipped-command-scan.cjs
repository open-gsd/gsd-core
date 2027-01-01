'use strict';

/**
 * Extracted from tests/commit-files-pathspec.test.cjs (#2269) so the #3585
 * commit_docs guard consumes ONE shell tokenizer rather than hand-rolling a
 * second; promoted to scripts/lib/ for lint-shipped-contract (#7473). Only the
 * primitives the guards share live here — the shell tokenizer, the
 * bare-command-name extraction, the -c payload search, and the
 * `gsd-scan-ignore:` declaration machinery.
 *
 * Commit-specific logic stays in the test file and is deliberately NOT
 * moved here: `isCommitInvocation`, `hasScopedFiles`, `SYNOPSIS_TOKEN_RE`,
 * `METAVAR_REDIR_RE`, `segmentInvocations`, `codeSpans`, and
 * `invocationCandidates` all encode assumptions specific to the commit
 * scan and do not generalize to other guards.
 */

// 443 live substitution sites are `VAR=$(gsd_run …)`. That is the majority
// and it is the wrong generalisation — the remaining six are neither, and
// they are live today:
//   for REVIEW_FLAG in $(gsd_run review-lane flags)          (×3)
//   ${PLAN_PRE_HOOKS_JSON:-$(gsd_run loop render-hooks …)}   (×3)
// A parameter-expansion default glues just as hard as an assignment, and so
// does ordinary text (`pre$(…)`) and an indexed assignment (`A[0]=$(…)`).
// Enumerating prefixes means a new one every time the shell is used
// idiomatically, and each miss is silent. So the rule is positional instead:
// strip everything up to and including the LAST substitution opener in the
// token. Whatever preceded it was, by construction, not the command.
//
// ARITHMETIC IS EXCLUDED BY THE SAME MECHANISM, not by a special case.
// `$((x))` leaves a `(` in front of the name after the strip, and a leading
// `(` is not part of any binary name — so it is refused. That mirrors the
// shell, which also requires `$( (` with a space before it will read a nested
// subshell rather than an arithmetic expansion.
//
// The ARRAY LITERAL stays invisible for free: `arr=(a b c)` contains no `$(`
// at all, so neither alternative fires and the token is left whole. It is
// pinned as a zero-candidate case regardless, because that is a property of
// this regex rather than of the grammar and the next edit could lose it.
// THE STRIP IS REFUSED ON A TOKEN THAT CARRIED A QUOTE, because quoting is
// exactly what decides whether an opener is syntax or data. `printf %s
// '$(gsd_run' query commit fixup` runs no gsd command — the opener is
// single-quoted literal text — but quote removal leaves the token `$(gsd_run`
// and a strip would then read it as a binary, fabricating an invocation out
// of a string. The tokenizer already knows; it just was not saying.
//
// RESIDUAL, named rather than implied: this closes the strip's exposure, not
// the tokenizer's quote-blindness in general. `printf %s 'gsd_run' query
// commit fixup` still reads as an invocation, because no markup is stripped
// there — the token's value simply IS the binary name. That predates this
// rule and is unchanged by it; closing it needs quote provenance carried
// through the command-shape test, not just through the strip. The direction
// is a visible false positive with a declared remedy, not a silent miss.
const bareCommandName = (t) => {
  const mask = t.qmask || '0'.repeat(t.value.length);
  // The LAST opener whose own two characters were unquoted. Per-character,
  // not per-token: a quote elsewhere in the word protects only itself, and
  // `echo "pre"$(gsd_run …)` really does run.
  for (let i = t.value.length - 2; i >= 0; i -= 1) {
    if (t.value[i] === '$' && t.value[i + 1] === '(' && mask[i] === '0' && mask[i + 1] === '0') {
      return t.value.slice(i + 2);
    }
  }
  let j = 0;
  while (j < t.value.length && t.value[j] === '(' && mask[j] === '0') j += 1;
  return t.value.slice(j);
};

// Shell-like word splitting. Honours BOTH quote characters (the previous
// parity walk counted only `"`, so a single-quoted message was transparent
// to it in both directions), backslash escapes, and unquoted control
// operators — which become their own tokens, so an operator glued to its
// neighbour (`"a"&&gsd_run`) still separates. Quoted operators and quoted
// whitespace stay literal, which is what keeps a command substitution inside
// a message ("$(gsd-tools query phase-list)") from reading as a second
// invocation, with no separator lookahead needed.
//
// Beyond the operators, the shell consumes THREE more things before argv
// exists, and each one previously leaked into the token list as a value —
// so `--files >/dev/null 2>&1 || true` (a live tail shape in
// gsd-core/references/execute-phase-requirement-revert.md) scored as scoped
// while the runtime saw files=[] and took the blanket-.planning/ default:
//   - a single `&` is a control operator like `;` (`&&` is checked first);
//   - an unquoted `#` at the START of a word begins a comment and ends the
//     command (mid-word `#` stays literal, as in the shell);
//   - redirections (`> x`, `>> x`, `2>&1`, `< x`, with or without a space
//     before the target) are consumed as `redir: true` tokens, along with a
//     glued all-digit IO number, and consumers exclude them from argv.
// Variable tokens ($VAR / ${VAR}) stay ordinary values DELIBERATELY: whether
// one expands to something is unknowable statically, and the three original
// #2269 fix sites all pass `--files "${PHASE_DIR}/…"` — flagging `$`-tokens
// would false-flag every one of them.
//
// Never throws, and an unterminated quote simply runs to end of input: these
// inputs are substrings sliced out of prose, so a torn quote is expected
// rather than exceptional. Tokens carry offsets so callers can slice the
// ORIGINAL text and report a real excerpt instead of a re-joined echo.
//
// Operators are marked STRUCTURALLY (`op: true`), never re-identified by
// comparing a token's text against the operator set. That distinction is the
// whole point of tokenizing: `commit '|' --files a.md` produces a token
// whose VALUE is `|` and which is ordinary message text, and a consumer that
// matched on value would split there and score a scoped invocation as
// unscoped — the identify-structure-by-text mistake this rewrite exists to
// remove, reintroduced one layer up. (Caught by the delimiter-generating
// property below, on its first run.)
//
// `{ shell: true }` (#7473) reads a whole script: newlines, parentheses and
// `;;` are operators, a comment ends at its line, substitutions are lexed into
// `token.subs`, heredoc bodies are consumed, and what never closes is listed in
// `tokens.errors`. Every variable the script expands is listed in `tokens.reads`
// as `{ name, at, op, guarded }` (#7474).
const tokenize = (str, { shell = false } = {}) => {
  const ctx = { str, shell, errors: [], heredocs: [], reads: [] };
  const tokens = [];
  try {
    lex(ctx, 0, null, tokens);
  } catch (error) {
    // Substitutions are lexed by recursion: a script can nest past the stack.
    if (!shell || !(error instanceof RangeError)) throw error;
    ctx.errors.push({ at: 0, what: 'nesting' });
  }
  if (shell) {
    for (const doc of ctx.heredocs) ctx.errors.push({ at: doc.at, what: 'heredoc' });
    tokens.errors = ctx.errors;
    tokens.reads = ctx.reads;
  }
  return tokens;
};

const KEYWORDS_BEFORE_COMMAND = new Set(['then', 'do', 'else', '{', '!']);
const PLACEHOLDER_RE = /^<[A-Za-z][A-Za-z0-9_.:-]*(?:[| ][A-Za-z0-9_.:-]+)*>$/;

// Lexes one substitution that starts at `from` into `subs`; returns the index
// of its closing character.
const lexSubstitution = (ctx, from, closer, subs) => {
  const tokens = [];
  const end = lex(ctx, from, closer, tokens);
  subs.push(tokens);
  if (end >= ctx.str.length) ctx.errors.push({ at: from - 1, what: closer });
  return end;
};

// Returns the index of the character that closes a construct opened just
// before `from`, lexing the substitutions met on the way. With `literal` (the
// construct stands in an unquoted heredoc body) `'` quotes nothing.
const skipBalanced = (ctx, from, opener, closer, subs, literal = false) => {
  const { str } = ctx;
  let depth = 1;
  for (let i = from; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === "'" && closer !== '"' && !literal) {
      const end = str.indexOf("'", i + 1);
      if (end === -1) break;
      i = end;
      continue;
    }
    if (ch === '"' && closer !== '"') { i = skipBalanced(ctx, i + 1, null, '"', subs, literal); continue; }
    if (ch === '`') { i = lexSubstitution(ctx, i + 1, '`', subs); continue; }
    if (ch === '$') {
      const end = skipExpansion(ctx, i, subs, literal);
      if (end !== -1) { i = end; continue; }
    }
    if (ch === '#' && closer === ')' && /\s/.test(str[i - 1])) {
      const end = str.indexOf('\n', i);
      i = end === -1 ? str.length : end;
      continue;
    }
    if (ch === opener) depth += 1;
    else if (ch === closer) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  ctx.errors.push({ at: from - 1, what: closer });
  return str.length;
};

const NAME_RE = /[A-Za-z_][A-Za-z0-9_]*/y;
const OPERATOR_RE = /:?[-=+?]/y;
const match = (re, str, at) => {
  re.lastIndex = at;
  return re.exec(str)?.[0] ?? '';
};

// Index after the `[…]` subscript at `at`.
const afterSubscript = (str, at) => {
  let depth = 0;
  for (let i = at; i < str.length; i += 1) {
    if (str[i] === '[') depth += 1;
    else if (str[i] === ']' && (depth -= 1) === 0) return i + 1;
  }
  return str.length;
};

// Records the variable the `$` at `i` expands, if it names one. Positional and
// special parameters, `$_`, `$$name` and the template text `${a.b}` name none.
const noteRead = (ctx, i) => {
  const { str } = ctx;
  let dollars = 0;
  while (str[i - 1 - dollars] === '$') dollars += 1;
  if (dollars % 2) return null;
  const braced = str[i + 1] === '{';
  let at = i + (braced ? 2 : 1);
  if (braced && (str[at] === '#' || str[at] === '!')) at += 1;
  const name = match(NAME_RE, str, at);
  if (!name || name === '_') return null;
  let after = at + name.length;
  if (braced && str[after] === '.') return null;
  if (braced && str[after] === '[') after = afterSubscript(str, after);
  const op = braced ? match(OPERATOR_RE, str, after) : '';
  const read = { name, at: i, op, guarded: op !== '' };
  ctx.reads.push(read);
  return read;
};

// Returns the last index of the `$(…)`, `$((…))`, `${…}` or backquote
// expansion that opens at `i`, or -1 when none does. A plain `$name` is recorded
// and is no expansion of its own.
const skipExpansion = (ctx, i, subs, literal = false) => {
  const { str } = ctx;
  if (str[i] === '`') return lexSubstitution(ctx, i + 1, '`', subs);
  if (str[i] !== '$') return -1;
  if (str[i + 1] !== '(') {
    const read = noteRead(ctx, i);
    if (str[i + 1] !== '{') return -1;
    const first = ctx.reads.length;
    const end = skipBalanced(ctx, i + 2, '{', '}', subs, literal);
    // `${X:+--flag "$X"}`: a read of the same name inside a guard is guarded.
    if (read?.guarded) {
      for (const inner of ctx.reads.slice(first)) inner.guarded ||= inner.name === read.name;
    }
    return end;
  }
  if (str[i + 2] !== '(') return lexSubstitution(ctx, i + 2, ')', subs);
  const end = skipBalanced(ctx, i + 3, '(', ')', subs, literal);
  return str[end + 1] === ')' ? end + 1 : end;
};

// Consumes the bodies of the pending heredocs from `from` and returns where the
// script resumes. An unquoted body is expanded by the shell, so its
// substitutions are lexed; a quoted body is data.
const readHeredocs = (ctx, from, tokens) => {
  const { str } = ctx;
  let pos = from;
  while (ctx.heredocs.length) {
    const doc = ctx.heredocs.shift();
    const start = pos;
    let bodyEnd = pos;
    let closed = false;
    while (!closed && pos < str.length) {
      const newline = str.indexOf('\n', pos);
      const end = newline === -1 ? str.length : newline;
      const line = str.slice(pos, end);
      closed = (doc.strip ? line.replace(/^\t+/, '') : line) === doc.delim;
      if (!closed) bodyEnd = end;
      pos = end + 1;
    }
    if (!closed) ctx.errors.push({ at: doc.at, what: 'heredoc' });
    // The delimiter word keeps its body, for a reader whose command runs it.
    doc.token.heredoc = { body: str.slice(start, bodyEnd), at: start, quoted: doc.quoted };
    if (doc.quoted) continue;
    // The body is a text of its own: what it opens ends with it. Offsets in this
    // prefix of the script are offsets in the script.
    const body = { ...ctx, str: str.slice(0, bodyEnd), heredocs: [] };
    const subs = [];
    for (let i = start; i < bodyEnd; i += 1) {
      if (str[i] === '\\') { i += 1; continue; }
      if (str[i] !== '`' && str[i] !== '$') continue;
      const errors = ctx.errors.length;
      const end = skipExpansion(body, i, subs, true);
      // A `${` that does not close inside the body is data, not an error.
      if (str[i + 1] === '{' && end >= bodyEnd) {
        ctx.errors.push(...ctx.errors.splice(errors).filter((error) => error.what !== '}'));
      }
      if (end !== -1) i = end;
    }
    for (const unread of body.heredocs) ctx.errors.push({ at: unread.at, what: 'heredoc' });
    tokens.push({ value: '', start, end: bodyEnd, redir: true, subs });
  }
  return Math.min(pos, str.length);
};

// Returns the index of `closer`, or the end of input.
function lex(ctx, from, closer, tokens) {
  const { str, shell } = ctx;
  let cur = '';
  let started = false;
  let start = 0;
  let quote = null;
  // A PER-CHARACTER quote mask, parallel to `cur`: '1' where the character was
  // quoted or backslash-escaped (data), '0' where it was bare syntax.
  let curMask = '';
  let subs = [];
  let pending = null; // the redirection operator that waits for its target
  let pendingFd = ''; // its IO number, or `&` for `&>`
  let parens = 0;
  let cases = 0; // open `case` words, whose pattern `)` closes nothing
  const add = (text, protectedChar) => {
    cur += text;
    curMask += (protectedChar ? '1' : '0').repeat(text.length);
  };
  const begin = (i) => {
    if (!started) { started = true; start = i; }
  };
  const countCase = () => {
    if (curMask.includes('1') || (cur !== 'case' && cur !== 'esac')) return;
    const previous = tokens[tokens.length - 1];
    if (previous && !previous.op && !KEYWORDS_BEFORE_COMMAND.has(previous.value)) return;
    cases += cur === 'case' ? 1 : -1;
  };
  const finish = (token) => {
    if (pending) {
      token.redir = true;
      // What the redirection does, for a reader that judges it (#7876).
      Object.defineProperty(token, 'redirect', { value: { fd: pendingFd, op: pending } });
      pendingFd = '';
      if (pending === '<<' || pending === '<<-') {
        ctx.heredocs.push({ delim: cur, quoted: curMask.includes('1'), strip: pending === '<<-', at: start, token });
      }
      pending = null;
    } else {
      countCase();
    }
    if (subs.length) token.subs = subs;
    subs = [];
  };
  const flush = (end) => {
    if (started) {
      const token = { value: cur, start, end, qmask: curMask };
      if (shell) finish(token);
      tokens.push(token);
    }
    cur = '';
    curMask = '';
    started = false;
  };
  const operator = (value, i) => {
    flush(i);
    pending = null;
    tokens.push({ value, start: i, end: i + value.length, op: true });
    return i + value.length - 1;
  };
  // Takes `str[i..end]` into the current word.
  const take = (i, end, protectedChar) => {
    begin(i);
    add(str.slice(i, end + 1), protectedChar);
    return end;
  };

  const openParen = (i) => {
    const arrayLiteral = started && cur.endsWith('=') && curMask.endsWith('0');
    if (arrayLiteral) return take(i, skipBalanced(ctx, i + 1, '(', ')', subs), false);
    if (!started && str[i + 1] === '(') {
      const end = skipBalanced(ctx, i + 2, '(', ')', subs);
      return take(i, str[end + 1] === ')' ? end + 1 : end, false);
    }
    parens += 1;
    return operator('(', i);
  };
  const redirection = (i) => {
    const ch = str[i];
    if (str[i + 1] === '(') return take(i, lexSubstitution(ctx, i + 2, ')', subs), false);
    // `<HIGH|MEDIUM|LOW>` in shipped text is a placeholder, not two redirects.
    const placeholder = ch === '<' && PLACEHOLDER_RE.exec(str.slice(i, str.indexOf('>', i) + 1));
    if (placeholder) return take(i, i + placeholder[0].length - 1, true);
    if (started && /^[0-9]+$/.test(cur) && /^0+$/.test(curMask)) {
      pendingFd = cur;
      cur = '';
      curMask = '';
      started = false;
    } else {
      // The `&` of `&>` stands just before; every other `>` has no IO number.
      const both = ch === '>' && str[i - 1] === '&' && str[i - 2] !== '&';
      flush(i);
      pendingFd = both ? '&' : '';
    }
    let end = i + 1;
    if (str[end] === ch) end += 1;
    if (ch === '<' && end === i + 2 && (str[end] === '<' || str[end] === '-')) end += 1;
    else if (str[end] === '&' || str[end] === '|') end += 1;
    pending = str.slice(i, end);
    return end - 1;
  };
  // The shell-mode constructs outside quotes. Returns the last index consumed,
  // or -1 to leave the character to the rules both modes share.
  const shellSyntax = (i) => {
    const ch = str[i];
    const next = str[i + 1];
    if (ch === '\\' && next === '\n') return i + 1;
    const expanded = skipExpansion(ctx, i, subs);
    if (expanded !== -1) return take(i, expanded, false);
    if (ch === '$' && next === "'") {
      let end = i + 2;
      while (end < str.length && str[end] !== "'") end += str[end] === '\\' ? 2 : 1;
      if (end >= str.length) ctx.errors.push({ at: i, what: "'" });
      begin(i);
      add(str.slice(i + 2, end), true);
      return end;
    }
    if (ch === '\n') {
      operator('\n', i);
      return readHeredocs(ctx, i + 1, tokens) - 1;
    }
    if (ch === '#' && !started) {
      const newline = str.indexOf('\n', i);
      return (newline === -1 ? str.length : newline) - 1;
    }
    if (ch === '(') return openParen(i);
    if (ch === ')') {
      parens -= parens > 0 ? 1 : 0;
      return operator(')', i);
    }
    if (ch === ';' && (next === ';' || next === '&')) {
      return operator(next === ';' && str[i + 2] === '&' ? ';;&' : ch + next, i);
    }
    if (ch === '&' && next === '>') { flush(i); return i; }
    if (ch === '<' || ch === '>') return redirection(i);
    return -1;
  };

  for (let i = from; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (shell && quote === '"') {
        if (ch === '\\' && str[i + 1] === '\n') { i += 1; continue; }
        const expanded = skipExpansion(ctx, i, subs);
        if (expanded !== -1) { i = take(i, expanded, true); continue; }
      }
      if (ch === '\\' && quote === '"' && i + 1 < str.length) { add(str[i + 1], true); i += 1; continue; }
      if (ch === quote) { quote = null; continue; }
      add(ch, true);
      continue;
    }
    if (shell) {
      if (ch === closer && (ch === '`' || parens === 0)) {
        // flush() counts `case` and `esac`, so the pending word is read first.
        flush(i);
        if (ch === '`' || cases <= 0) return i;
      }
      const consumed = shellSyntax(i);
      if (consumed !== -1) { i = consumed; continue; }
    }
    if (ch === '\\' && i + 1 < str.length) { begin(i); add(str[i + 1], true); i += 1; continue; }
    if (ch === '"' || ch === "'") { begin(i); quote = ch; continue; }
    if (/\s/.test(ch)) { flush(i); continue; }
    // An unquoted # at the start of a word ends the command line — the rest
    // is comment and never reaches argv. Mid-word (`PR#42`) it is literal.
    if (ch === '#' && !started) { flush(i); break; }
    // Redirections: the operator and its target are consumed by the shell,
    // not passed as arguments. A glued all-digit word is an IO number
    // (`2>&1`) and belongs to the redirection, not to argv.
    //
    // #4276: POSIX recognizes an IO number only when the digit run is
    // UNQUOTED, so the test has to read the quoting and not just the
    // characters. `cur` has already lost that distinction — `"2"` and `2`
    // reach here identically — and `curMask` is where it survives ('0' marks
    // a bare character). Without the mask conjunct a correct
    // `--files "2">out` had its value eaten as an IO number and scored as an
    // unscoped invocation: a false positive on documentation that was right.
    if (ch === '>' || ch === '<') {
      const bareDigitRun = /^[0-9]+$/.test(cur) && /^0+$/.test(curMask);
      if (started && bareDigitRun) { cur = ''; curMask = ''; started = false; } else { flush(i); }
      let j = i + 1;
      if (str[j] === ch) j += 1;                                   // >> / <<
      if (str[j] === '&') j += 1;                                  // >& (2>&1)
      while (j < str.length && /[ \t]/.test(str[j])) j += 1;       // gap before target
      while (j < str.length && !/[\s;|&<>]/.test(str[j])) j += 1;  // the target word
      tokens.push({ value: str.slice(i, j), start: i, end: j, redir: true });
      i = j - 1;
      continue;
    }
    const pair = str.slice(i, i + 2);
    if (pair === '&&' || pair === '||') { i = operator(pair, i); continue; }
    if (ch === ';' || ch === '|' || ch === '&') { operator(ch, i); continue; }
    begin(i);
    add(ch, false);
  }
  if (quote && shell) ctx.errors.push({ at: start, what: quote });
  flush(str.length);
  return str.length;
}

// The comment portion of a line — the same rule tokenize() applies, so the
// two cannot disagree about where the command ends: an unquoted `#` at word
// start begins a comment, and a `#` inside quotes or mid-word is literal
// (ship.md commits with `PR #${PR_NUMBER}` in the message).
// It tracks WORD START the way tokenize does, not "preceded by whitespace".
// Those differ, and the difference is exploitable: in `commit docs:\ # x` the
// backslash escapes the space, so the shell keeps `docs: #` as ONE word and
// `#` is literal — while a preceded-by-whitespace test reads it as a comment.
// The scan would then exempt a line the runtime still executes unscoped.
const commentPortion = (line) => {
  let quote = null;
  let started = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) { started = true; i += 1; continue; }
    if (ch === '"' || ch === "'") { started = true; quote = ch; continue; }
    if (/\s/.test(ch)) { started = false; continue; }
    if (ch === '#' && !started) return line.slice(i);
    if (ch === '>' || ch === '<' || ch === ';' || ch === '|' || ch === '&') { started = false; continue; }
    started = true;
  }
  return '';
};

// The explicit opt-out for content that shows the defect ON PURPOSE. A
// wrong-example is otherwise indistinguishable from a regression — which is
// exactly why no property of the surrounding markup can stand in for the
// author's intent — so the author declares it, with a reason.
//
// IT IS ONLY A MARKER IN COMMENT POSITION. Matching the token anywhere on
// the line let a commit MESSAGE carry it — `commit "docs: explain
// gsd-scan-ignore: semantics"` — and silently exempt a real offender. A
// false-negative escape hatch is the one thing this file must not ship, and
// an exemption keyed to attacker-controlled-looking text is precisely that.
// AND IT MUST CARRY A TRACKING ISSUE. An exemption whose reason is free text
// has no expiry and no ledger — the `permanent-allow-test-rule` shape
// RULESET.TESTS.delete-bad-tests names. The repo already answered this for
// its sibling convention under ADR-456 (see #2269), enforced by
// scripts/lint-allow-test-rule-refs. That lint walks tests/ only, so it
// cannot see a marker living in a .md file; rather than teach a second token
// to a script whose whole contract is the ESLint comment form, this scan
// enforces the same rule over its own roots — it already runs in CI on every
// shard.
//
// The predicate is that lint's shape, tightened (#7473): `#` with a number from
// 1 up, or an http(s) URL with a host. `#0` and a bare `http://` track nothing.
// lint-unreachable-guard-drift imports it for its own marker.
const ISSUE_REF_RE = /#0*[1-9]\d*|https?:\/\/[^\s/?#]+/;
//
// The reason is EXTRACTED, not pattern-matched in one shot, so that a marker
// with no reason at all is still recognized as an ATTEMPT. A rejected
// declaration must not fail as a MYSTERY: left un-exempt and nothing more,
// its author is told their commit is unscoped — a true statement about a line
// they had already explained, which is the mangle-until-it-shuts-up loop the
// marker exists to prevent. `# gsd-scan-ignore:` with an empty reason is the
// likeliest way to get this wrong and so is the case that most needs the
// specific diagnosis; a `\S`-requiring pattern silently drops it.
const SCAN_IGNORE_REASON_RE = /gsd-scan-ignore:(.*)$/;
const declarationReason = (portion) => {
  const m = SCAN_IGNORE_REASON_RE.exec(portion);
  return m === null ? null : m[1];
};
// Two independent conditions, and the second is the structural one: the
// marker must be in comment position AND must not survive tokenization as an
// ARGUMENT. tokenize() drops everything from a real comment onward, so a
// genuine declaration leaves no token carrying the token; anything that does
// reached argv, which means the runtime would have executed it. That makes
// "authored argument text can declare the line exempt" impossible by
// construction rather than by getting commentPortion's edges exactly right —
// and commentPortion has edges (redirection targets, escaped separators)
// where mirroring the tokenizer perfectly is fiddly and a miss is silent.
// The marker's reason, but only when the marker is in COMMENT position and
// survives neither as an argv token. Returns null when there is no attempt.
const declaredReasonFor = (line) => {
  if (tokenize(line).some((t) => /gsd-scan-ignore:/.test(t.value))) return null;
  return declarationReason(commentPortion(line));
};
const isDeclared = (line) => {
  const reason = declaredReasonFor(line);
  return reason !== null && ISSUE_REF_RE.test(reason);
};
// An ATTEMPTED declaration that carries no tracking reference — including one
// with no reason at all. Reported on its own terms rather than silently
// failing to exempt: see the extraction note above.
const isUntrackedDeclaration = (line) => {
  const reason = declaredReasonFor(line);
  return reason !== null && !ISSUE_REF_RE.test(reason);
};

// A shell invoked with -c runs its next argument AS A COMMAND, so the
// invocation lives inside a quoted token and no amount of markup-stripping
// reaches it: `bash -c "gsd_run query commit fixup"` scored zero candidates
// while being perfectly executable. The recursion is keyed on the INVOKER,
// not on "a quoted token that parses as an invocation" — that wider rule
// would flag a commit MESSAGE quoting a command, a false positive against
// ordinary documentation. Here the outer command is bash, so a gsd commit
// message can never reach it.
// The invoker set, widened past the four spellings the first cut guessed at.
// `ash`, `csh`, `tcsh`, `fish` and `yash` all take -c and all run what
// follows; leaving them out is a silent false negative in a function whose
// entire job is reaching a command the tokenizer cannot see.
const SHELL_INVOKER_RE = /^(?:.*\/)?(?:ba|da|k|z|a|c|tc|fi|ya)?sh$/;
const shellDashCPayloads = (str) => {
  const payloads = [];
  let group = [];
  const drain = () => {
    if (!group.length) { return; }
    // THE INVOKER MUST BE THE COMMAND, not merely present in the segment.
    // Searching anywhere made `echo bash -c "gsd_run query commit fixup"` a
    // candidate — `echo` prints the string, it does not run it — which is a
    // false positive against prose that merely quotes a command line. Only an
    // env assignment, a shell keyword, or a list/prompt marker may precede the
    // command name. Those are not commands; `echo` is, which is exactly the
    // line the search-anywhere version got wrong.
    // Shell keywords, prompt/list markers, and the command MODIFIERS that
    // pass straight through to the command after them. The modifiers are the
    // mirror of the invoker-set gap: omitting them is a false negative in the
    // same direction, since `time bash -c "…"` really does run the payload.
    //
    // RESIDUAL, named rather than half-solved: a modifier that takes its OWN
    // flags (`sudo -u alice bash -c …`) still stops the search, because
    // skipping arbitrary flag/value pairs here would mean modelling each
    // modifier's option grammar. No live instance exists in the six roots;
    // the failure is a missed candidate, and the declaration marker is not
    // involved either way.
    const NON_COMMAND_PREFIX = new Set([
      'then', 'else', 'do', '$', '-', '*', '&&', '||',
      'time', 'exec', 'nohup', 'env', 'command',
    ]);
    // AN ASSIGNMENT IS A SKIPPABLE PREFIX ONLY WHEN IT IS NOT A SUBSTITUTION.
    // `FOO=1 bash -c "…"` prefixes the command; `V=$(bash -c "…")` IS the
    // command, and skipping it walks the search past the invoker onto `-c`,
    // which is not one — so the payload is never reached. Found by sweeping
    // the substitution-glues-to-the-binary class across every command-name
    // test rather than only the one the finding named.
    const skippable = (t) => t.redir
      || (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?=/.test(t.value) && !t.value.includes('$('))
      || NON_COMMAND_PREFIX.has(t.value);
    const gi = group.findIndex((t) => !skippable(t));
    if (gi !== -1 && SHELL_INVOKER_RE.test(bareCommandName(group[gi]))) {
      // `-c` also ends an option cluster: `bash -lc "…"` (#7473).
      const ci = group.findIndex((t, k) => k > gi && !t.redir && /^-[A-Za-z]*c$/.test(t.value));
      const payload = ci !== -1 ? group.slice(ci + 1).find((t) => !t.redir) : undefined;
      if (payload) payloads.push(payload.value);
    }
    group = [];
  };
  for (const t of tokenize(str)) {
    if (t.op) { drain(); } else { group.push(t); }
  }
  drain();
  return payloads;
};

/**
 * The verb that `words` start with, as `{ key, used }`: the longest run of words
 * that `has` knows. Null when there is none. The router of `progress` reads any
 * second word as a format, so there the verb is `progress.bar` and `head` is the
 * one word of it that the argv writes.
 */
function verbOfArgv(words, has) {
  for (let used = Math.min(3, words.length); used > 0; used -= 1) {
    const key = words.slice(0, used).join('.');
    if (has(key)) return { key, used };
  }
  return words[0] === 'progress' ? { key: 'progress.bar', used: 1, head: ['progress'] } : null;
}

module.exports = {
  verbOfArgv,
  bareCommandName,
  tokenize,
  shellDashCPayloads,
  SHELL_INVOKER_RE,
  commentPortion,
  ISSUE_REF_RE,
  declarationReason,
  declaredReasonFor,
  isDeclared,
  isUntrackedDeclaration,
};

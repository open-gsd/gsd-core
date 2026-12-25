'use strict';

const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { skipToSubcommand } = require('../../hooks/lib/git-cmd.js');

/**
 * Extracted from tests/commit-files-pathspec.test.cjs (#2269) so the #3585
 * commit_docs guard consumes ONE shell tokenizer rather than hand-rolling a
 * second. Only the primitives BOTH guards need live here — the shell
 * tokenizer, the bare-command-name extraction, the -c payload search, and
 * the `gsd-scan-ignore:` declaration machinery.
 *
 * `unscopedGitCommits`, the raw `git commit` walk of the shipped-prompt
 * static checks, lives here too. The gsd_run commit logic stays in the test
 * file and is deliberately NOT moved here: `isCommitInvocation`, `hasScopedFiles`, `SYNOPSIS_TOKEN_RE`,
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
    // A backtick opens a command substitution the same way `$(` does.
    if (t.value[i + 1] === '`' && mask[i + 1] === '0') return t.value.slice(i + 2);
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
const tokenize = (str) => {
  const tokens = [];
  let cur = '';
  let started = false;
  let start = 0;
  let quote = null;
  // A PER-CHARACTER quote mask, parallel to `cur`: '1' where the character was
  // quoted or backslash-escaped (i.e. protected, therefore data), '0' where it
  // was bare syntax. A per-TOKEN boolean is the obvious shape and it is wrong
  // in the unaffordable direction — `echo "pre"$(gsd_run …)` executes, and a
  // token-wide flag suppresses the strip on it, turning a false positive into
  // a silent false negative.
  let curMask = '';
  const add = (text, protectedChar) => {
    cur += text;
    curMask += (protectedChar ? '1' : '0').repeat(text.length);
  };
  const begin = (i) => {
    if (!started) { started = true; start = i; }
  };
  const flush = (end) => {
    if (started) tokens.push({ value: cur, start, end, qmask: curMask });
    cur = '';
    curMask = '';
    started = false;
  };
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < str.length) { add(str[i + 1], true); i += 1; continue; }
      if (ch === quote) { quote = null; continue; }
      add(ch, true);
      continue;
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
      let here;
      if (str.startsWith('<<<', i)) {
        // A here-string feeds its word, quotes removed, to the command's stdin: `bash <<< "git commit"` runs it.
        j = i + 3;
        while (j < str.length && /[ \t]/.test(str[j])) j += 1;
        here = '';
        let q = null;
        for (; j < str.length; j += 1) {
          const c = str[j];
          if (q) {
            if (c === q) q = null; else if (c === '\\' && q === '"' && j + 1 < str.length) { j += 1; here += str[j]; } else here += c;
          } else if (c === '"' || c === "'") q = c;
          else if (c === '\\' && j + 1 < str.length) { j += 1; here += str[j]; }
          else if (/[\s;|&<>]/.test(c)) break;
          else here += c;
        }
      } else {
        if (str[j] === ch) j += 1;                                   // >> / <<
        if (str[j] === '&') j += 1;                                  // >& (2>&1)
        while (j < str.length && /[ \t]/.test(str[j])) j += 1;       // gap before target
        while (j < str.length && !/[\s;|&<>]/.test(str[j])) j += 1;  // the target word
      }
      tokens.push({ value: str.slice(i, j), start: i, end: j, redir: true, here });
      i = j - 1;
      continue;
    }
    const pair = str.slice(i, i + 2);
    if (pair === '&&' || pair === '||') { flush(i); tokens.push({ value: pair, start: i, end: i + 2, op: true }); i += 1; continue; }
    if (ch === ';' || ch === '|' || ch === '&') { flush(i); tokens.push({ value: ch, start: i, end: i + 1, op: true }); continue; }
    begin(i);
    add(ch, false);
  }
  flush(str.length);
  return tokens;
};

// The comment portion of a line — the same rule tokenize() applies, so the
// two cannot disagree about where the command ends: an unquoted `#` at word
// start begins a comment, and a `#` inside quotes or mid-word is literal
// (ship.md commits with `PR #${PR_NUMBER}` in the message).
// It tracks WORD START the way tokenize does, not "preceded by whitespace".
// Those differ, and the difference is exploitable: in `commit docs:\ # x` the
// backslash escapes the space, so the shell keeps `docs: #` as ONE word and
// `#` is literal — while a preceded-by-whitespace test reads it as a comment.
// The scan would then exempt a line the runtime still executes unscoped.
// One pass over a line: { cut: index of the comment `#` or -1, quote: the quote still open at the end }. `quote0` is a quote opened on an earlier line.
const scanLine = (line, quote0 = null) => {
  let quote = quote0;
  let started = quote0 !== null;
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
    if (ch === '#' && !started) return { cut: i, quote: null };
    if (ch === '>' || ch === '<' || ch === ';' || ch === '|' || ch === '&') { started = false; continue; }
    started = true;
  }
  return { cut: -1, quote };
};
const commentPortion = (line, quote = null) => { const { cut } = scanLine(line, quote); return cut === -1 ? '' : line.slice(cut); };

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
// THE PREDICATE IS THAT LINT'S, MIRRORED RATHER THAN RESTATED. Its
// ISSUE_REF_RE is `/#\d+|https?:\/\//` — `http://` counts, and `#\d+` has no
// trailing boundary. A hand-written near-copy drifts from it in exactly those
// details, and a contributor who satisfies one marker and not the other has
// been given two conventions wearing one name. (Both details were found by
// review against prose here that claimed HTTPS-only. The regex was right and
// the sentence describing it was not, which is its own lesson.)
const ISSUE_REF_RE = /#\d+|https?:\/\//;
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
// `quote` is the quote an earlier line of the same text left open: it prefixes the line, so a closing quote is not read as an opening one.
const declaredReasonFor = (line, quote = null) => {
  if (tokenize(`${quote ?? ''}${line}`).some((t) => t.value.includes('gsd-scan-ignore:'))) return null;
  return declarationReason(commentPortion(line, quote));
};
const isDeclared = (line, quote = null) => {
  const reason = declaredReasonFor(line, quote);
  return reason !== null && ISSUE_REF_RE.test(reason);
};
// An ATTEMPTED declaration that carries no tracking reference — including one
// with no reason at all. Reported on its own terms rather than silently
// failing to exempt: see the extraction note above.
const isUntrackedDeclaration = (line, quote = null) => {
  const reason = declaredReasonFor(line, quote);
  return reason !== null && !ISSUE_REF_RE.test(reason);
};
// True when the gap `text[a, b)` between two tokens holds a command-ending newline.
const newlineBetween = (text, a, b) => splitLines(text.slice(a, b).replace(/\\\n/g, '')).length > 1;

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
// Shell keywords, prompt/list markers, and the command MODIFIERS that
// pass straight through to the command after them. The modifiers are the
// mirror of the invoker-set gap: omitting them is a false negative in the
// same direction, since `time bash -c "…"` really does run the payload.
//
// A modifier that takes its OWN flags (`sudo -u alice bash -c …`) is in
// FLAGGED_MODIFIERS: the search skips its flag/value pairs by taking the
// first later word that names a shell, so no option grammar is modelled.
// The command word of a token: its bare name without the opener of a backtick command substitution.
const stripBacktick = (s) => s.replace(/^`/, '');
const commandWord = (t) => stripBacktick(bareCommandName(t));
const FLAGGED_MODIFIERS = new Set(['sudo', 'doas', 'su', 'nice', 'ionice', 'setsid', 'timeout', 'stdbuf', 'chroot']);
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
const isAssignmentPrefix = (value) => /^[A-Za-z_][A-Za-z0-9_]{0,64}(\[[^\]]{0,200}\])?=/.test(value) && !value.includes('$(');
const skippable = (t) => t.redir
  || isAssignmentPrefix(t.value)
  || NON_COMMAND_PREFIX.has(t.value);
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
    let gi = group.findIndex((t) => !skippable(t));
    // A modifier with its own flags (`sudo -u alice bash -c …`): the invoker is the first later word that names a shell.
    if (gi !== -1 && FLAGGED_MODIFIERS.has(commandWord(group[gi]))) {
      gi = group.findIndex((t, k) => k > gi && SHELL_INVOKER_RE.test(commandWord(t)));
    }
    if (gi !== -1 && SHELL_INVOKER_RE.test(commandWord(group[gi]))) {
      const ci = group.findIndex((t, k) => k > gi && !t.redir && /^-[A-Za-z]{0,20}c$/.test(t.value));
      const payload = ci !== -1 ? group.slice(ci + 1).find((t) => !t.redir) : undefined;
      if (payload) payloads.push(payload.value);
      for (const t of group) if (t.here !== undefined) payloads.push(t.here);
    }
    group = [];
  };
  for (const t of tokenize(str)) {
    if (t.op) { drain(); } else { group.push(t); }
  }
  drain();
  return payloads;
};

// One quote-aware walk over the lines of `raw`: the text with every comment cut off, and the sets of lines that carry a genuine declaration or one without a tracking reference (with the quote an earlier line left open).
const commentWalk = (raw) => {
  const declared = new Set();
  const untracked = new Set();
  let q = null;
  const text = splitLines(raw).map((line, n) => {
    if (isDeclared(line, q)) declared.add(n);
    if (isUntrackedDeclaration(line, q)) untracked.add(n);
    const r = scanLine(line, q);
    q = r.quote;
    return r.cut === -1 ? line : line.slice(0, r.cut);
  }).join('\n');
  return { text, declared, untracked };
};

const isGit = (t) => { const b = bareCommandName(t); return b === 'git' || /\/git$/.test(b); };
// Index of the git subcommand after the git word at `gi`, or -1. The hook's `skipToSubcommand` owns the walk over git's global options. An option it does not know stops it; a safety guard fails closed, so this loop skips that option and walks on: an unknown option must not hide the subcommand.
const gitSubcommandIdx = (toks, gi) => {
  const at = [];
  for (let c = gi + 1; c < toks.length && !toks[c].op; c += 1) if (!toks[c].redir) at.push(c);
  let s = 0;
  while (s < at.length) {
    const n = s + skipToSubcommand(['git', ...at.slice(s).map((c) => toks[c].value)]) - 1;
    if (n >= at.length) return -1;
    const v = toks[at[n]].value;
    if (!v.startsWith('-')) return at[n];
    s = n + 1;
  }
  return -1;
};
// `:(literal)*` names a file called `*`, not the tree.
const isWholeTree = (a) => !/^:\([^)]{0,64}\bliteral\b[^)]{0,64}\)\*/.test(a) && /^(?::\((?:top|literal|glob|icase)[^)]{0,64}\)|:\/)?(?:\.\.?(?:\/{1,64}\.\.?){0,32}\/{0,64}|\/?)(?:\*{1,64}(?:\/{1,64}\*{1,64}){0,32})?$/.test(a);
// A pathspec made only of expansion words (`$A`, `$1`, `$@`, `${A}`, `$(cmd)`, a backtick command, and the quoted `"$@"` and `"${A[@]}"`), none carrying a literal part: each may expand to nothing, so the commit can take the whole index.
const ONLY_EXPANSIONS_RE = /^(?:\s{0,8}(?:"\$@"|"\$\{[A-Za-z_]\w{0,64}\[@\]\}"|\$\{[^}]{0,64}\}|\$[A-Za-z_]\w{0,64}|\$[0-9@*#?!-]|\$\((?:[^()]|\([^()]{0,200}\)){0,400}\)|`[^`]{0,400}`)){1,16}\s{0,8}$/;
// A trailing `)` with no opener in the word, or an odd backtick, closes the enclosing substitution, not the word.
const stripCloser = (a) => ((/\)$/.test(a) && a.match(/\)/g).length > (a.match(/\(/g) || []).length) || (/`$/.test(a) && a.match(/`/g).length % 2 === 1) ? a.slice(0, -1) : a);
// Exclude magic in either spelling: the short run `:!`, `:^`, `:/!` and the long list `:(top,exclude)`, `:(exclude,glob)`.
const isExcludeMagic = (a) => /^:(?:\([^)]{0,64}\bexclude\b[^)]{0,64}\)|\/{0,64}[!^])/.test(a);
// `inline`: a bare `git commit` in a prose code span names the command, it is not an invocation.
// An `echo`/`printf` word that holds `git ... commit` (recovery advice), or an `eval` word, is scanned as a script; other quoted prose is not.
// `lines`, when given, receives each hit's [first, last] 0-based line of `raw`, in the order of the result; `last` closes the quoted word that holds a script.
// A commit option whose next word is its value: a short cluster ending in m, F, C, c or t, or the long spelling.
const GIT_VALUE_OPTION_RE = /^(?:-[^-]{0,16}[mFCct]|--(?:message|file|reuse-message|reedit-message|template))$/;
const unscopedGitCommits = (raw, inline = false, lines = []) => {
  const out = [];
  // A commit whose source lines carry a declaration is a deliberate unscoped commit.
  const { text, declared } = commentWalk(raw);
  const toks = tokenize(text);
  // Names assigned the git binary (`G=git`): `$G commit` runs git.
  const gitVars = new Set(toks.map((t) => /^([A-Za-z_]\w{0,64})=(?:.{0,200}\/)?git$/.exec(t.value)?.[1]).filter(Boolean));
  // An unquoted leading backtick opens a command substitution: `` `git commit` `` runs git (bareCommandName leaves it, the gsd_run scan shares that helper).
  const unTick = (t) => (t.value[0] === '`' && (t.qmask || '0')[0] === '0' ? { ...t, value: t.value.slice(1), qmask: t.qmask?.slice(1) } : t);
  const isGitWord = (t) => isGit(unTick(t)) || gitVars.has(/^\$\{?(\w{1,64})\}?$/.exec(t.value)?.[1]);
  const lineOf = (pos) => splitLines(text.slice(0, pos)).length - 1;
  const hit = (at, end, cmd) => { out.push(cmd); lines.push([lineOf(at), lineOf(end)]); };
  // The hits of a script held in a word that starts at `at` keep their own line inside it.
  const scanWord = (at, end, script) => {
    const inner = [];
    unscopedGitCommits(script, inline, inner).forEach((cmd, n) => { out.push(cmd); lines.push([lineOf(at) + inner[n][0], lineOf(end)]); });
  };
  const isDeclaredSpan = (a, b) => { for (let n = lineOf(a); n <= lineOf(b); n += 1) if (declared.has(n)) return true; return false; };
  let skipTo = -1;
  for (let i = 0; i < toks.length; i += 1) {
    if (i <= skipTo || toks[i].op || toks[i].redir) continue;
    if (!isGitWord(toks[i])) {
      // The command word: after the last operator or newline before token i, past the prefixes `shellDashCPayloads` skips (`then`, `do`, `FOO=1`, redirections) and `{`.
      let k = i - 1;
      while (k >= 0 && !toks[k].op && !newlineBetween(text, toks[k].end, toks[k + 1].start)) k -= 1;
      let w = k + 1;
      while (toks[w] && (skippable(toks[w]) || toks[w].value === '{')) w += 1;
      if (i > w && ['echo', 'printf', 'eval'].includes(toks[w].value) && !isDeclaredSpan(toks[i].start, toks[i].end)) scanWord(toks[i].start, toks[i].end, stripBacktick(toks[i].value));
      continue;
    }
    const c = gitSubcommandIdx(toks, i);
    if (c === -1 || toks[c].value !== 'commit') continue;
    const argv = [];
    const argvTok = [];
    let prev = toks[c];
    for (let j = c + 1; j < toks.length && !toks[j].op; j += 1) {
      if (newlineBetween(text, prev.end, toks[j].start)) break;
      if (!toks[j].redir) { argv.push(toks[j].value); argvTok.push(toks[j]); }
      prev = toks[j];
      skipTo = j;
    }
    // A commit inside `$(...)`, `(...)` or backticks leaves the closer glued to the last word.
    if (argv.length) argv[argv.length - 1] = stripCloser(argv[argv.length - 1]);
    const dd = argv.indexOf('--');
    const spec = dd === -1 ? [] : argv.slice(dd + 1).filter((a) => !isExcludeMagic(a));
    // The source text after `--`; a glued closer of the enclosing substitution is retried without its last character.
    const pathText = dd !== -1 && dd < argv.length - 1 ? text.slice(argvTok[dd].end, argvTok[argvTok.length - 1].end) : '';
    const onlyExpansions = ONLY_EXPANSIONS_RE.test(pathText) || (/[)`]$/.test(pathText) && ONLY_EXPANSIONS_RE.test(pathText.slice(0, -1)));
    const wholeTree = dd !== -1 && dd < argv.length - 1 && (spec.length === 0 || spec.some(isWholeTree) || onlyExpansions);
    // -i/--include, also bundled as in -qi, commits the whole index plus the named paths.
    // A word after an option that takes a value (`-m`, `-am`, `--message`, ...) is that value (a message may start with `- `), not an option.
    const include = argv.slice(0, dd === -1 ? argv.length : dd).some((a, n, all) => !GIT_VALUE_OPTION_RE.test(all[n - 1] ?? '') && ((a.length > 4 && '--include'.startsWith(a)) || /^-[^-mFcCtuS]{0,16}i/.test(a)));
    const fromFile = argv.some((a) => a === '--pathspec-from-file' || a.startsWith('--pathspec-from-file='));
    if (((dd === -1 && !fromFile && (argv.length > 0 || !inline)) || (dd !== -1 && dd === argv.length - 1) || wholeTree || include) && !isDeclaredSpan(toks[i].start, prev.end)) hit(toks[i].start, prev.end, text.slice(toks[i].start, prev.end));
  }
  // bash -c payloads per command line: an unquoted newline ends a command, a newline inside quotes does not.
  let from = 0;
  for (let k = 0; k < toks.length; k += 1) {
    if (k + 1 < toks.length && !newlineBetween(text, toks[k].end, toks[k + 1].start)) continue;
    if (!isDeclaredSpan(toks[from].start, toks[k].end)) for (const p of shellDashCPayloads(text.slice(toks[from].start, toks[k].end))) scanWord(Math.max(text.indexOf(p, toks[from].start), toks[from].start), toks[k].end, p);
    from = k + 1;
  }
  return out;
};

// Git prefix spellings the add guard and the commit scanner must both see through to the subcommand.
const GIT_PREFIX_SPELLINGS = ['git', 'git -C d', 'git -c k=v', 'git --no-pager', '/usr/bin/git', 'git 2>/dev/null', 'git --super-prefix p', 'git --no-advice', 'git --config-env=k=V', 'git --attr-source=HEAD', 'git --attr-source HEAD', 'git --config-env k=V'];
// Hand-written from git(1) global-option syntax, not from the list above, so a spelling the scanner omits still reaches the prefix tests (#2371).
const GIT_PREFIX_ORACLE = ['git --git-dir=g', 'git --work-tree w', 'git --namespace=n', 'git -p', 'git --bare', 'git --exec-path=e', 'git --literal-pathspecs', 'git -C a -C b'];

module.exports = {
  bareCommandName,
  tokenize,
  shellDashCPayloads,
  isAssignmentPrefix,
  SHELL_INVOKER_RE,
  commentPortion,
  ISSUE_REF_RE,
  declarationReason,
  declaredReasonFor,
  isDeclared,
  isUntrackedDeclaration,
  isGit,
  gitSubcommandIdx,
  unscopedGitCommits,
  commentWalk,
  GIT_PREFIX_SPELLINGS,
  GIT_PREFIX_ORACLE,
};

'use strict';

// Since #6087 every review-lane sub refuses a flag the CLI surface registry does not declare for it, so a shipped
// file that passes one fails at run time: review.md's `review-lane plan ... --json` exited 1 and left
// gsd-review-lanes.json empty (#6713). Every `gsd_run [query] review-lane <sub>` (or `review-lane.<sub>`) call in
// shipped Markdown, in a fenced block or an inline code span, names a declared sub and passes only flags dispatch
// (command-arg-projection's walkTokens) accepts for it: the sub's spaced flag kinds, its eq-flags in the
// `--flag=value` form, the global flags it does not reject, help tokens, and no short flag when the sub rejects them.
// Tokens after the sub's passthrough marker are candidate argv, not its flags.
//
// Known limits (no shipped call reaches them): a call ends at the first | ; & > ) even inside a quoted value;
// escaped quotes are not unescaped; flag names compare as written; and the gsd-tools front end's own handling
// (globals consumed before the verb, help short-circuiting the call, version tokens refused) is approximated by
// the verb-level rules below.

const { loadLib } = require('./lib/load-lib.cjs');

const CLI_SURFACE_LIB = 'gsd-core/bin/lib/cli-surface.cjs';
const SECTIONIZER_LIB = 'gsd-core/bin/lib/markdown-sectionizer.cjs';
const loadCliSurface = () => require('../../../gsd-core/bin/lib/cli-surface.cjs');
const loadSectionizer = () => require('../../../gsd-core/bin/lib/markdown-sectionizer.cjs');

// The shipped Markdown roots: agents, capability fragments, workflows and references, commands and both skill trees.
const ROOTS = ['agents', 'capabilities', 'gsd-core', 'commands/gsd', 'skills', 'pi/package-skills'];
const REVIEW_MD = 'gsd-core/workflows/review.md';

// A call ends at a pipe, redirect, `;`, `&`, `)`, backtick or line end. Before matching, `\`-continued lines are
// joined, an inline code span's soft line breaks become spaces, and a `<name>` placeholder or a nested `$(...)`
// without a gsd_run call becomes one upper-case value token: it neither ends the call early nor reads as a sub.
const CALL = /gsd_run\s+(?:query\s+)?review-lane(?:\s+|\.)([a-z][a-z-]*)([^|;&>)`\n]*)/g;
const PLACEHOLDER = /<[A-Za-z][^<>\s]*>/g;
const SUBSTITUTION = /\$\((?![^()]*gsd_run)[^()]*\)/g;
// A shell comment line in a fenced block is not a command.
const COMMENT_LINE = /^[ \t]*#.*$/gm;
// One shell word: unquoted runs and quoted strings glued together, so a quoted value holding ` --x` stays one word.
const WORD = /(?:[^\s"']+|"[^"]*"|'[^']*')+/g;
// A flag word, bare, quoted, or as the word of a `${VAR:+--flag}` expansion; group 2 is an `=value` suffix.
const FLAG_TOKEN = /^(?:\$\{\w+:\+)?["']?--([a-z][a-z0-9-]*)(=\S*)?/;
// dispatch's SHORT_FLAG_RE: a dash and a letter (`-1` and `-` are not flags).
const SHORT_FLAG = /^["']?-[A-Za-z]/;

const asShell = (text) => text.replace(/\\\n/g, ' ').replace(PLACEHOLDER, 'X').replace(SUBSTITUTION, 'X');

/**
 * The contents of the inline code spans in `prose`, per CommonMark: a run of n backticks opens a span that the next
 * run of exactly n closes, a span does not cross a blank line, and its soft line breaks read as spaces.
 */
function inlineSpans(prose) {
  const spans = [];
  const runs = [...prose.matchAll(/`+/g)];
  for (let i = 0; i < runs.length; i += 1) {
    const open = runs[i];
    const close = runs.slice(i + 1).find((r) => r[0].length === open[0].length);
    if (!close) continue;
    const body = prose.slice(open.index + open[0].length, close.index);
    if (/\n[ \t]*\n/.test(body)) continue;
    spans.push(body.replace(/\n/g, ' '));
    i = runs.indexOf(close);
  }
  return spans;
}

/** The shell text of `text`, as `{ fenced, spans }`: fenced bodies without comment lines, and each inline span. */
function shellText(text, scanFencedBlocks) {
  const lines = text.split('\n');
  const inFence = new Array(lines.length).fill(false);
  const bodies = [];
  for (const block of scanFencedBlocks(lines)) {
    const end = block.closeLineIdx === -1 ? lines.length : block.closeLineIdx;
    for (let i = block.openLineIdx; i <= Math.min(end, lines.length - 1); i += 1) inFence[i] = true;
    bodies.push(lines.slice(block.openLineIdx + 1, end).join('\n'));
  }
  const prose = lines.filter((_, i) => !inFence[i]).join('\n');
  return { fenced: asShell(bodies.join('\n').replace(COMMENT_LINE, '')), spans: inlineSpans(prose).map(asShell) };
}

/** Each review-lane call in `text`: the sub, its argument words, and whether it sits in a fenced block. */
function reviewLaneCalls(text, scanFencedBlocks) {
  const { fenced, spans } = shellText(text, scanFencedBlocks);
  const calls = (source, isFenced) => [...source.matchAll(CALL)]
    .map((m) => ({ sub: m[1], tokens: m[2].match(WORD) ?? [], fenced: isFenced }));
  // Each span is scanned on its own, so two neighbouring spans never join into one call.
  return [...calls(fenced, true), ...spans.flatMap((span) => calls(span, false))];
}

/** The violations of one call against dispatch's acceptance rules. */
function callViolations({ sub, tokens }, { CLI_SURFACE, GLOBAL_FLAGS }) {
  const verb = `review-lane.${sub}`;
  if (!Object.prototype.hasOwnProperty.call(CLI_SURFACE, verb)) return [`${verb} is not declared in CLI_SURFACE`];
  const spec = CLI_SURFACE[verb];
  const rejectedGlobal = new Set(spec.rejectedGlobalFlags ?? []);
  const global = (kind) => (GLOBAL_FLAGS[kind] ?? []).filter((f) => !rejectedGlobal.has(f));
  const spaced = new Set([
    ...['valueFlags', 'booleanFlags', 'optionalValueFlags', 'listFlags', 'multiwordFlags'].flatMap((k) => spec[k] ?? []),
    ...global('valueFlags'), ...global('booleanFlags'),
  ]);
  const equals = new Set([...(spec.eqFlags ?? []), ...global('eqFlags')]);
  const marker = spec.passthroughAfter ? tokens.indexOf(spec.passthroughAfter) : -1;
  const own = marker === -1 ? tokens : tokens.slice(0, marker);
  const violations = [];
  for (const token of own) {
    // The shell removes a matching pair of outer quotes, so "--help" reaches dispatch as --help.
    if (GLOBAL_FLAGS.helpTokens.includes(token.replace(/^(["'])(.*)\1$/, '$2'))) continue;
    if (spec.rejectShortFlags === true && SHORT_FLAG.test(token)) {
      violations.push(`${verb} passes short flag ${token}, which it rejects`);
      continue;
    }
    const m = FLAG_TOKEN.exec(token);
    if (!m) continue;
    const [, flag, value] = m;
    if (value !== undefined ? !equals.has(flag) : !spaced.has(flag)) {
      violations.push(`${verb} passes undeclared --${flag}${value !== undefined ? '=' : ''}`);
    }
  }
  return violations;
}

module.exports = {
  id: 'review-lane-declared-flags',
  issue: '#6713',
  reviewLaneCalls,
  callViolations,
  check(ctx, loadSurface = loadCliSurface, loadFences = loadSectionizer) {
    const surface = loadLib(loadSurface, CLI_SURFACE_LIB);
    const fences = loadLib(loadFences, SECTIONIZER_LIB);
    if (surface.error) ctx.fail(CLI_SURFACE_LIB, surface.error);
    if (fences.error) ctx.fail(SECTIONIZER_LIB, fences.error);
    if (surface.error || fences.error) return;
    const { scanFencedBlocks } = fences.lib;
    // review.md must be in the scan: a renamed or deleted workflow is a finding, not a clean pass.
    ctx.exists(REVIEW_MD, 'the review-lane call scan must cover the /gsd-review workflow');
    for (const root of ROOTS) {
      for (const rel of ctx.list(root, '.md', 'the shipped Markdown is what the review-lane call scan covers')) {
        ctx.doc(rel).satisfies((text) => {
          const calls = reviewLaneCalls(text, scanFencedBlocks);
          // The scan must see the fenced command #6713 was about, so a pattern that matches nothing cannot pass.
          if (rel === REVIEW_MD && !calls.some((c) => c.sub === 'plan' && c.fenced)) {
            return 'no fenced review-lane plan command found in review.md';
          }
          const violations = calls.flatMap((call) => callViolations(call, surface.lib));
          return violations.length === 0 || violations.join('; ');
        }, 'every review-lane call must pass only flags dispatch accepts for its sub');
      }
    }
  },
};

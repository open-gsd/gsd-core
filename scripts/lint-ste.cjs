#!/usr/bin/env node
'use strict';

/**
 * lint-ste.cjs — ASD-STE100 Simplified Technical English (Issue 9, 2025-01-15) lint.
 *
 * Modes:
 *   node scripts/lint-ste.cjs [file.md ...]
 *   node scripts/lint-ste.cjs [--check] [--json] [--base <ref>] [--all] [--root <dir>]
 *
 * Default / CI mode checks all commands/gsd/*.md files in full, plus added/modified
 * lines of eligible English Markdown files in the PR diff when --base or GITHUB_BASE_REF
 * is set. Exit 0 = no error (warnings allowed), 1 = errors, 2 = usage error or a base
 * that cannot be read.
 */

const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { ExitError, runMain } = require('./lib/cli-exit.cjs');
const { WORKSTREAM_SENTENCE } = require('./lib/shipped-bindings.cjs');
const { locateFrontmatterFence } = require('../gsd-core/bin/lib/frontmatter-fence.cjs');

const STANDARD_CITATION =
  'ASD-STE100 Simplified Technical English: Standard for Technical Documentation, Issue 9 (2025-01-15)';
const MAX_SENTENCE_WORDS = 25;
const MAX_PROCEDURAL_WORDS = 20;
const MAX_WALK_DEPTH = 12;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

const EXCLUDED_EXACT = new Set([
  'CHANGELOG.md',
  'CONTEXT.md',
  'docs/RELEASE-NOTES-LEGACY.md',
  'docs/INVENTORY.md',
  'docs/FEATURES.md',
  'docs/COMMANDS.md',
  'docs/CLI-TOOLS.md',
  'docs/CONFIGURATION.md',
  'docs/CLI-SURFACE-MANIFEST.json',
  'docs/INSTALL-MANIFEST.json',
  'README.ja-JP.md',
  'README.ko-KR.md',
  'README.pt-BR.md',
  'README.zh-CN.md',
]);

const EXCLUDED_PREFIXES = [
  'docs/adr/',
  'docs/ja-JP/',
  'docs/ko-KR/',
  'docs/pt-BR/',
  'docs/zh-CN/',
  'skills/',
  'pi/package-skills/',
  'pi/package-agents/',
  'tests/',
  'node_modules/',
  '.claude/',
  '.git/',
];

const CONTRACTION_RE =
  /\b(?:don't|doesn't|didn't|won't|can't|isn't|aren't|wasn't|weren't|haven't|hasn't|hadn't|wouldn't|shouldn't|couldn't|mustn't|it's|that's|there's|here's|what's|who's|let's|you're|we're|they're|you'll|we'll|they'll|it'll|you've|we've|they've|i'm|i've|i'll|i'd|you'd|we'd|they'd|ain't|gonna|wanna|gotta)\b/gi;

const LATIN_ABBREV_RULES = [
  { re: /\be\.g\./gi, suggestion: 'for example' },
  { re: /\bi\.e\./gi, suggestion: 'that is' },
  { re: /\betc\./gi, suggestion: 'and so on' },
  { re: /\bvs\./gi, suggestion: 'compared with' },
];

const PROSE_ARROW_RE = /→|->/g;

const UNAPPROVED_PHRASES = [
  { re: /\b(?:utilize|utilizes|utilized|utilizing)\b/gi, suggestion: 'use' },
  { re: /\b(?:leverage|leverages|leveraged|leveraging)\b/gi, suggestion: 'use' },
  { re: /\b(?:commence|commences|commenced)\b/gi, suggestion: 'start' },
  { re: /\b(?:facilitate|facilitates|facilitated)\b/gi, suggestion: 'help' },
  { re: /\b(?:endeavor|endeavors)\b/gi, suggestion: 'try' },
  { re: /\baforementioned\b/gi, suggestion: 'this or that' },
  { re: /\bwhilst\b/gi, suggestion: 'while' },
  { re: /\bamongst\b/gi, suggestion: 'in or between' },
  { re: /\bin order to\b/gi, suggestion: 'to' },
  { re: /\bprior to\b/gi, suggestion: 'before' },
  { re: /\bsubsequent to\b/gi, suggestion: 'after' },
  { re: /\bin the event that\b/gi, suggestion: 'if' },
  { re: /\bdue to the fact that\b/gi, suggestion: 'because' },
  { re: /\bat this point in time\b/gi, suggestion: 'at this time' },
  { re: /\b(?:has the ability to|is able to)\b/gi, suggestion: 'can' },
  { re: /\bstraight to\b/gi, suggestion: 'directly to' },
  { re: /\b(?:deep-dive|deep dive)\b/gi, suggestion: 'full check' },
  { re: /\b(?:out of the box|out-of-the-box)\b/gi, suggestion: 'by default' },
  { re: /\bsanity check\b/gi, suggestion: 'check' },
  { re: /\bgotcha\b/gi, suggestion: 'problem' },
  { re: /\bheads-up\b/gi, suggestion: 'important information' },
  { re: /\bautomagically\b/gi, suggestion: 'automatically' },
  { re: /\bfootgun\b/gi, suggestion: 'risk' },
  { re: /\bunder the hood\b/gi, suggestion: 'internally' },
  { re: /\b(?:tl;dr|tldr)\b/gi, suggestion: 'short text' },
  { re: /\bfyi\b/gi, suggestion: 'for your information' },
  { re: /\basap\b/gi, suggestion: 'immediately' },
  { re: /\bstays lean\b/gi, suggestion: 'stays short' },
  { re: /\bbang for the buck\b/gi, suggestion: 'good result' },
  { re: /\bbulletproof\b/gi, suggestion: 'strong' },
  { re: /\bsilver bullet\b/gi, suggestion: 'solution for all problems' },
  { re: /\blow-hanging fruit\b/gi, suggestion: 'easy task' },
  { re: /\byak shave\b/gi, suggestion: 'work that is not related' },
  { re: /\bbikeshed\b/gi, suggestion: 'use too much time on small items' },
];

// A semicolon that ends a clause (rule 8.1). `tl;dr` is not one.
const SEMICOLON_RE = /;(?=$|[\s"”')\]*_\uE001\uE002])/g;

// Command verbs that start a procedural list item (rule 5.1).
const COMMAND_VERBS = [
  'Add', 'Apply', 'Ask', 'Call', 'Check', 'Close', 'Commit', 'Confirm', 'Continue', 'Copy', 'Create',
  'Delete', 'Display', 'Do', 'Edit', 'Enter', 'Execute', 'Extract', 'Find', 'Follow', 'Get', 'Give',
  'Install', 'Keep', 'Load', 'Make', 'Move', 'Never', 'Open', 'Parse', 'Pass', 'Present', 'Print',
  'Push', 'Put', 'Read', 'Remove', 'Rename', 'Report', 'Resolve', 'Return', 'Run', 'Save', 'Select',
  'Send', 'Set', 'Show', 'Spawn', 'Start', 'Stop', 'Store', 'Update', 'Use', 'Validate', 'Verify',
  'Wait', 'Write',
];
const PROCEDURAL_RE = new RegExp(
  `^(?:(?:Then|Next),?\\s+|(?:If|When)\\b[^,]*,\\s*(?:then\\s+)?)?(?:${COMMAND_VERBS.join('|')})\\b`,
  'i',
);

const SEVERITY = {
  'ste/untracked-ignore': 'error',
  'ste/no-contraction': 'error',
  'ste/no-semicolon': 'error',
  'ste/no-latin-abbrev': 'error',
  'ste/no-prose-arrow': 'error',
  'ste/unapproved-word': 'error',
  'ste/sentence-length': 'error',
  'ste/sentence-length-procedural': 'warning',
};

function toPosix(relPath) {
  return String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isEligibleMarkdownPath(relPath) {
  const posix = toPosix(relPath);
  if (!posix.endsWith('.md')) return false;
  if (EXCLUDED_EXACT.has(posix)) return false;
  return !EXCLUDED_PREFIXES.some((prefix) => posix.startsWith(prefix));
}

// Every mask keeps the length of the text, so that an offset in a block maps to a source line.
const CODE = '\uE000'; // a code span or a URL: one word
const HIDDEN = '\uE001'; // a link target or an HTML entity: no word
const GROUP = '\uE002'; // text in parentheses or in quotation marks: one word
const COUNTED_RE = /[\p{L}\p{N}\uE000\uE002]/u;
// A backtick after a backslash is text, so it does not open a code span. Two backslashes are
// one backslash as text, so a backtick after them opens one.
const INLINE_CODE_RE = /(?<!`)(?<!(?<!\\)(?:\\\\)*\\)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
const QUOTED_RE = /(?<![\p{L}\p{N}_])"[^"]*"(?![\p{L}\p{N}_])|“[^“”]*”/gu;
// A match starts at the start of a number, so that a long run of digits and periods is read once.
const NUMBER_UNIT_RE =
  /(?<![\p{L}\p{N}.,])[.,]*\d[\d.,]*\s+(?:(?:B|KB|MB|GB|TB|KiB|MiB|GiB|bytes?|ms|s|sec|min|h|seconds?|minutes?|hours?|days?|weeks?|months?|years?|percent|degrees\s+Celsius)(?![\p{L}\p{N}])|%|°C)/gu;
const QUOTE_MARK_RE = /(\s*)>[ \t]?/y;
const LIST_MARKER_RE = /(?:[-*+]|\d{1,9}[.)])(?:\s+|$)/y;
const FOOTNOTE_DEF_RE = /\[\^[^\]\s]+\]:\s*/y;
// The start of a line that cannot continue a paragraph.
const BLOCK_START_RE = /^(?:(?:[-*+]|\d{1,9}[.)])(?:\s|$)|\[\^[^\]\s]+\]:|#{1,6}(?:\s|$)|```|~~~|\||<!--)/;
// A line that is one tag alone. An autolink or a tag before other text is part of a paragraph.
const TAG_LINE_RE = /^<\/?[\w-]+(?:\s[^>]*)?\/?>$/;
const THEMATIC_BREAK_RE = /^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|=+)$/;

const fill = (ch) => (match) => ch.repeat(match.length);

function startsBlock(text) {
  const line = text.trim();
  return BLOCK_START_RE.test(text) || TAG_LINE_RE.test(line) || THEMATIC_BREAK_RE.test(line);
}

/** Replaces each closed HTML comment. A regular expression reads an unclosed one again from each `<!--`. */
function replaceComments(text, make) {
  let result = '';
  let last = 0;
  for (;;) {
    const start = text.indexOf('<!--', last);
    const end = start < 0 ? -1 : text.indexOf('-->', start + 4);
    if (end < 0) return result + text.slice(last);
    result += text.slice(last, start) + make(text.slice(start, end + 3));
    last = end + 3;
  }
}

/** The first `ste-ignore` comment of a line, with its reason. */
function findSteIgnore(line) {
  let found = null;
  replaceComments(line, (comment) => {
    const match = !found && /^\s*ste-ignore\s*(?::([\s\S]*))?$/i.exec(comment.slice(4, -3));
    if (match) found = { reason: (match[1] || '').trim() };
    return '';
  });
  return found;
}

function maskInline(text) {
  const prose = WORKSTREAM_SENTENCE
    ? text.split(WORKSTREAM_SENTENCE).join(' '.repeat(WORKSTREAM_SENTENCE.length))
    : text;
  return replaceComments(
    prose
      .replace(INLINE_CODE_RE, fill(CODE))
      .replace(/https?:\/\/[^\s<>\uE000]*[^\s<>.,;:!?"'”’)\]*_\uE000]/g, fill(CODE))
      .replace(/\]\((?:[^()]|\([^()]*\))*\)/g, (match) => `]${HIDDEN.repeat(match.length - 1)}`)
      // A name has two characters or more. A name with an uppercase letter has three more
      // lowercase letters or more, so that `R&D;` and `Q&As;` are text.
      .replace(/&(?:#\d+|#[xX][\dA-Fa-f]+|[a-z][a-z\d]+|[A-Z][a-z]{3}[a-z\d]*);/g, fill(HIDDEN)),
    fill(' '),
  ).replace(/<\/?[A-Za-z][^<>]*>/g, fill(' '));
}

/** The words of masked text in which each group in parentheses is one `GROUP` character. */
function countMasked(text) {
  return text
    // `test(s)` adds no word. Another group in parentheses is one word.
    .replace(/(?<=[\p{L}\p{N}])\uE002/gu, '')
    .replace(/\uE002/g, ` ${GROUP} `)
    .replace(QUOTED_RE, GROUP)
    .replace(NUMBER_UNIT_RE, (match) => match.replace(/\s+/g, ''))
    .replace(/\bNo\.\s+(?=\d)/g, 'No.')
    .split(/\s+/)
    .filter((piece) => COUNTED_RE.test(piece)).length;
}

/** The number of words in a sentence, as section 8 of ASD-STE100 Issue 9 counts them. */
function countSteWords(sentence) {
  return countMasked(splitUnits(maskInline(sentence)).units[0].text);
}

/** True when the text before `end` ends a sentence: the last character, closing marks aside. */
function endsWithTerminator(text, start, end) {
  let i = end - 1;
  while (i >= start && /\s/.test(text[i])) i -= 1;
  while (i >= start && '"”*_'.includes(text[i])) i -= 1;
  return i >= start && '.!?'.includes(text[i]);
}

/**
 * Splits a block into the text outside parentheses and the content of each group. A unit holds
 * each group inside it as one `GROUP` character, so the units together are as long as the block.
 * `at` and `upto` give the block offsets of each character. A parent comes before its groups.
 */
function splitUnits(masked) {
  const closeOf = new Map();
  const parens = [];
  const stack = [];
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] === '(') stack.push(i);
    else if (masked[i] === ')' && stack.length) {
      const open = stack.pop();
      closeOf.set(open, i);
      parens.push(open, i);
    }
  }

  const spans = [[0, masked.length]];
  const units = [];
  // The loop reads the spans that it appends.
  for (let n = 0; n < spans.length; n += 1) {
    const [from, to] = spans[n];
    const chars = [];
    const at = [];
    const upto = [];
    const groupEnds = new Set();
    for (let i = from; i < to;) {
      const close = closeOf.get(i);
      at.push(i);
      if (close === undefined) {
        chars.push(masked[i]);
        i += 1;
      } else {
        if (endsWithTerminator(masked, i + 1, close)) groupEnds.add(chars.length);
        spans.push([i + 1, close]);
        chars.push(GROUP);
        i = close + 1;
      }
      upto.push(i);
    }
    units.push({ text: chars.join(''), at, upto, groupEnds });
  }
  return { units, parens };
}

/** The last quotation that starts before an offset. The quotations are in order and do not overlap. */
function lastQuoteFrom(quotes, offset) {
  let low = 0;
  let high = quotes.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (quotes[mid][0] <= offset) low = mid + 1;
    else high = mid;
  }
  return quotes[low - 1];
}

const CLOSING_MARKS = '"”\'’)*_';
const FOOTNOTE_MARK_RE = /\[\^[^\]\s[]+\]/y;

/** The end of the closing marks, link ends and footnote marks that follow a terminator. */
function skipClosing(text, from) {
  let end = from;
  for (;;) {
    FOOTNOTE_MARK_RE.lastIndex = end;
    if (CLOSING_MARKS.includes(text[end] || ' ')) {
      end += 1;
    } else if (text[end] === ']' && text[end + 1] === HIDDEN) {
      end += 1;
      while (text[end] === HIDDEN) end += 1;
    } else if (FOOTNOTE_MARK_RE.test(text)) {
      end = FOOTNOTE_MARK_RE.lastIndex;
    } else {
      return end;
    }
  }
}

/** The sentences of one unit, as `[first, last)` indexes in its text. */
function splitSentences(unit, quotes) {
  const { text, at, groupEnds } = unit;
  const ranges = [];
  let start = 0;
  const push = (end) => {
    const part = text.slice(start, end);
    const lead = part.length - part.trimStart().length;
    const body = part.trim();
    if (body) ranges.push([start + lead, start + lead + body.length]);
    start = end;
  };
  for (let i = 0; i < text.length; i += 1) {
    const closesGroup = groupEnds.has(i);
    if (!closesGroup && !'.!?…'.includes(text[i])) continue;
    const end = skipClosing(text, i + 1);
    if (end >= text.length || !/\s/.test(text[end])) continue;
    // A terminator inside a quotation ends a sentence only where the quotation ends.
    const quote = lastQuoteFrom(quotes, at[i] - 1);
    if (quote && at[i] < quote[1] - 1 && quote[1] > at[end]) continue;
    const word = text.slice(Math.max(0, i - 7), i + 1);
    if (/(?:^|[^\p{L}])(?:e\.g|i\.e|vs|approx)\.$/iu.test(word)) continue;
    const rest = text.slice(end).trimStart();
    if (/(?:^|[^\p{L}])No\.$/u.test(word) && /^\d/.test(rest)) continue;
    const ellipsis = text[i] === '…' || word.endsWith('...');
    if (ellipsis && !/^[“"‘'(*_[]*[\p{Lu}\p{N}\uE000]/u.test(rest)) continue;
    if (
      (closesGroup || /["”'’)]/.test(text.slice(i + 1, end)))
      && !/^[“"‘'(*_[]*[\p{Lu}\p{N}\uE000\uE002]/u.test(rest)
    ) continue;
    push(end);
  }
  push(text.length);
  return ranges;
}

/** The column after `text` that starts at `column`. A tab goes to the next multiple of 4. */
function columnAfter(text, column = 0) {
  let result = column;
  for (const ch of text) result += ch === '\t' ? 4 - (result % 4) : 1;
  return result;
}

/** Closes the items whose content is indented more than a line that is not their lazy line. */
function closeItems(items, indent) {
  while (indent < items[items.length - 1]) items.pop();
}

/** The content column of the innermost item that holds `column`, or 0. The columns are in order. */
function containerColumn(items, column) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (items[mid] <= column) low = mid + 1;
    else high = mid;
  }
  return items[low - 1] || 0;
}

/** Takes one line into the state of its containers. True when the line is code. */
function readContainers(state, line) {
  // Inside a fence, a `>` past the quote depth of the fence is code.
  const limit = state.fence ? state.depth : Infinity;
  let depth = 0;
  let start = 0;
  QUOTE_MARK_RE.lastIndex = 0;
  for (let match; depth < limit && (match = QUOTE_MARK_RE.exec(line)); depth += 1) {
    const items = state.stacks[depth] || [];
    const column = columnAfter(match[1]);
    // A `>` 4 columns beyond its container is code or paragraph text.
    if (column >= containerColumn(items, column) + 4) break;
    closeItems(items, column);
    start = QUOTE_MARK_RE.lastIndex;
  }

  const rest = line.slice(start);
  const space = /^\s*/.exec(rest)[0];
  const indent = columnAfter(space);
  const text = rest.slice(space.length);
  if (depth !== state.depth) {
    // A lazy line continues a quoted paragraph. It keeps the quote depth and its items.
    const inside = indent >= (state.stacks[depth]?.at(-1) || 0) + 4;
    if (depth < state.depth && state.paragraph && text && (inside || !startsBlock(text))) return false;
    state.paragraph = false;
    state.fence = null;
    state.depth = depth;
    // A deeper quote starts with no items. The stacks of the quotes around it stay.
    state.stacks.length = Math.min(state.stacks.length, depth + 1);
    while (state.stacks.length <= depth) state.stacks.push([]);
  }

  let items = state.stacks[depth];
  if (state.fence) {
    const { marks, column } = state.fence;
    // A list item ends at a line that is indented less than its content, and its fence with it.
    if (!text || indent >= column) {
      const close = /^(`{3,}|~{3,})\s*$/.exec(text);
      if (close && indent < column + 4 && close[1][0] === marks[0] && close[1].length >= marks.length) state.fence = null;
      return true;
    }
    state.fence = null;
  }
  if (!text) {
    state.paragraph = false;
    return false;
  }

  if (!state.paragraph || startsBlock(text)) closeItems(items, indent);
  if (indent >= (items.at(-1) || 0) + 4) return !state.paragraph;
  if (THEMATIC_BREAK_RE.test(text.trim())) {
    state.paragraph = false;
    return false;
  }

  // The markers of one line: footnotes, list items and, after one of these, blockquotes.
  let at = 0;
  let column = indent;
  for (;;) {
    FOOTNOTE_DEF_RE.lastIndex = at;
    LIST_MARKER_RE.lastIndex = at;
    QUOTE_MARK_RE.lastIndex = at;
    let match;
    if ((match = FOOTNOTE_DEF_RE.exec(text))) {
      // What follows the label is measured from the content column of the definition.
      column += 4;
      items.push(column);
    } else if ((match = LIST_MARKER_RE.exec(text))) {
      const marker = match[0].trimEnd();
      const padding = match[0].length - marker.length;
      // With no text, or with more than 4 spaces before it, the content starts after one space.
      const more = at + match[0].length < text.length;
      column = columnAfter(padding >= 1 && padding <= 4 && more ? match[0] : `${marker} `, column);
      items.push(column);
    } else if (at && (match = QUOTE_MARK_RE.exec(text))) {
      state.depth += 1;
      items = [];
      state.stacks.push(items);
      column = 0;
    } else {
      break;
    }
    at += match[0].length;
  }

  const content = text.slice(at);
  const opening = /^(`{3,}|~{3,})(.*)$/.exec(content);
  if (opening && !(opening[1][0] === '`' && opening[2].includes('`'))) {
    state.fence = { marks: opening[1], column: items.at(-1) || 0 };
    state.paragraph = false;
    return true;
  }
  // A comment alone does not open or close a paragraph.
  if (!content.startsWith('<!--')) state.paragraph = Boolean(content) && !/^(?:#{1,6}(?:\s|$)|\|)/.test(content);
  return false;
}

/**
 * Reads the prose blocks of a document. A block is a paragraph, a list item or a heading,
 * and a sentence does not continue after the end of its block.
 */
function readBlocks(lines, startIndex) {
  const blocks = [];
  const ignoredLines = new Set();
  const bareIgnores = [];
  // For each line: the first line at or after it that ends a comment, and the first blank one.
  const nextClose = new Array(lines.length + 1).fill(Infinity);
  const nextBlank = new Array(lines.length + 1).fill(Infinity);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    nextClose[i] = lines[i].includes('-->') ? i : nextClose[i + 1];
    nextBlank[i] = lines[i].trim() ? nextBlank[i + 1] : i;
  }
  let current = null;
  let inComment = false;
  let ignoreNext = false;
  // The containers of one quote depth: the content columns of the open list items and footnotes.
  const state = { depth: 0, stacks: [[]], paragraph: false, fence: null };

  const flush = () => {
    current = null;
  };
  const open = (kind, quoted) => {
    current = { kind, quoted, parts: [], ignored: ignoreNext };
    ignoreNext = false;
    blocks.push(current);
  };

  for (let i = startIndex; i < lines.length; i += 1) {
    const lineNo = i + 1;
    let line = lines[i];
    if (inComment) {
      const end = line.indexOf('-->');
      if (end < 0) {
        flush();
        continue;
      }
      line = `${' '.repeat(end + 3)}${line.slice(end + 3)}`;
      if (line.trim()) state.paragraph = true;
      inComment = false;
    } else if (readContainers(state, line)) {
      flush();
      ignoreNext = false;
      continue;
    }

    const codeMasked = line.replace(INLINE_CODE_RE, fill(CODE));
    const uncommented = replaceComments(codeMasked, fill(' '));
    const commentStart = uncommented.indexOf('<!--');
    if (commentStart >= 0) {
      // A comment that starts a line can hold blank lines. One after other text cannot.
      // A comment that does not close in that range is plain text.
      const startsLine = /^\s*(?:>\s?)*(?:(?:[-*+]|\d+[.)])\s+)?$/.test(uncommented.slice(0, commentStart));
      const close = nextClose[i + 1];
      if (close !== Infinity && (startsLine || close < nextBlank[i + 1])) {
        line = line.slice(0, commentStart);
        inComment = true;
      }
    }

    const quoteMarker = /^\s*(?:>\s?)+/.exec(line);
    const body = quoteMarker ? line.slice(quoteMarker[0].length) : line;
    const trimmed = body.trim();
    // A line that is one `@` token is an include. Punctuation at its end makes it wrapped prose.
    if (!trimmed || /^@\S*[^\s;,.:!?]$/.test(trimmed) || TAG_LINE_RE.test(trimmed)) {
      flush();
      continue;
    }
    if (trimmed.startsWith('|')) {
      flush();
      ignoreNext = false;
      continue;
    }
    if (THEMATIC_BREAK_RE.test(trimmed)) {
      flush();
      continue;
    }

    const visible = line.replace(INLINE_CODE_RE, fill(CODE));
    const ignore = findSteIgnore(visible);
    const alone = !replaceComments(visible, () => '')
      .replace(/^\s*(?:>\s?)*(?:(?:[-*+]|\d+[.)])(?:\s+|$))?/, '')
      .trim();
    if (ignore) {
      const tracked = Boolean(ignore.reason);
      if (!tracked) bareIgnores.push({ line: lineNo, text: lines[i].trim() });
      if (alone) {
        flush();
        if (tracked) ignoreNext = true;
        continue;
      }
      ignoredLines.add(lineNo);
    } else if (alone && visible.includes('<!--')) {
      flush();
      continue;
    }

    if (/^#{1,6}(?:\s|$)/.test(trimmed)) {
      flush();
      open('heading', Boolean(quoteMarker));
      current.parts.push({ line: lineNo, text: trimmed.replace(/^#+\s*/, '') });
      flush();
      continue;
    }
    const marker = /^(?:[-*+]|\d+[.)])(?:\s+|$)/.exec(trimmed);
    if (marker) {
      flush();
      open('item', Boolean(quoteMarker));
    } else if (!current || (quoteMarker && !current.quoted)) {
      open('prose', Boolean(quoteMarker));
    }
    const text = trimmed.slice(marker ? marker[0].length : 0).replace(/\\$/, '').trim();
    current.parts.push({ line: lineNo, text });
    if (/(?: {2}|\\)$/.test(lines[i])) flush();
  }

  return { blocks, ignoredLines, bareIgnores };
}

/** A list item sentence that starts with a command verb is a procedural instruction (rule 5.1). */
function isProcedural(sentence) {
  return PROCEDURAL_RE.test(sentence.replace(/^(?:\[[ xX]?\]|[\s*_"“])+/, ''));
}

/** The findings of one block. A finding counts only when its sentence is checked. */
function lintBlock(block, { onlyLines, ignoredLines, maxWords, report }) {
  let raw = '';
  const starts = [];
  for (const part of block.parts) {
    if (raw) raw += ' ';
    starts.push({ offset: raw.length, line: part.line });
    raw += part.text;
  }
  const masked = maskInline(raw);
  const quotes = [...masked.matchAll(QUOTED_RE)].map((m) => [m.index, m.index + m[0].length]);
  const isQuoted = (at) => {
    const quote = lastQuoteFrom(quotes, at);
    return Boolean(quote) && at < quote[1];
  };
  // The index of the part, thus of the source line, that holds an offset.
  const partAt = (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (starts[mid].offset <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  };
  const lineAt = (offset) => starts[partAt(offset)].line;
  // Running totals answer "does a line of this sentence count" without a walk over the lines.
  const counter = (lines) => {
    const totals = [0];
    for (const { line } of starts) totals.push(totals[totals.length - 1] + (lines.has(line) ? 1 : 0));
    return (from, to) => totals[partAt(to - 1) + 1] > totals[partAt(from)];
  };
  const hasIgnoredLine = counter(ignoredLines);
  const hasCheckedLine = onlyLines ? counter(onlyLines) : () => true;

  const { units, parens } = splitUnits(masked);
  const sentences = [];
  // The units come parents first, so a group in an ignored sentence is already marked.
  const ignored = new Uint8Array(masked.length);
  const owner = new Int32Array(masked.length).fill(-1);
  for (const unit of units) {
    for (const [first, last] of splitSentences(unit, quotes)) {
      const from = unit.at[first];
      const to = unit.upto[last - 1];
      if (ignored[from] && ignored[to - 1]) continue;
      if (block.ignored || hasIgnoredLine(from, to)) {
        ignored.fill(1, from, to);
        continue;
      }
      if (!hasCheckedLine(from, to)) continue;
      for (let i = first; i < last; i += 1) {
        owner[unit.at[i]] = sentences.length;
        // The parentheses of a group belong to the sentence around it.
        owner[unit.upto[i] - 1] = sentences.length;
      }
      sentences.push({ from, to, outer: unit === units[0], text: unit.text.slice(first, last) });
    }
  }

  // The rules read the whole block once. A parenthesis of a pair is a unit boundary.
  const chars = masked.split('');
  for (const at of parens) chars[at] = GROUP;
  const scanText = chars.join('');
  const scan = (re, rule, suggestion, { skipQuoted = false, text = scanText } = {}) => {
    for (const match of text.matchAll(re)) {
      const at = match.index;
      if (owner[at] < 0 || (skipQuoted && isQuoted(at))) continue;
      report(lineAt(at), rule, raw.slice(at, at + match[0].length), suggestion);
    }
  };
  scan(CONTRACTION_RE, 'ste/no-contraction', 'Use the full uncontracted form', {
    skipQuoted: true,
    text: scanText.replace(/[‘’]/g, "'"),
  });
  scan(SEMICOLON_RE, 'ste/no-semicolon', 'Write two sentences, or join them with a conjunction', {
    skipQuoted: true,
  });
  for (const entry of LATIN_ABBREV_RULES) scan(entry.re, 'ste/no-latin-abbrev', entry.suggestion);
  scan(PROSE_ARROW_RE, 'ste/no-prose-arrow', 'Replace arrow shorthand with explicit words');
  for (const entry of UNAPPROVED_PHRASES) scan(entry.re, 'ste/unapproved-word', entry.suggestion);

  if (block.kind === 'heading') return;
  const procedural = block.kind === 'item' && !/^[\s*_[\]]*Note\b/.test(masked);
  for (const sentence of sentences) {
    const words = countMasked(sentence.text);
    const excerpt = () => raw.slice(sentence.from, Math.min(sentence.to, sentence.from + 80));
    const line = lineAt(sentence.from);
    if (words > maxWords) {
      report(
        line,
        'ste/sentence-length',
        `${words} words (max ${maxWords}): ${excerpt()}`,
        `Split into sentences of at most ${maxWords} words`,
      );
    } else if (words > MAX_PROCEDURAL_WORDS && procedural && sentence.outer && isProcedural(sentence.text)) {
      report(
        line,
        'ste/sentence-length-procedural',
        `${words} words (max ${MAX_PROCEDURAL_WORDS}): ${excerpt()}`,
        `An instruction has at most ${MAX_PROCEDURAL_WORDS} words`,
      );
    }
  }
}

function lintMarkdownContent(relPath, content, options = {}) {
  const file = relPath;
  const onlyLines = options.onlyLines || null;
  const maxWords = options.maxSentenceWords || MAX_SENTENCE_WORDS;
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  let startIndex = 0;
  const fm = locateFrontmatterFence(normalized);
  if (fm && fm.closed) {
    startIndex = normalized.slice(0, fm.closingFenceEnd).split('\n').length;
  }

  const violations = [];
  const report = (line, rule, text, suggestion) => {
    violations.push({ file, line, rule, severity: SEVERITY[rule], text, suggestion });
  };

  const { blocks, ignoredLines, bareIgnores } = readBlocks(lines, startIndex);
  for (const ignore of bareIgnores) {
    if (onlyLines && !onlyLines.has(ignore.line)) continue;
    report(ignore.line, 'ste/untracked-ignore', ignore.text, 'Add a non-empty reason: <!-- ste-ignore: reason -->');
  }
  for (const block of blocks) lintBlock(block, { onlyLines, ignoredLines, maxWords, report });

  return violations.sort((a, b) => a.line - b.line);
}

function lintFile(root, relPath, options = {}) {
  const absPath = path.resolve(root, relPath);
  const content = fs.readFileSync(absPath, 'utf8');
  return lintMarkdownContent(relPath, content, options);
}

const GIT_ESCAPES = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };

/** A path as Git writes it in a diff header. Git quotes a name that holds a special character. */
function decodeGitPath(written) {
  if (!written.startsWith('"') || !written.endsWith('"')) return written;
  // An octal escape is one byte of a UTF-8 sequence.
  const bytes = [...written.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)].map(([, octal, escaped, plain]) => {
    if (octal) return Buffer.from([parseInt(octal, 8)]);
    return Buffer.from(plain ?? GIT_ESCAPES[escaped] ?? escaped, 'utf8');
  });
  return Buffer.concat(bytes).toString('utf8');
}

function parseDiffAddedLines(diffText) {
  const result = new Map();
  // A lone CR is part of its line, so that it cannot start a header.
  const lines = diffText.split('\n').map((line) => line.replace(/\r$/, ''));
  let currentFile = null;
  // Only the text before the first hunk of a file holds headers. An added line can look like one.
  let inHeader = false;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      currentFile = null;
      continue;
    }
    if (inHeader && line.startsWith('+++ ')) {
      // Git adds a tab after a path that has a space.
      const name = decodeGitPath(line.slice(4).replace(/\t$/, ''));
      // The path stays as Git gives it: a backslash is part of a name, not a separator.
      currentFile = name.startsWith('b/') ? name.slice(2) : null;
      // The decoded name of such a file does not open it, and it would pass as a deleted file.
      if (currentFile?.includes('\uFFFD')) {
        throw new ExitError(2, `lint-ste: the name of a changed file is not valid UTF-8: ${currentFile}`);
      }
      if (currentFile && !result.has(currentFile)) result.set(currentFile, new Set());
      continue;
    }
    if (line.startsWith('@@ ')) inHeader = false;
    if (currentFile && line.startsWith('@@ ')) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      const set = result.get(currentFile);
      for (let n = 0; n < count; n += 1) {
        set.add(start + n);
      }
    }
  }

  return result;
}

function resolveGitDiff(root, baseRef) {
  const candidates = [baseRef];
  if (!baseRef.startsWith('origin/')) candidates.push(`origin/${baseRef}`);
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

  const git = (args) =>
    cp.execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv,
      maxBuffer: GIT_MAX_BUFFER,
    });

  const found = candidates.find((candidate) => {
    try {
      git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${candidate}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  });
  if (!found) throw new ExitError(2, `lint-ste: cannot read the base ref "${baseRef}"`);

  // The options keep the diff text in one form, whatever the Git config of the user holds.
  try {
    return git([
      '-c',
      'core.quotepath=false',
      'diff',
      '--no-ext-diff',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--find-renames',
      // A file that Git reads as binary has no lines in the diff without `--text`.
      '--text',
      '--unified=0',
      // `T`: a symbolic link that became a file.
      '--diff-filter=AMRT',
      `${found}...HEAD`,
      '--',
      '*.md',
    ]);
  } catch (error) {
    const detail = String(error.stderr || error.message).trim().split('\n')[0];
    throw new ExitError(2, `lint-ste: git diff against "${found}" failed: ${detail}`);
  }
}

function walkMarkdown(root, dir, acc, depth = 0) {
  if (depth > MAX_WALK_DEPTH) return acc;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    throw new ExitError(2, `lint-ste: cannot read ${dir}: ${error.code || error.message}`);
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = toPosix(path.relative(root, full));
    if (entry.isDirectory()) {
      if (!EXCLUDED_PREFIXES.some((p) => `${rel}/`.startsWith(p))) {
        walkMarkdown(root, full, acc, depth + 1);
      }
    } else if (entry.isFile() && isEligibleMarkdownPath(rel)) {
      acc.push(rel);
    }
  }
  return acc;
}

function collectCommandFiles(root) {
  const cmdDir = path.join(root, 'commands', 'gsd');
  if (!fs.existsSync(cmdDir)) return [];
  return fs
    .readdirSync(cmdDir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => `commands/gsd/${f}`);
}

function parseArgs(argv) {
  const opts = {
    json: false,
    all: false,
    base: process.env.GITHUB_BASE_REF || '',
    root: path.resolve(__dirname, '..'),
    files: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') continue;
    if (arg === '--json') opts.json = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--base') {
      if (!argv[i + 1]) throw new ExitError(2, 'lint-ste: --base requires a ref');
      opts.base = argv[++i];
    } else if (arg === '--root') {
      if (!argv[i + 1]) throw new ExitError(2, 'lint-ste: --root requires a directory');
      opts.root = path.resolve(argv[++i]);
    } else if (arg.startsWith('-')) {
      throw new ExitError(2, `lint-ste: unknown option ${arg}`);
    } else {
      opts.files.push(arg);
    }
  }

  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const violations = [];
  let filesChecked = 0;

  if (opts.files.length > 0) {
    for (const fileArg of opts.files) {
      const rel = toPosix(path.isAbsolute(fileArg) ? path.relative(opts.root, fileArg) : fileArg);
      filesChecked += 1;
      violations.push(...lintFile(opts.root, rel));
    }
  } else if (opts.all) {
    const allFiles = walkMarkdown(opts.root, opts.root, []).sort();
    // A check of no files would pass.
    if (allFiles.length === 0) {
      throw new ExitError(2, `lint-ste: no Markdown file to check in ${opts.root}`);
    }
    for (const rel of allFiles) {
      filesChecked += 1;
      violations.push(...lintFile(opts.root, rel));
    }
  } else {
    const cmdFiles = collectCommandFiles(opts.root);
    // A check of no files would pass.
    if (cmdFiles.length === 0) {
      throw new ExitError(2, `lint-ste: no command file in ${path.join(opts.root, 'commands', 'gsd')}`);
    }
    const cmdSet = new Set(cmdFiles);
    for (const rel of cmdFiles) {
      filesChecked += 1;
      violations.push(...lintFile(opts.root, rel));
    }
    if (opts.base) {
      const diffText = resolveGitDiff(opts.root, opts.base);
      const addedByFile = parseDiffAddedLines(diffText);
      for (const [rel, onlyLines] of addedByFile) {
        if (cmdSet.has(rel) || !isEligibleMarkdownPath(rel)) continue;
        const absPath = path.resolve(opts.root, rel);
        if (!fs.existsSync(absPath)) continue;
        filesChecked += 1;
        violations.push(...lintFile(opts.root, rel, { onlyLines }));
      }
    }
  }

  const errors = violations.filter((v) => v.severity === 'error').length;
  const ok = errors === 0;
  const printFindings = () => {
    for (const v of violations) {
      const mark = v.severity === 'warning' ? 'WARN ' : '';
      process.stderr.write(`  ${mark}${v.file}:${v.line}: [${v.rule}] ${v.text} -> ${v.suggestion}\n`);
    }
    process.stderr.write('\n');
  };
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok, standard: STANDARD_CITATION, filesChecked, violations }, null, 2)}\n`);
  } else if (violations.length === 0) {
    process.stdout.write(`ok lint-ste: ${filesChecked} file(s) checked, 0 violations (${STANDARD_CITATION})\n`);
  } else if (ok) {
    printFindings();
    process.stdout.write(
      `ok lint-ste: ${filesChecked} file(s) checked, 0 errors, ${violations.length} warning(s) (${STANDARD_CITATION})\n`,
    );
  } else {
    process.stderr.write(`\nERROR lint-ste: ${errors} violation(s) (${STANDARD_CITATION})\n\n`);
    printFindings();
  }

  if (!ok) throw new ExitError(1);
  return 0;
}

if (require.main === module) runMain(main);

module.exports = {
  MAX_SENTENCE_WORDS,
  MAX_PROCEDURAL_WORDS,
  STANDARD_CITATION,
  countSteWords,
  lintMarkdownContent,
  lintFile,
  parseDiffAddedLines,
  isEligibleMarkdownPath,
};

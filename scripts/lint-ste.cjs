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

const STE_IGNORE_RE = /<!--\s*ste-ignore(?:\s*:(.*?))?\s*-->/i;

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
const INLINE_CODE_RE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
const QUOTED_RE = /(?<![\p{L}\p{N}_])"[^"]*"(?![\p{L}\p{N}_])|“[^“”]*”/gu;
const NUMBER_UNIT_RE =
  /(?<![\p{L}\p{N}])\d[\d.,]*\s+(?:(?:B|KB|MB|GB|TB|KiB|MiB|GiB|bytes?|ms|s|sec|min|h|seconds?|minutes?|hours?|days?|weeks?|months?|years?|percent|degrees\s+Celsius)(?![\p{L}\p{N}])|%|°C)/gu;

const fill = (ch) => (match) => ch.repeat(match.length);

function maskInline(text) {
  const prose = WORKSTREAM_SENTENCE
    ? text.split(WORKSTREAM_SENTENCE).join(' '.repeat(WORKSTREAM_SENTENCE.length))
    : text;
  return prose
    .replace(INLINE_CODE_RE, fill(CODE))
    .replace(/https?:\/\/[^\s<>\uE000]*[^\s<>.,;:!?"'”’)\]*_\uE000]/g, fill(CODE))
    .replace(/\]\((?:[^()]|\([^()]*\))*\)/g, (match) => `]${HIDDEN.repeat(match.length - 1)}`)
    .replace(/&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gi, fill(HIDDEN))
    .replace(/<!--[\s\S]*?-->/g, fill(' '))
    .replace(/<\/?[A-Za-z][^<>]*>/g, fill(' '));
}

/** The number of words in a sentence, as section 8 of ASD-STE100 Issue 9 counts them. */
function countSteWords(sentence) {
  let text = maskInline(sentence);
  let before;
  do {
    before = text;
    // `test(s)` adds no word. Another group in parentheses is one word.
    text = text.replace(/(?<=[\p{L}\p{N}])\([^()]*\)/gu, '').replace(/\([^()]*\)/g, ` ${GROUP} `);
  } while (text !== before);
  return text
    .replace(QUOTED_RE, GROUP)
    .replace(NUMBER_UNIT_RE, (match) => match.replace(/\s+/g, ''))
    .replace(/\bNo\.\s+(?=\d)/g, 'No.')
    .split(/\s+/)
    .filter((piece) => COUNTED_RE.test(piece)).length;
}

/** Splits a block into the text outside parentheses and the content of each group, innermost first. */
function splitUnits(masked) {
  const inner = [];
  const groupEnds = new Set();
  let outer = masked;
  let before;
  do {
    before = outer;
    outer = outer.replace(/\(([^()]*)\)/g, (match, content, offset) => {
      inner.push({ start: offset + 1, text: content });
      if (/[.!?]["”*_]*\s*$/.test(content)) groupEnds.add(offset + match.length - 1);
      return GROUP.repeat(match.length);
    });
  } while (outer !== before);
  return { units: [{ start: 0, text: outer, outer: true }, ...inner], groupEnds };
}

/** The sentences of one unit, as `[start, end)` offsets in the block. */
function splitSentences(unit, quotes, groupEnds) {
  const { text } = unit;
  const ranges = [];
  let start = 0;
  const push = (end) => {
    const part = text.slice(start, end);
    const lead = part.length - part.trimStart().length;
    const body = part.trim();
    if (body) ranges.push([unit.start + start + lead, unit.start + start + lead + body.length]);
    start = end;
  };
  for (let i = 0; i < text.length; i += 1) {
    const closesGroup = text[i] === GROUP && groupEnds.has(unit.start + i);
    if (!closesGroup && !'.!?'.includes(text[i])) continue;
    let end = i + 1;
    while (end < text.length && '"”)*_'.includes(text[end])) end += 1;
    if (end >= text.length || !/\s/.test(text[end])) continue;
    const at = unit.start + i;
    if (quotes.some(([from, to]) => from < at && at < to - 1 && to > unit.start + end)) continue;
    const word = text.slice(Math.max(0, i - 4), i + 1);
    if (/(?:^|[^\p{L}])(?:e\.g|i\.e|vs)\.$/iu.test(word)) continue;
    const rest = text.slice(end).trimStart();
    if (/(?:^|[^\p{L}])No\.$/u.test(word) && /^\d/.test(rest)) continue;
    if (
      (closesGroup || /["”)]/.test(text.slice(i + 1, end)))
      && !/^[“"(*_[]*[\p{Lu}\p{N}\uE000\uE002]/u.test(rest)
    ) continue;
    push(end);
  }
  push(text.length);
  return ranges;
}

/**
 * Reads the prose blocks of a document. A block is a paragraph, a list item or a heading,
 * and a sentence does not continue after the end of its block.
 */
function readBlocks(lines, startIndex) {
  const blocks = [];
  const ignoredLines = new Set();
  const bareIgnores = [];
  const lastCommentEnd = lines.reduce((last, line, i) => (line.includes('-->') ? i : last), -1);
  let current = null;
  let fenceChar = null;
  let inComment = false;
  let ignoreNext = false;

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
      inComment = false;
    } else {
      const fence = /^(`{3,}|~{3,})/.exec(line.trim());
      if (fence) {
        if (!fenceChar) fenceChar = fence[1][0];
        else if (fenceChar === fence[1][0]) fenceChar = null;
        flush();
        ignoreNext = false;
        continue;
      }
      if (fenceChar) continue;
    }

    const codeMasked = line.replace(INLINE_CODE_RE, fill(CODE));
    const commentStart = codeMasked.replace(/<!--[\s\S]*?-->/g, fill(' ')).indexOf('<!--');
    // A comment that is never closed is plain text.
    if (commentStart >= 0 && i < lastCommentEnd) {
      line = line.slice(0, commentStart);
      inComment = true;
    }

    const quoteMarker = /^\s*(?:>\s?)+/.exec(line);
    const body = quoteMarker ? line.slice(quoteMarker[0].length) : line;
    const trimmed = body.trim();
    if (!trimmed || /^@\S/.test(trimmed) || /^<\/?[\w-]+(?:\s+[^>]*)?\/?>$/.test(trimmed)) {
      flush();
      continue;
    }
    if (trimmed.startsWith('|')) {
      flush();
      ignoreNext = false;
      continue;
    }
    if (/^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|=+)$/.test(trimmed)) {
      flush();
      continue;
    }

    const visible = line.replace(INLINE_CODE_RE, fill(CODE));
    const ignore = STE_IGNORE_RE.exec(visible);
    const alone = !visible
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/^\s*(?:>\s?)*(?:(?:[-*+]|\d+[.)])(?:\s+|$))?/, '')
      .trim();
    if (ignore) {
      const tracked = Boolean((ignore[1] || '').trim());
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
  const isQuoted = (at) => quotes.some(([from, to]) => from <= at && at < to);
  const lineAt = (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (starts[mid].offset <= offset) low = mid;
      else high = mid - 1;
    }
    return starts[low].line;
  };

  const { units, groupEnds } = splitUnits(masked);
  const sentences = [];
  const ignoredRanges = [];
  for (const unit of units) {
    for (const [from, to] of splitSentences(unit, quotes, groupEnds)) {
      const sourceLines = [];
      for (let line = lineAt(from); line <= lineAt(to - 1); line += 1) sourceLines.push(line);
      if (
        block.ignored
        || sourceLines.some((line) => ignoredLines.has(line))
        || ignoredRanges.some(([a, b]) => a <= from && to <= b)
      ) {
        ignoredRanges.push([from, to]);
        continue;
      }
      if (onlyLines && !sourceLines.some((line) => onlyLines.has(line))) continue;
      sentences.push({ from, to, outer: unit.outer, text: unit.text.slice(from - unit.start, to - unit.start) });
    }
  }

  const scan = (re, rule, suggestion, { skipQuoted = false, normalize = (text) => text } = {}) => {
    for (const sentence of sentences) {
      for (const match of normalize(sentence.text).matchAll(re)) {
        const at = sentence.from + match.index;
        if (skipQuoted && isQuoted(at)) continue;
        report(lineAt(at), rule, raw.slice(at, at + match[0].length), suggestion);
      }
    }
  };
  scan(CONTRACTION_RE, 'ste/no-contraction', 'Use the full uncontracted form', {
    skipQuoted: true,
    normalize: (text) => text.replace(/[‘’]/g, "'"),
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
    const source = raw.slice(sentence.from, sentence.to);
    const words = countSteWords(source);
    const line = lineAt(sentence.from);
    if (words > maxWords) {
      report(
        line,
        'ste/sentence-length',
        `${words} words (max ${maxWords}): ${source.slice(0, 80)}`,
        `Split into sentences of at most ${maxWords} words`,
      );
    } else if (words > MAX_PROCEDURAL_WORDS && procedural && sentence.outer && isProcedural(sentence.text)) {
      report(
        line,
        'ste/sentence-length-procedural',
        `${words} words (max ${MAX_PROCEDURAL_WORDS}): ${source.slice(0, 80)}`,
        `An instruction has at most ${MAX_PROCEDURAL_WORDS} words`,
      );
    }
  }
}

function lintMarkdownContent(relPath, content, options = {}) {
  const file = toPosix(relPath);
  const onlyLines = options.onlyLines || null;
  const maxWords = options.maxSentenceWords || MAX_SENTENCE_WORDS;
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  let startIndex = 0;
  const fm = locateFrontmatterFence(normalized);
  if (fm && fm.closed) {
    startIndex = normalized.slice(0, fm.closingFenceEnd + 1).split('\n').length;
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

function parseDiffAddedLines(diffText) {
  const result = new Map();
  const lines = diffText.replace(/\r\n?/g, '\n').split('\n');
  let currentFile = null;

  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      // Git adds a tab after a path that has a space.
      currentFile = toPosix(line.slice(6).replace(/\t$/, ''));
      if (!result.has(currentFile)) result.set(currentFile, new Set());
      continue;
    }
    if (line.startsWith('+++ /dev/null')) {
      currentFile = null;
      continue;
    }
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
      '--unified=0',
      '--diff-filter=AMR',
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
  } catch {
    return acc;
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
    for (const rel of allFiles) {
      filesChecked += 1;
      violations.push(...lintFile(opts.root, rel));
    }
  } else {
    const cmdFiles = collectCommandFiles(opts.root);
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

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
 * is set. Exit 0 = clean, 1 = violations, 2 = usage error.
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
const MAX_WALK_DEPTH = 12;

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
  { re: /\bamongst\b/gi, suggestion: 'among' },
  { re: /\bin order to\b/gi, suggestion: 'to' },
  { re: /\bprior to\b/gi, suggestion: 'before' },
  { re: /\bsubsequent to\b/gi, suggestion: 'after' },
  { re: /\bin the event that\b/gi, suggestion: 'if' },
  { re: /\bdue to the fact that\b/gi, suggestion: 'because' },
  { re: /\bat this point in time\b/gi, suggestion: 'now' },
  { re: /\b(?:has the ability to|is able to)\b/gi, suggestion: 'can' },
  { re: /\bstraight to\b/gi, suggestion: 'directly to' },
  { re: /\b(?:deep-dive|deep dive)\b/gi, suggestion: 'detailed analysis' },
  { re: /\b(?:out of the box|out-of-the-box)\b/gi, suggestion: 'by default' },
  { re: /\bsanity check\b/gi, suggestion: 'verification check' },
  { re: /\bgotcha\b/gi, suggestion: 'pitfall or constraint' },
  { re: /\bheads-up\b/gi, suggestion: 'notice' },
  { re: /\bautomagically\b/gi, suggestion: 'automatically' },
  { re: /\bfootgun\b/gi, suggestion: 'hazard' },
  { re: /\bunder the hood\b/gi, suggestion: 'internally' },
  { re: /\b(?:tl;dr|tldr)\b/gi, suggestion: 'summary' },
  { re: /\bfyi\b/gi, suggestion: 'note' },
  { re: /\basap\b/gi, suggestion: 'immediately' },
  { re: /\bstays lean\b/gi, suggestion: 'remains concise' },
  { re: /\bbang for the buck\b/gi, suggestion: 'value' },
  { re: /\bbulletproof\b/gi, suggestion: 'reliable' },
  { re: /\bsilver bullet\b/gi, suggestion: 'universal solution' },
  { re: /\blow-hanging fruit\b/gi, suggestion: 'simple improvement' },
  { re: /\byak shave\b/gi, suggestion: 'unrelated prerequisite' },
  { re: /\bbikeshed\b/gi, suggestion: 'debate minor details' },
];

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

function stripProseNoise(line) {
  return line
    .replace(/`[^`]*`/g, 'CODE')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'URL')
    .replace(/<[^>]+>/g, ' ');
}

function cleanSentenceCheckText(prose) {
  return prose
    .replace(/^\s*(?:>\s*)?(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .trim();
}

function splitSentences(text) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if ((ch === '.' || ch === '!' || ch === '?') && i + 1 < text.length && /\s/.test(text[i + 1])) {
      parts.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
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
  let fenceChar = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    const trimmed = line.trim();

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!fenceChar) fenceChar = ch;
      else if (fenceChar === ch) fenceChar = null;
      continue;
    }
    if (fenceChar || i < startIndex) continue;
    if (onlyLines && !onlyLines.has(lineNo)) continue;
    if (!trimmed || /^\s*\|/.test(line) || /^[-*_]{3,}$/.test(trimmed)) continue;
    if (/^<\/?[a-zA-Z0-9_-]+(?:\s+[^>]*)?>$/.test(trimmed)) continue;

    const ignoreMatch = STE_IGNORE_RE.exec(line);
    if (ignoreMatch) {
      const reason = (ignoreMatch[1] || '').trim();
      if (reason.length > 0) continue;
      violations.push({
        file,
        line: lineNo,
        rule: 'ste/untracked-ignore',
        text: trimmed,
        suggestion: 'Add a non-empty reason: <!-- ste-ignore: reason -->',
      });
      continue;
    }

    if (WORKSTREAM_SENTENCE && line.includes(WORKSTREAM_SENTENCE)) continue;

    const prose = stripProseNoise(line);

    CONTRACTION_RE.lastIndex = 0;
    let match;
    while ((match = CONTRACTION_RE.exec(prose)) !== null) {
      violations.push({
        file,
        line: lineNo,
        rule: 'ste/no-contraction',
        text: match[0],
        suggestion: 'Use the full uncontracted form',
      });
    }

    for (const entry of LATIN_ABBREV_RULES) {
      entry.re.lastIndex = 0;
      while ((match = entry.re.exec(prose)) !== null) {
        violations.push({
          file,
          line: lineNo,
          rule: 'ste/no-latin-abbrev',
          text: match[0],
          suggestion: entry.suggestion,
        });
      }
    }

    PROSE_ARROW_RE.lastIndex = 0;
    while ((match = PROSE_ARROW_RE.exec(prose)) !== null) {
      violations.push({
        file,
        line: lineNo,
        rule: 'ste/no-prose-arrow',
        text: match[0],
        suggestion: 'Replace arrow shorthand with explicit words',
      });
    }

    for (const entry of UNAPPROVED_PHRASES) {
      entry.re.lastIndex = 0;
      while ((match = entry.re.exec(prose)) !== null) {
        violations.push({
          file,
          line: lineNo,
          rule: 'ste/unapproved-word',
          text: match[0],
          suggestion: entry.suggestion,
        });
      }
    }

    const clean = cleanSentenceCheckText(prose);
    if (!clean || clean.startsWith('#')) continue;
    for (const sentence of splitSentences(clean)) {
      const words = sentence.trim().split(/\s+/).filter(Boolean);
      if (words.length > maxWords) {
        violations.push({
          file,
          line: lineNo,
          rule: 'ste/sentence-length',
          text: `${words.length} words (max ${maxWords}): ${sentence.trim().slice(0, 80)}`,
          suggestion: `Split into sentences of at most ${maxWords} words`,
        });
      }
    }
  }

  return violations;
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
      currentFile = toPosix(line.slice(6));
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

  for (const candidate of candidates) {
    try {
      return cp.execFileSync(
        'git',
        ['-c', 'core.quotepath=false', 'diff', '--unified=0', '--diff-filter=AM', `${candidate}...HEAD`, '--', '*.md'],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv },
      );
    } catch {
      // Try next candidate ref.
    }
  }
  return '';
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

  const ok = violations.length === 0;
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok, standard: STANDARD_CITATION, filesChecked, violations }, null, 2)}\n`);
  } else if (ok) {
    process.stdout.write(`ok lint-ste: ${filesChecked} file(s) checked, 0 violations (${STANDARD_CITATION})\n`);
  } else {
    process.stderr.write(`\nERROR lint-ste: ${violations.length} violation(s) (${STANDARD_CITATION})\n\n`);
    for (const v of violations) {
      process.stderr.write(`  ${v.file}:${v.line}: [${v.rule}] ${v.text} -> ${v.suggestion}\n`);
    }
    process.stderr.write('\n');
  }

  if (!ok) throw new ExitError(1);
  return 0;
}

if (require.main === module) runMain(main);

module.exports = {
  MAX_SENTENCE_WORDS,
  STANDARD_CITATION,
  lintMarkdownContent,
  lintFile,
  parseDiffAddedLines,
  isEligibleMarkdownPath,
};

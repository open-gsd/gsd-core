'use strict';

/**
 * Parsing seam for `/gsd-pr-branch`'s shipped shell, shared by
 * `tests/pr-branch-planning-filter.test.cjs`, `tests/git-base-branch.test.cjs`,
 * `tests/pr-branch-published-marker-*.test.cjs` and
 * `tests/pr-branch-matcher.property.process.test.cjs`. Besides the planning-path
 * filter it exports `extractDeclarationLines` (one-line declarations) and
 * `extractFunction` (a multi-line function) so tests run the shipped text, and
 * `runBashFile`, which runs a shipped recipe from a file. It also
 * exports `LOCALE_STRICT_TR`, the locale-strict `tr` stand-in for tests.
 *
 * The workflow (`gsd-core/workflows/pr-branch.md`) is the single source of
 * truth for which `.planning/` subdirectories are "transient" (excluded from
 * a PR branch in non-strict mode), for the "structural" regex that carves
 * out an exception even in that non-strict filter, AND for the
 * `create_pr_branch` cherry-pick/filter recipe itself. Rather than hardcoding
 * a second copy of that path list / regex / recipe here — which could
 * silently drift from the shipped workflow the moment any of them changes —
 * this module PARSES the workflow's own `TRANSIENT_DIRS="..."` and
 * `STRUCTURAL_RE="..."` shell declarations, and EXTRACTS its
 * `for HASH in $INCLUDED_COMMITS` cherry-pick loop, out of its markdown text.
 * The path/regex parsing mirrors, in JS, the same derivation the workflow's
 * shell performs on them; the loop extraction returns the shell body
 * verbatim so callers execute the actual shipped recipe rather than a
 * hand-copied mirror of it. If the workflow's declarations or recipe move,
 * get renamed, are duplicated, or go missing, this module throws rather than
 * silently falling back to a stale/guessed value — the workflow is the
 * single source of truth for behavior as well as for data.
 *
 * ## Known limits
 *
 * This is a targeted regex extraction of two specific `NAME="..."` shell
 * assignments, not a shell parser: it assumes each declaration appears
 * verbatim, unquoted-value-free (no embedded `"` — shell wouldn't allow that
 * unescaped inside a double-quoted assignment either), and on its own line.
 * It does not evaluate shell variable expansion, comments, or conditionals
 * around the declaration — only the literal assigned string.
 */

const fs = require('fs');
const path = require('path');
const { escapeRegex: escapeRe } = require('../../gsd-core/bin/lib/pattern.cjs');
const { normalizeEol } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { createTempDir, cleanup } = require('../helpers.cjs');
const { runHook } = require('./process-seam.cjs');
const { gitOrThrow, GIT_FIXTURE_TIMEOUT_MS } = require('./git-fixture.cjs');
const { isolatedEnv } = require('./isolated-env.cjs');
const { scrubGitLocationEnv } = require('../../gsd-core/bin/lib/read-only-git-env.cjs');
const { isolatedGitEnv } = require('../../scripts/lint-removed-but-needed.cjs');

// gitOrThrow alone inherits the developer's git config and a hook's GIT_DIR, so the fixture repos run under this env.
// HOME is the fixture, so no global config is read; GIT_CONFIG_GLOBAL stays unset because git on Windows cannot open os.devNull.
function gitChildEnv(home) {
  const base = scrubGitLocationEnv(isolatedGitEnv(home));
  delete base.GIT_CONFIG_GLOBAL;
  return isolatedEnv({ home, base, override: { GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: home } });
}

function gitIn(dir, timeoutMs = GIT_FIXTURE_TIMEOUT_MS) {
  return (args) => gitOrThrow(args, { cwd: dir, env: gitChildEnv(dir), timeoutMs });
}

// '' only when git ran and found no such ref (exit 1): a timeout or a failed git never reads as "no ref".
function refOf(dir, ref, timeoutMs = GIT_FIXTURE_TIMEOUT_MS) {
  try {
    return gitIn(dir, timeoutMs)(['rev-parse', '-q', '--verify', ref]).trim();
  } catch (e) {
    if (e.status === 1) return '';
    throw e;
  }
}

const WORKFLOW_PATH = path.join(__dirname, '..', '..', 'gsd-core', 'workflows', 'pr-branch.md');

const TRANSIENT_DIRS_RE = /^\s*TRANSIENT_DIRS="([^"]*)"/gm;
const STRUCTURAL_RE_RE = /^\s*STRUCTURAL_RE="([^"]*)"/gm;

// Collects every match of `re` (a global regex) against `text`, returning
// the captured group-1 values in order. `re.lastIndex` is reset first so
// repeated calls against the same shared regex object are safe.
const collectMatches = (re, text) => {
  re.lastIndex = 0;
  const out = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push(m[1]);
  }
  return out;
};

const parseWorkflow = (text) => {
  if (typeof text !== 'string') {
    throw new Error('parseWorkflow: expected the workflow text as a string');
  }

  const transientMatches = collectMatches(TRANSIENT_DIRS_RE, text);
  if (transientMatches.length === 0) {
    throw new Error('pr-branch.md: no TRANSIENT_DIRS declaration');
  }
  if (transientMatches.length > 1) {
    throw new Error(`pr-branch.md: TRANSIENT_DIRS declared ${transientMatches.length} times — the filter must have exactly one canonical declaration`);
  }

  const structuralMatches = collectMatches(STRUCTURAL_RE_RE, text);
  if (structuralMatches.length === 0) {
    throw new Error('pr-branch.md: no STRUCTURAL_RE declaration');
  }
  if (structuralMatches.length > 1) {
    throw new Error(`pr-branch.md: STRUCTURAL_RE declared ${structuralMatches.length} times — the filter must have exactly one canonical declaration`);
  }

  const transientDirs = transientMatches[0].split(/\s+/).filter((s) => s.length > 0);
  const structuralRe = structuralMatches[0];

  return { transientDirs, structuralRe };
};

const readWorkflowText = () => fs.readFileSync(WORKFLOW_PATH, 'utf-8');
const readWorkflow = () => parseWorkflow(readWorkflowText());
// The template the workflow reads when an earlier publish left a ref or a -pr branch; it holds pr_merged and the pending verdict.
const readPublishedStateText = () => fs.readFileSync(path.join(path.dirname(WORKFLOW_PATH), 'pr-branch', 'templates', 'published-state.md'), 'utf-8');

const BASH_FENCE_OPEN_RE = /^```bash\s*$/;
const BASH_FENCE_CLOSE_RE = /^```\s*$/;
// A line that identifies each shipped bash block the tests run: the mode's TRANSIENT_DIRS, its FILTER_PATHS
// projection, the preconditions (PR_BRANCH and the helpers declared with it), and the pick loop.
const TRANSIENT_DIRS_MARKER = 'TRANSIENT_DIRS="phases';
const FILTER_PATHS_MARKER = 'FILTER_PATHS=$(for d';
const PRECONDITIONS_MARKER = 'PR_BRANCH="${CURRENT_BRANCH}-pr"';
const PICK_LOOP_MARKER = 'for HASH in $(printf \'%s\' "$INCLUDED_COMMITS")';

/**
 * Scans `text` for fenced ```bash blocks and returns the verbatim body
 * (fence markers stripped, lines rejoined with '\n') of the single block
 * that contains `marker`. Throws if the marker is found in zero or
 * more-than-one bash block, since each recipe must have exactly one
 * canonical form. Generic version of the original `extractPickLoop`
 * (#4605/#4606): used both for the cherry-pick loop and for the canonical
 * declarations / mode-derivation blocks that precede it.
 *
 * The returned body is run through `normalizeEol` (`src/text-lines.cts`,
 * the repo's sole `\r?\n`/CRLF-normalization owner) before it is handed
 * back: `text.split('\n')` above leaves a trailing `\r` on every line when
 * the source was checked out CRLF (e.g. a Windows `git` checkout without an
 * enforcing `.gitattributes` `eol` rule for the path in question), and a
 * caller that feeds that body straight into `bash -c`/heredocs sees an
 * embedded `\r` corrupt heredoc terminator matching (the shell never sees
 * the literal closing line, reads to EOF still inside the recipe's open
 * `if`/`done`, and fails with a `syntax error: unexpected end of file`).
 * Normalizing here, at the single extraction seam, fixes every caller
 * (`extractPickLoop`, the declarations block, the derivation block) at
 * once rather than requiring each call site to remember to do it.
 */
const extractBashBlockContaining = (text, marker) => {
  if (typeof text !== 'string') {
    throw new Error('extractBashBlockContaining: expected the workflow text as a string');
  }

  const lines = text.split('\n');
  const matches = [];
  let i = 0;
  while (i < lines.length) {
    if (BASH_FENCE_OPEN_RE.test(lines[i])) {
      const bodyLines = [];
      let j = i + 1;
      while (j < lines.length && !BASH_FENCE_CLOSE_RE.test(lines[j])) {
        bodyLines.push(lines[j]);
        j += 1;
      }
      const body = normalizeEol(bodyLines.join('\n'));
      if (body.includes(marker)) {
        matches.push(body);
      }
      i = j + 1;
    } else {
      i += 1;
    }
  }

  if (matches.length === 0) {
    throw new Error(`pr-branch.md: no bash block found containing "${marker}"`);
  }
  if (matches.length > 1) {
    throw new Error(`pr-branch.md: "${marker}" found in ${matches.length} bash blocks — the recipe must have exactly one canonical form`);
  }

  return matches[0];
};

// The loop reads `rel()`, which the preconditions block declares in the same shell, so the shipped line leads it.
const extractPickLoop = (text) => `${extractDeclarationLines(text, PRECONDITIONS_MARKER, ['rel() {'])[0]}\n${extractBashBlockContaining(text, PICK_LOOP_MARKER)}`;

// The shipped one-line declarations that start with each of `names` (literal text, e.g. `refkey() {`), taken
// from the one bash block holding `marker`; throws when a name is missing, so a rename fails the test.
const extractDeclarationLines = (text, marker, names) => {
  const block = extractBashBlockContaining(text, marker);
  return names.map((n) => {
    const m = block.match(new RegExp(`^${escapeRe(n)}.*$`, 'm'));
    if (!m) throw new Error(`pr-branch.md: no line starting with ${n} in the block holding "${marker}"`);
    return m[0];
  });
};

// The shipped multi-line function `name`, from its `name() {` line to the closing `}` at column 0, taken from the
// one bash block holding `marker`; throws when it is missing, so a rename fails the test.
const extractFunction = (text, marker, name) => {
  const m = extractBashBlockContaining(text, marker).match(new RegExp(`^${escapeRe(name)}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm'));
  if (!m) throw new Error(`pr-branch.md: no function ${name} in the block holding "${marker}"`);
  return m[0];
};

// Runs a shipped bash recipe from a file, not argv (Windows MSYS2 mis-parses long quote-heavy
// argv): `script` and `files` (name -> content) go into a fresh dir; bash runs the script in `cwd` (default the
// fresh dir) under `env(dir)`, bounded by `timeoutMs` when given. Returns the seam result.
const runBashFile = (script, { prefix, env, cwd, files = {}, timeoutMs }) => {
  const dir = createTempDir(prefix);
  try {
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
    const file = path.join(dir, 'run.sh');
    fs.writeFileSync(file, `${script}\n`);
    return runHook(file, [], { interpreter: 'bash', cwd: cwd ?? dir, env: env(dir), timeoutMs });
  } finally { cleanup(dir); }
};

const normalizePaths = (input) => {
  const raw = typeof input === 'string' ? input.split('\n') : input;
  return raw.map((s) => s.replace(/\r$/, '')).filter((s) => s.length > 0);
};

const forbiddenRegex = ({ strict, transientDirs }) => {
  if (strict === true) {
    return /^\.planning\//;
  }
  if (!transientDirs || transientDirs.length === 0) {
    return /(?!)/;
  }
  const alt = transientDirs.map((d) => escapeRe(d)).join('|');
  return new RegExp(`^\\.planning/(${alt})/`);
};

const forbiddenPaths = (files, opts) => {
  const re = forbiddenRegex(opts);
  return normalizePaths(files).filter((p) => re.test(p));
};

const structuralPaths = (files, { structuralRe }) => {
  const re = new RegExp(structuralRe);
  return normalizePaths(files).filter((p) => re.test(p));
};

const classifyCommit = (files, opts) => {
  const paths = normalizePaths(files);
  if (paths.length === 0) return 'exclude';

  const nonPlanning = paths.filter((p) => !/^\.planning\//.test(p));
  if (nonPlanning.length > 0) return 'include';

  if (opts.strict) return 'exclude';

  if (structuralPaths(paths, opts).length > 0) return 'include';

  return 'exclude';
};

const otherPlanningPaths = (files, opts) => {
  const paths = normalizePaths(files);
  const forbidden = new Set(forbiddenPaths(paths, opts));
  const structural = new Set(structuralPaths(paths, opts));
  return paths.filter(
    (p) => /^\.planning\//.test(p) && !forbidden.has(p) && !structural.has(p),
  );
};

// BSD tr stops on a byte its locale rejects (a non-UTF-8 path under a UTF-8 locale); GNU tr never does, so stand in for it:
// only the shipped `LC_ALL=C tr '\0' ...` prefix satisfies it (`unset` keeps a host LC_ALL=C from doing so).
const LOCALE_STRICT_TR = `unset LC_ALL\ntr() { [ "$1" != '\\0' ] || [ "\${LC_ALL:-}" = C ] || { echo 'tr: Illegal byte sequence' >&2; return 1; }; command tr "$@"; }`;

module.exports = {
  gitChildEnv,
  gitIn,
  refOf,
  LOCALE_STRICT_TR,
  WORKFLOW_PATH,
  parseWorkflow,
  readWorkflow,
  readWorkflowText,
  readPublishedStateText,
  extractPickLoop,
  extractBashBlockContaining,
  extractDeclarationLines,
  extractFunction,
  runBashFile,
  TRANSIENT_DIRS_MARKER,
  FILTER_PATHS_MARKER,
  PRECONDITIONS_MARKER,
  normalizePaths,
  forbiddenRegex,
  forbiddenPaths,
  structuralPaths,
  classifyCommit,
  otherPlanningPaths,
};

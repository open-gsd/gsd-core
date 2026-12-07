'use strict';

/**
 * unscoped-git-commit: every `git commit` in a shipped prompt carries a `--` pathspec (#5211); only a
 * bare `git commit` in an inline prose span is a mention, not an invocation. A bare commit sweeps in files other sessions staged. Was a test in
 * tests/commit-files-pathspec.test.cjs that only read markdown; it is a static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { scanFencedBlocks, stripFencedCode, scanInlineCodeSpans } = require('../../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { unscopedGitCommits } = require('../../tests/helpers/shipped-command-scan.cjs');
const { PROMPT_ROOTS, listScanFiles } = require('../../tests/helpers/planning-add-guard.cjs');

/** @returns {[string, boolean][]} each fenced block and inline code span of `md`: code, inline */
function shellSegments(md) {
  // A fence nested in a list item is indented past the sectionizer's three-space limit.
  const lines = splitLines(md).map((l) => l.trimStart());
  const segments = scanFencedBlocks(lines).map((b) =>
    [lines.slice(b.openLineIdx + 1, b.closeLineIdx === -1 ? lines.length : b.closeLineIdx).join('\n'), false]);
  for (const s of scanInlineCodeSpans(stripFencedCode(lines.join('\n')).text)) segments.push([s.content, true]);
  return segments;
}

/** @returns {string[]} the first line of each unscoped commit in the fenced blocks and inline code spans of `md` */
function unscopedCommitsInMarkdown(md) {
  return shellSegments(md).flatMap(([seg, inline]) => unscopedGitCommits(seg, inline).map((cmd) => splitLines(cmd)[0]));
}

function run({ root }) {
  return listScanFiles(root, PROMPT_ROOTS).sort().flatMap((f) =>
    unscopedCommitsInMarkdown(fs.readFileSync(path.join(root, f), 'utf8')).map((cmd) => ({
      file: f,
      line: 0,
      message: `unscoped \`git commit\` sweeps foreign staged files (#5211); append \`-- <paths>\` or declare it with \`# gsd-scan-ignore: #NNN <reason>\`: ${cmd}`,
    })));
}

module.exports = { name: 'unscoped-git-commit', run, unscopedCommitsInMarkdown };

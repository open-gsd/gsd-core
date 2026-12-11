'use strict';

/**
 * unscoped-git-commit: every `git commit` in a shipped prompt carries a `--` pathspec (#5211); only a
 * bare `git commit` in an inline prose span is a mention, not an invocation. A bare commit sweeps in files other sessions staged. Was a test in
 * tests/commit-files-pathspec.test.cjs that only read markdown; it is a static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { scanFencedBlocks, scanInlineCodeSpans } = require('../../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { unscopedGitCommits, commentWalk } = require('../../tests/helpers/shipped-command-scan.cjs');
const { PROMPT_ROOTS, listScanFiles } = require('../../tests/helpers/planning-add-guard.cjs');

/** @returns {[string, boolean, number][]} each fenced block and inline code span of `md`: code, inline, first line number */
function shellSegments(md) {
  // A fence nested in a list item is indented past the sectionizer's three-space limit.
  const lines = splitLines(md).map((l) => l.trimStart());
  const prose = [...lines];
  const segments = scanFencedBlocks(lines).map((b) => {
    const end = b.closeLineIdx === -1 ? lines.length : b.closeLineIdx;
    prose.fill('', b.openLineIdx, end + 1);
    return [lines.slice(b.openLineIdx + 1, end).join('\n'), false, b.openLineIdx + 2];
  });
  prose.length = lines.length;
  const text = prose.join('\n');
  for (const s of scanInlineCodeSpans(text)) segments.push([s.content, true, splitLines(text.slice(0, s.start)).length]);
  return segments;
}

/** @returns {{line: number, cmd: string}[]} each unscoped commit of `md`: its line number and first line */
function locateUnscopedCommits(md) {
  return shellSegments(md).flatMap(([seg, inline, start]) => {
    let from = 0;
    // Search the text with comments cut off: a comment may name the same command.
    const { text, untracked } = commentWalk(seg);
    return unscopedGitCommits(seg, inline).map((found) => {
      const cmd = splitLines(found)[0];
      // A command unquoted out of an echo or `bash -c` word may not appear verbatim: report the segment's first line.
      const at = text.indexOf(cmd, from);
      if (at !== -1) from = at + cmd.length;
      const first = at === -1 ? 0 : splitLines(text.slice(0, at)).length - 1;
      const malformed = splitLines(found).some((_, n) => untracked.has(first + n));
      return { line: start + first, cmd, malformed };
    });
  });
}

/** @returns {string[]} the first line of each unscoped commit in the fenced blocks and inline code spans of `md` */
function unscopedCommitsInMarkdown(md) {
  return locateUnscopedCommits(md).map(({ cmd }) => cmd);
}

function run({ root }) {
  return listScanFiles(root, PROMPT_ROOTS).sort().flatMap((f) => {
    return locateUnscopedCommits(fs.readFileSync(path.join(root, f), 'utf8')).map(({ line, cmd, malformed }) => {
      const what = malformed
        ? 'malformed `# gsd-scan-ignore:` declaration (the reason must name `#NNN` or a URL) on an unscoped `git commit`'
        : 'unscoped `git commit` sweeps foreign staged files (#5211); append `-- <paths>` or declare it with `# gsd-scan-ignore: #NNN <reason>`';
      return { file: f, line, malformed, message: `${what}: ${cmd}` };
    });
  });
}

module.exports = { name: 'unscoped-git-commit', run, unscopedCommitsInMarkdown };

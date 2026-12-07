'use strict';

/**
 * pasted-path-placeholder: after a `git commit ... --` in a shipped prompt, a pasted-path
 * placeholder must be a single-quoted `:(literal)` word: never unquoted, never double-quoted
 * (#5211). The prompt text is what the model pastes a path into, so its quoting is the shipped
 * contract. Commands and words come from the shell tokenizer, so quoting has one owner
 * (ADR-3212). Was a test in tests/commit-files-pathspec.test.cjs that only read markdown; it is a
 * static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { unscopedGitCommits } = require('../../tests/helpers/shipped-command-scan.cjs');
const { PROMPT_ROOTS, listScanFiles } = require('../../tests/helpers/planning-add-guard.cjs');
const { shellSegments } = require('./unscoped-git-commit.cjs');

// A `{` that does not open a `${...}` expansion, a quoted `<name>`, or an input redirection `<word` (the tokenizer reads `<path>` as one) is a placeholder.
const isPlaceholder = (t) => (t.redir ? t.value.startsWith('<') && !t.value.startsWith('<<')
  : [...t.value].some((c, i) => c === '{' && t.value[i - 1] !== '$') || (t.value.includes('<') && t.value.indexOf('>', t.value.indexOf('<')) !== -1));

/** @returns {{line: number, text: string}[]} the 1-based lines of the shell text `code` that hold a wrongly quoted pasted-path placeholder */
function badPlaceholderLines(code) {
  const bad = [];
  // The commit walk, payloads included, has one owner (shipped-command-scan.cjs).
  unscopedGitCommits(code, false, (text, args) => {
    const dashDash = args.findIndex((t) => !t.redir && t.value === '--' && /^0+$/.test(t.qmask));
    const word = dashDash === -1 ? undefined : args.slice(dashDash + 1).find((t) =>
      isPlaceholder(t) && !(text.slice(t.start, t.end).startsWith("':(literal)") && /^1+$/.test(t.qmask)));
    if (!word) return;
    const src = text.slice(word.start, word.end);
    const lines = splitLines(code);
    const at = lines.findIndex((l) => l.includes(src));
    bad.push({ line: at + 1, text: (lines[at] ?? src).trim() });
  });
  return bad;
}

function run({ root }) {
  return listScanFiles(root, PROMPT_ROOTS).sort().flatMap((f) =>
    shellSegments(fs.readFileSync(path.join(root, f), 'utf8')).flatMap(([code, inline, before]) =>
      badPlaceholderLines(code).map((l) => ({
        file: f,
        line: inline ? 0 : before + l.line,
        message: `pasted-path placeholder after a commit -- must be a single-quoted :(literal) word: ${l.text}`,
      }))));
}

module.exports = { name: 'pasted-path-placeholder', run, badPlaceholderLines };

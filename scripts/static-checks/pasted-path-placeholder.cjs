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
const { tokenize, isGit, gitSubcommandIdx, newlineBetween, commentWalk } = require('../../tests/helpers/shipped-command-scan.cjs');
const { PROMPT_ROOTS, listScanFiles } = require('../../tests/helpers/planning-add-guard.cjs');
const { shellSegments } = require('./unscoped-git-commit.cjs');

// A `{` that does not open a `${...}` expansion, a quoted `<name>`, or an input redirection `<word` (the tokenizer reads `<path>` as one) is a placeholder.
const isPlaceholder = (t) => (t.redir ? t.value.startsWith('<') && !t.value.startsWith('<<')
  : [...t.value].some((c, i) => c === '{' && t.value[i - 1] !== '$') || (t.value.startsWith('<') && t.value.endsWith('>')));

/** @returns {{line: number, text: string}[]} the 1-based lines of the shell text `code` that hold a wrongly quoted pasted-path placeholder */
function badPlaceholderLines(code) {
  const { text } = commentWalk(code);
  const toks = tokenize(text);
  return toks.flatMap((git, g) => {
    const c = isGit(git) ? gitSubcommandIdx(toks, g) : -1;
    if (toks[c]?.value !== 'commit') return [];
    let dashDash = false;
    // The command ends at the first operator or unescaped newline outside quotes.
    for (let j = c + 1; j < toks.length && !toks[j].op && !newlineBetween(text, toks[j - 1].end, toks[j].start); j += 1) {
      const t = toks[j];
      if (dashDash && isPlaceholder(t) && !text.slice(t.start, t.end).startsWith("':(literal)")) {
        const line = splitLines(text.slice(0, t.start)).length;
        return [{ line, text: splitLines(text)[line - 1].trim() }];
      }
      if (!t.redir && t.value === '--' && /^0+$/.test(t.qmask)) dashDash = true;
    }
    return [];
  });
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

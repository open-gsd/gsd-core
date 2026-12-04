'use strict';

/**
 * pasted-path-placeholder: after a `git commit ... --` in a shipped prompt, a pasted-path
 * placeholder must be a single-quoted `:(literal)` word: never unquoted, never double-quoted
 * (#5211). The prompt text is what the model pastes a path into, so its quoting is the shipped
 * contract. The words after `--` come from the shell tokenizer, so quoting has one owner
 * (ADR-3212). Was a test in tests/commit-files-pathspec.test.cjs that only read markdown; it is a
 * static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { tokenize } = require('../../tests/helpers/shipped-command-scan.cjs');
const { PROMPT_ROOTS, listScanFiles } = require('../lib/scan-files.cjs');

const isBareExpansion = (t) => /^\$\{[^}]{0,64}\}$/.test(t.value);
// An unquoted `{` that does not open a `${...}` expansion, or an input redirection `<word` (the tokenizer reads `<path>` as one), is a pasted-path placeholder left over.
const isPlaceholder = (t) => (t.redir ? t.value.startsWith('<') && !t.value.startsWith('<<')
  : [...t.value].some((c, i) => c === '{' && t.qmask[i] === '0' && t.value[i - 1] !== '$'));
// A double-quoted `":(literal)...{p}"` word: the quoting is wrong even though the placeholder sits inside it.
const isDoubleQuotedLiteral = (raw) => raw.startsWith('":(literal)') && (raw.endsWith('}"') || raw.endsWith('>"'));
const isBare = (t) => !t.redir && [...t.value].some((c, i) => t.qmask[i] === '0') && !isBareExpansion(t);

/** @returns {{line: number, text: string}[]} the 1-based lines of `text` whose pasted-path placeholder is quoted wrongly */
function badPlaceholderLines(text, file = '') {
  const bad = [];
  splitLines(text).forEach((l, i) => {
    // A multi-line message ends on a line that holds only the closing quote and the pathspec.
    const tail = l.startsWith('" -- ');
    if (!tail && !l.includes('git commit')) return;
    const src = tail ? l.slice(1) : l.slice(l.indexOf('git commit'));
    const toks = tokenize(src);
    const dd = toks.findIndex((t) => !t.op && !t.redir && t.value === '--' && /^0+$/.test(t.qmask));
    if (dd === -1) return;
    // The words after `--` end at the first operator or the backtick that closes an inline code span.
    const after = src.slice(toks[dd].end).split('`')[0];
    const words = tokenize(after);
    const end = words.findIndex((t) => t.op);
    const pathWords = end === -1 ? words : words.slice(0, end);
    if (pathWords.some((t) => isPlaceholder(t) || isDoubleQuotedLiteral(after.slice(t.start, t.end)))
      || (tail && file.endsWith('git-integration.md') && pathWords.some(isBare))) bad.push({ line: i + 1, text: l.trim() });
  });
  return bad;
}

function run({ root }) {
  return listScanFiles(root, PROMPT_ROOTS).sort().flatMap((f) =>
    badPlaceholderLines(fs.readFileSync(path.join(root, f), 'utf8'), f).map((l) => ({
      file: f,
      line: l.line,
      message: `pasted-path placeholder after a commit -- must be a single-quoted :(literal) word: ${l.text}`,
    })));
}

module.exports = { name: 'pasted-path-placeholder', run, badPlaceholderLines };

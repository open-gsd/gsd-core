'use strict';

/**
 * pasted-path-placeholder: after a `git commit ... --` in a shipped prompt, a pasted-path
 * placeholder must be a single-quoted `:(literal)` word: never unquoted, never double-quoted
 * (#5211). The prompt text is what the model pastes a path into, so its quoting is the shipped
 * contract. Was a test in tests/commit-files-pathspec.test.cjs that only read markdown; it is a
 * static check (ADR-6315 item 19).
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { SCAN_ROOTS, listScanFiles } = require('../../tests/helpers/planning-add-guard.cjs');

const EXTRA_ROOTS = ['pi/package-skills', 'pi/package-agents'];

/** @returns {string[]} the lines of `text` whose pasted-path placeholder is quoted wrongly */
function badPlaceholderLines(text, file = '') {
  const bad = [];
  for (const l of splitLines(text)) {
    // A multi-line message ends on a line that holds only the closing quote and the pathspec.
    const tail = l.startsWith('" -- ');
    const at = l.includes('git commit') || tail ? l.indexOf(' -- ', l.indexOf('git commit')) : -1;
    // Single-quoted spans and shell `${...}` expansions are fine; a `{...}` or `<...>` placeholder left over is an unquoted pasted path.
    const rest = at === -1 ? '' : l.slice(at + 4).split('`')[0].replace(/'[^']{0,200}'/g, '').replace(/\$\{[^}]{0,80}\}/g, '');
    if (/[{<][^}>]{1,80}[}>]/.test(rest) || /":\(literal\)[^"]{1,80}[}>]"/.test(l) || (tail && file.endsWith('git-integration.md') && rest.trim() !== '')) bad.push(l.trim());
  }
  return bad;
}

function run({ root }) {
  return listScanFiles(root, [...SCAN_ROOTS, ...EXTRA_ROOTS]).sort().flatMap((f) =>
    badPlaceholderLines(fs.readFileSync(path.join(root, f), 'utf8'), f).map((l) => ({
      file: f,
      line: 0,
      message: `pasted-path placeholder after a commit -- must be a single-quoted :(literal) word: ${l}`,
    })));
}

module.exports = { name: 'pasted-path-placeholder', run, badPlaceholderLines };

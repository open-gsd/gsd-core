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
const { unscopedGitCommits } = require('../../tests/helpers/shipped-command-scan.cjs');
const { PROMPT_ROOTS, listScanFiles } = require('../../tests/helpers/planning-add-guard.cjs');
const { shellSegments } = require('./unscoped-git-commit.cjs');

// A `{` that does not open a `${...}` expansion, a quoted `<name>`, or an unquoted `<name>` (the tokenizer reads it as a `<name` redirection and a bare `>`) is a placeholder.
const isPlaceholder = (t, n, all) => (t.redir ? t.value.startsWith('<') && !t.value.startsWith('<<') && all.slice(n + 1).some((a) => a.redir && a.value === '>')
  : [...t.value].some((c, i) => c === '{' && t.value[i - 1] !== '$') || (t.value.includes('<') && t.value.indexOf('>', t.value.indexOf('<')) !== -1));

/** @returns {string[]} each commit of the shell text `code` that holds a wrongly quoted pasted-path placeholder */
function badPlaceholderLines(code) {
  const bad = [];
  // The commit walk, payloads included, has one owner (shipped-command-scan.cjs).
  unscopedGitCommits(code, false, (text, args, git) => {
    const dashDash = args.findIndex((t) => !t.redir && t.value === '--' && /^0+$/.test(t.qmask));
    const wrong = dashDash !== -1 && args.slice(dashDash + 1).some((t, n, all) =>
      isPlaceholder(t, n, all) && !(text.slice(t.start, t.end).startsWith("':(literal)") && /^1+$/.test(t.qmask)));
    if (wrong) bad.push(text.slice(git.start, args[args.length - 1].end));
  });
  return bad;
}

function run({ root }) {
  return listScanFiles(root, PROMPT_ROOTS).sort().flatMap((f) =>
    shellSegments(fs.readFileSync(path.join(root, f), 'utf8')).flatMap(([code]) =>
      badPlaceholderLines(code).map((cmd) => ({
        file: f,
        line: 0,
        message: `pasted-path placeholder after a commit -- must be a single-quoted :(literal) word: ${cmd}`,
      }))));
}

module.exports = { name: 'pasted-path-placeholder', run, badPlaceholderLines };

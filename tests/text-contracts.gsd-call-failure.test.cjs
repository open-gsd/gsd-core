'use strict';

/**
 * #7876: detection cases for the `gsd-call-failure` text contract. A failed GSD call must stop its shipped
 * shell block or read as a failure. These tests give the contract one case for each finding and each clean
 * form, and run it on the shipped tree.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Every property below runs under the shared seed and run count (GSD_FC_SEED overrides the seed).
const fc = require('./helpers/fast-check-setup.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const contract = require('../scripts/static-checks/text-contracts/gsd-call-failure.cjs');

const REPO_ROOT = path.join(__dirname, '..');

const fenced = (...lines) => ['# Step', '', '```bash', ...lines, '```', ''].join('\n');
/** The findings of a Markdown text whose one shell block holds `lines`. The first of them is line 4. */
const check = (...lines) => contract.checkText(fenced(...lines));

/** Every .md file below `dir`. */
const markdownUnder = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return markdownUnder(full);
  return entry.name.endsWith('.md') ? [full] : [];
});

describe('gsd-call-failure (#7876): one finding for each bad form, at its line', () => {
  for (const [name, lines, line, kind] of [
    ['error output dropped with 2>/dev/null', ['gsd_run query a 2>/dev/null || exit'], 4, 'stderr_dropped'],
    ['error output dropped with &>', ['gsd_run query a &>/dev/null || exit'], 4, 'stderr_dropped'],
    ['error output closed with 2>&-', ['gsd_run query a 2>&- || exit'], 4, 'stderr_dropped'],
    ['status replaced by || true', ['gsd_run query a || true'], 4, 'status_replaced'],
    ['status replaced by || :', ['gsd_run query a || :'], 4, 'status_replaced'],
    ['status replaced by a literal', ['X=$(gsd_run query a || echo x) || exit'], 4, 'status_replaced'],
    ['status lost in a pipe', ['gsd_run query a | cat'], 4, 'status_lost_pipe'],
    ['status lost in local', ['f() {', '  local X=$(gsd_run query a)', '}'], 5, 'status_lost_declaration'],
    ['status lost in export', ['export X=$(gsd_run query a)'], 4, 'status_lost_declaration'],
    ['status lost in $( ) used as a word', ['echo "$(gsd_run query a)"'], 4, 'status_lost_word'],
    ['a capture without a handler', ['X=$(gsd_run query a)', 'echo "$X"'], 4, 'unchecked_capture'],
    ['a call without a handler before the last command', ['gsd_run query a', 'echo done'], 4, 'unchecked_call'],
    ['the full-path form of a launcher', ['X=$("$HOME/.codex/gsd-core/bin/gsd_run" query a)', 'echo "$X"'], 4, 'unchecked_capture'],
    ['a normal answer in a variable that is named for errors', ['X=$(gsd_run query a) || ERRORS=0'], 4, 'status_replaced'],
    ['a normal answer that holds the letters "err"', ['X=$(gsd_run query a) || X=deferred'], 4, 'status_replaced'],
    ['an assignment inside the substitution', ['X=$(gsd_run query a || Y=unknown) || exit'], 4, 'status_replaced'],
    ['a negated call as the last command', ['! gsd_run query a'], 4, 'status_replaced'],
    ['a negated call with || exit', ['! gsd_run query a || exit'], 4, 'status_replaced'],
    ['an else branch that does nothing', ['if gsd_run query a; then echo yes; else :; fi'], 4, 'status_replaced'],
    ['an else branch that exits 0', ['if gsd_run query a; then echo yes; else echo failed; exit 0; fi'], 4, 'status_replaced'],
    ['a negated elif that gives an ordinary value', ['if true; then echo ok; elif ! gsd_run query a; then X=""; fi'], 4, 'status_replaced'],
    ['a call after set +e', ['set -e', 'set +e', 'gsd_run query a', 'echo done'], 6, 'unchecked_call'],
    ['a pipe after set +o pipefail', ['set +o pipefail', 'gsd_run query a | cat'], 5, 'status_lost_pipe'],
    ['error output moved by exec', ['exec 2>/dev/null', 'gsd_run query a || exit'], 5, 'stderr_dropped'],
    ['error output of a function dropped', ['f() { gsd_run query a || exit; }', 'f 2>/dev/null || exit'], 5, 'stderr_dropped'],
    ['a function whose last call has no handler', ['f() { gsd_run query a || exit; gsd_run query b; }', 'f', 'echo done'], 5, 'unchecked_call'],
    ['a $? in single quotes after the call', ['gsd_run query a', "echo 'see $?'"], 4, 'unchecked_call'],
    ['a substitution before the last one of a word', ['X="$(gsd_run query a)$(date)" || exit'], 4, 'status_lost_word'],
  ]) {
    test(`${name}: one ${kind} finding`, () => {
      assert.deepEqual(check(...lines).findings, [{ line, kind }]);
    });
  }
});

describe('gsd-call-failure (#7876): a clean form gives no finding', () => {
  for (const [name, lines, calls] of [
    ['a capture with || exit', ['X=$(gsd_run query a --raw) || exit', 'echo "$X"'], 1],
    ['a capture with || exit and a status', ['X=$(gsd_run query a) || exit 1', 'echo "$X"'], 1],
    ['a default from the verb', ['X=$(gsd_run query config-get k --default v --raw) || exit', 'echo "$X"'], 1],
    ['a call with || exit', ['gsd_run query a || exit', 'echo done'], 1],
    ['a group that prints and exits', ['gsd_run query a || { echo "failed" >&2; exit 1; }', 'echo done'], 1],
    ['a handler that names the failure', ['X=$(gsd_run query a) || { echo "failed" >&2; X=unknown; }', 'echo "$X"'], 1],
    ['a value that names the failure, without a printed line', ['X=$(gsd_run query a) || X=unknown', 'echo "$X"'], 1],
    ['a sentence that names the failure', ['X=$(gsd_run query a) || X="the history could not be read"', 'echo "$X"'], 1],
    ['a group of such values', ['X=$(gsd_run query a) || { VERIFY_ERROR=1; X=failed; }', 'echo "$X"'], 1],
    ['exec that keeps the error output', ['exec 3>&1', 'gsd_run query a || exit', 'echo done'], 1],
    ['a pipe under set -euo pipefail', ['set -euo pipefail', 'gsd_run query a | cat'], 1],
    ['a status that the block reads', ['X=$(gsd_run query a) || RC=$?', 'echo "$RC" "$X"'], 1],
    ['if with an else branch', ['if gsd_run query a; then echo yes; else echo failed >&2; exit 1; fi'], 1],
    ['the call as the last command', ['echo start', 'gsd_run query a'], 1],
    ['git with 2>/dev/null', ['git status 2>/dev/null || true', 'gsd_run query a'], 1],
    ['a call in a comment', ['# gsd_run query a 2>/dev/null || true', 'echo done'], 0],
    ['a call in a quoted heredoc', ["cat <<'EOF'", 'gsd_run query a || true', 'EOF', 'echo done'], 0],
  ]) {
    test(`${name}: no finding`, () => {
      assert.deepEqual(check(...lines), { calls, findings: [] });
    });
  }
});

describe('gsd-call-failure (#7876): the order of statements does not hide or make a finding', () => {
  const clean = fc.constantFrom(
    'X=$(gsd_run query a --raw) || exit',
    'gsd_run query b || exit',
    'Y=$(gsd_run query c) || { echo "failed" >&2; exit 1; }',
    'git status 2>/dev/null || true',
    '# gsd_run query d || true',
    'echo done',
  );
  const bad = fc.constantFrom(
    'gsd_run query a 2>/dev/null || exit',
    'X=$(gsd_run query a || true) || exit',
    'gsd_run query a | cat',
    'export X=$(gsd_run query a)',
    'X=$(gsd_run query a)',
  );
  const block = (statements) => contract.checkText(fenced(...statements, 'echo end')).findings;

  test('any order of clean statements is clean', () => {
    fc.assert(fc.property(fc.array(clean, { maxLength: 8 }), (statements) => {
      assert.deepEqual(block(statements), []);
    }));
  });

  test('one bad statement at any place gives one finding at its line', () => {
    fc.assert(fc.property(fc.array(clean, { maxLength: 8 }), bad, fc.nat(), (statements, statement, seed) => {
      const at = seed % (statements.length + 1);
      const findings = block([...statements.slice(0, at), statement, ...statements.slice(at)]);
      assert.equal(findings.length, 1, JSON.stringify(findings));
      assert.equal(findings[0].line, 4 + at);
    }));
  });
});

describe('gsd-call-failure (#7876): the shipped texts', () => {
  test('the whole shipped surface has no finding and more than the minimum count of calls', () => {
    const findings = textContracts.run({ root: REPO_ROOT }).filter((f) => f.message.startsWith('gsd-call-failure:'));
    // The contract reports a finding of its own when it reads too few calls.
    assert.deepEqual(findings.map((f) => `${f.file}:${f.line} ${f.message}`), []);
  });

  for (const folder of ['pi', 'skills']) {
    test(`the generated texts below ${folder}/ are read and have no finding`, () => {
      let calls = 0;
      const findings = [];
      for (const file of markdownUnder(path.join(REPO_ROOT, folder))) {
        const result = contract.checkText(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
        calls += result.calls;
        for (const f of result.findings) findings.push(`${path.relative(REPO_ROOT, file)}:${f.line} ${f.kind}`);
      }
      assert.ok(calls > 0, `no GSD call read below ${folder}/`);
      assert.deepEqual(findings, []);
    });
  }
});

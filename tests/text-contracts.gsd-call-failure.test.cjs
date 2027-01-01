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
const { oracle } = require('./helpers/gsd-call-oracle.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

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
    ['a status saved after the clean-up call', ['gsd_run query a || { gsd_run query b; rc=$?; exit "$rc"; }', 'echo done'], 4, 'status_replaced'],
    ['a saved status after &&', ['gsd_run query a && { rc=$?; gsd_run query b; exit "$rc"; }'], 4, 'unchecked_call'],
    ['a saved status outside a handler', ['rc=$?', 'gsd_run query a', 'exit "$rc"'], 5, 'unchecked_call'],
    ['captured error output and a stop before the print', ['X=$(gsd_run query a 2>&1) || exit', 'echo "$X"'], 4, 'stderr_dropped'],
    ['an error file that is only removed', ['gsd_run query a 2>"$F" || exit', 'rm -f "$F"'], 4, 'stderr_dropped'],
    ['|| return outside a function', ['gsd_run query a || return', 'echo done'], 4, 'status_replaced'],
    ['a group that returns outside a function', ['gsd_run query a || { echo "failed" >&2; return 1; }', 'echo done'], 4, 'status_replaced'],
    ['a saved status that nothing reads', ['gsd_run query a && RC=0 || RC=$?', 'echo done'], 4, 'status_replaced'],
    ['timeout with a value of its own', ['timeout 60 gsd_run query a || true'], 4, 'status_replaced'],
    ['a call that xargs runs', ['printf x | xargs gsd_run query a', 'echo done'], 4, 'unchecked_call'],
    ['a loop turn left without a printed failure', ['for i in 1 2; do', '  X=$(gsd_run query a) || { echo "skipped"; continue; }', 'done'], 5, 'status_replaced'],
    ['continue outside a loop', ['X=$(gsd_run query a) || { echo "skipped" >&2; continue; }', 'echo "$X"'], 4, 'status_replaced'],
  ]) {
    test(`${name}: one ${kind} finding`, () => {
      assert.deepEqual(check(...lines).findings, [{ line, kind }]);
    });
  }
});

describe('gsd-call-failure (#7876): a saved status that is set again', () => {
  test('rc set again to 0 loses the status of the call and of the clean-up call', () => {
    const findings = check('gsd_run query a || { rc=$?; gsd_run query b; rc=0; exit "$rc"; }', 'echo done').findings;
    assert.deepEqual(findings.map((f) => `${f.line} ${f.kind}`).sort(), ['4 status_replaced', '4 unchecked_call']);
  });

  test('an exit with another variable loses the status of the call and of the clean-up call', () => {
    const findings = check('gsd_run query a || { rc=$?; gsd_run query b; exit "$other"; }', 'echo done').findings;
    assert.deepEqual(findings.map((f) => `${f.line} ${f.kind}`).sort(), ['4 status_replaced', '4 unchecked_call']);
  });
});

describe('gsd-call-failure (#7876): a child shell takes no loop from its parent and keeps the function', () => {
  test('continue in $( ) ends only the child shell', () => {
    const lines = ['for i in 1; do', '  X=$(gsd_run query a || { echo "skipped" >&2; continue; }); use "$X"', 'done'];
    assert.deepEqual(check(...lines).findings, [{ line: 5, kind: 'status_replaced' }]);
  });

  test('return in $( ) in a function is a way out of the child', () => {
    const lines = ['f() {', '  X=$(gsd_run query a || return 1) || return 1', '}', 'f || exit'];
    assert.deepEqual(check(...lines), { calls: 1, findings: [] });
  });
});

describe('gsd-call-failure (#7876): a saved status is read after its block, before the next heading', () => {
  const pair = ['# Step', '', '```bash', 'gsd_run query a && RC=0 || RC=$?', 'echo done', '```', ''];
  const findings = (...text) => contract.checkText([...text, ''].join('\n')).findings;

  for (const prose of ['Branch on `RC`.', 'The exit status says which way it went.']) {
    test(`text after the block reads it: ${prose}`, () => {
      assert.deepEqual(findings(...pair, prose), []);
    });

    test(`text before the block or below the next heading does not: ${prose}`, () => {
      const lost = [{ kind: 'status_replaced' }];
      assert.deepEqual(findings(prose, ...pair).map(({ kind }) => ({ kind })), lost);
      assert.deepEqual(findings(...pair, '## Next', prose).map(({ kind }) => ({ kind })), lost);
    });
  }
});

// Each way out, at each place of a handler, in each context.
describe('gsd-call-failure (#7876): the table of ways out of a handler', () => {
  // [way out, whether it needs a function, whether it keeps the status as the first command only]
  const exits = [
    ['exit', false, true],
    ['exit $?', false, true],
    ['return', true, true],
    ['return $?', true, true],
    ['exit 1', false, false],
    ['return 1', true, false],
    ['exit 0', false, null],
    ['return 0', true, null],
  ];
  const places = [
    ['first', (out) => `${out}`],
    ['after echo', (out) => `{ echo "failed" >&2; ${out}; }`],
    ['after a GSD call', (out) => `{ gsd_run query b; ${out}; }`],
    ['after the saved status', (out) => `{ rc=$?; gsd_run query b; ${out}; }`],
  ];
  const contexts = [
    ['at the top', false, (handler) => [`gsd_run query a || ${handler}`, 'echo done']],
    ['in $( )', false, (handler) => [`X=$(gsd_run query a || ${handler}) || exit`, 'echo "$X"']],
    ['in a subshell', false, (handler) => [`(gsd_run query a || ${handler}) || exit`, 'echo done']],
    ['in a pipe', false, (handler) => [`true | { gsd_run query a || ${handler}; }`]],
    ['in a function', true, (handler) => ['f() {', `  gsd_run query a || ${handler}`, '  echo done', '}', 'f || exit']],
    ['in a loop', false, (handler) => ['for i in 1 2; do', `  gsd_run query a || ${handler}`, 'done']],
  ];

  for (const [out, needsFunction, firstOnly] of exits) {
    for (const [place, handler] of places) {
      for (const [context, inFunction, lines] of contexts) {
        const isReturnOutside = needsFunction && !inFunction;
        const clean = !isReturnOutside && firstOnly !== null && (place === 'first' || !firstOnly);
        test(`${out}, ${place}, ${context}: ${clean ? 'clean' : 'a finding'}`, () => {
          const kinds = check(...lines(handler(out))).findings.map((f) => f.kind);
          if (clean) assert.deepEqual(kinds, []);
          else assert.ok(kinds.includes('status_replaced'), JSON.stringify(kinds));
        });
      }
    }
  }

  for (const [context, , lines] of contexts) {
    test(`exit with the saved status after a GSD call, ${context}: clean`, () => {
      assert.deepEqual(check(...lines('{ rc=$?; gsd_run query b; exit "$rc"; }')).findings, []);
    });
  }

  // Advisory: nobody captures the output of the call, and the handler only prints, to stderr at least once.
  for (const [name, lines, clean] of [
    ['one line to stderr', ['gsd_run query a || echo "skipped" >&2', 'echo done'], true],
    ['a group with one line to stderr and values on stdout', ['gsd_run query a || { echo "failed" >&2; printf \'a:missing\\n\'; }', 'echo done'], true],
    ['one line to stderr in a subshell', ['(gsd_run query a || echo "skipped" >&2)', 'echo done'], true],
    ['a capture', ['X=$(gsd_run query a || echo "skipped" >&2)', 'echo "$X"'], false],
    ['a capture with a handler outside', ['X=$(gsd_run query a) || echo "skipped" >&2', 'echo "$X"'], false],
    ['a condition', ['if gsd_run query a || echo "skipped" >&2; then echo yes; else echo failed >&2; exit 1; fi'], false],
    ['a line to stdout only', ['gsd_run query a || echo "skipped"', 'echo done'], false],
    ['a group that prints to stdout only', ['gsd_run query a || { echo "a"; echo "b"; }', 'echo done'], false],
    ['|| true', ['gsd_run query a || true', 'echo done'], false],
    ['|| :', ['gsd_run query a || :', 'echo done'], false],
    ['an empty group', ['gsd_run query a || { }', 'echo done'], false],
    ['a group with a command that is no print', ['gsd_run query a || { echo "skipped" >&2; true; }', 'echo done'], false],
  ]) {
    test(`an advisory handler, ${name}: ${clean ? 'clean' : 'a finding'}`, () => {
      const kinds = check(...lines).findings.map((f) => f.kind);
      if (clean) assert.deepEqual(kinds, []);
      else assert.ok(kinds.includes('status_replaced'), JSON.stringify(kinds));
    });
  }

  // What reads a status that `&& RC=0 ||` saves: in the block, or in the text after it.
  const pair = 'gsd_run query a && RC=0 || RC=$?';
  for (const [name, comment, prose, clean] of [
    ['the name in a comment of the block', '# RC says which way it went', '', true],
    ['the name after the block', '', 'Branch on `RC`.', true],
    ['the exit status after the block', '', 'The exit status follows the verdict.', true],
    ['an exit number in backquotes after the block', '', 'Exit `0` / `1` are the verdict.', true],
    ['an exit number in a comment of the block', '# Exit 0 = every hash is a commit', '', true],
    ['nothing', '', '', false],
    ['the word exit without a number', '# the step may exit early', 'Then exit.', false],
    ['an exit command of the block', '[ -d "$D" ] || exit 1', '', false],
    ['an assignment of the name after the block', '', 'Set `RC=0` first.', false],
    ['an exit number below the next heading', '', '## Next\nExit 0 means done.', false],
  ]) {
    test(`a saved status with ${name}: ${clean ? 'read' : 'a finding'}`, () => {
      const text = ['# Step', '', '```bash', comment, pair, 'echo done', '```', '', prose, ''].join('\n');
      assert.deepEqual(contract.checkText(text).findings.map((f) => f.kind), clean ? [] : ['status_replaced']);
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
    ['a clean-up call before the saved status', ['X=$(gsd_run query a) || { rc=$?; gsd_run query clear "$P"; exit "$rc"; }', 'echo "$X"'], 2],
    ['a clean-up call before the saved status, unquoted', ['gsd_run query a || { rc=$?; gsd_run query clear; exit ${rc}; }', 'echo done'], 2],
    ['captured error output that the handler prints', ['X=$(gsd_run query a 2>&1) || { echo "$X" >&2; exit 1; }', 'echo "$X"'], 1],
    ['|| return in a function', ['f() {', '  gsd_run query a || return', '}', 'f || exit'], 1],
    ['|| exit with "$?"', ['gsd_run query a || exit "$?"', 'echo done'], 1],
    ['|| exit 255', ['gsd_run query a || exit 255', 'echo done'], 1],
    ['a group of a bare exit', ['gsd_run query a || { exit; }', 'echo done'], 1],
    ['a group that fails as the last command', ['gsd_run query a || { echo "failed" >&2; false; }'], 1],
    ['a status saved by the next statement', ['X=$(gsd_run query a)', 'RC=$?', 'echo "$RC" "$X"'], 1],
    ['a flag that a later statement reads', ['X=$(gsd_run query a) || VERIFY_ERROR=1', 'echo "$VERIFY_ERROR" "$X"'], 1],
    ['a saved status that a later failure writes again', ['gsd_run query a || rc=$?', 'gsd_run query b || rc=$?', 'echo "$rc"'], 2],
    ['a saved status that keeps itself with a default', ['gsd_run query a || rc=$?', 'rc=${rc:-0}', 'exit "$rc"'], 1],
    ['a negated condition after a test, in an elif chain', ['if [ -z "$D" ]; then false; elif [ -e "$D" ] && ! gsd_run query a; then echo "failed" >&2; false; fi'], 1],
    ['a discarded output with an advisory line', ['gsd_run query a >/dev/null || echo "skipped" >&2', 'echo done'], 1],
    ['a negated condition that exits', ['if ! X=$(gsd_run query a); then echo "failed" >&2; exit 1; fi', 'echo "$X"'], 1],
    ['a negated condition that warns', ['if ! X=$(gsd_run query a); then', '  echo "warning" >&2', '  X=""', 'fi', 'echo "$X"'], 1],
    ['a negated condition that leaves the turn of a loop', ['for i in 1 2; do', '  if ! X=$(gsd_run query a); then echo "NO_ENTRY"; continue; fi', 'done'], 1],
  ]) {
    test(`${name}: no finding`, () => {
      assert.deepEqual(check(...lines), { calls, findings: [] });
    });
  }
});

describe('gsd-call-failure (#7876): a form outside the list is a finding', () => {
  for (const [name, lines] of [
    ['a negated condition with a bare exit', ['if ! X=$(gsd_run query a); then exit; fi']],
    ['a negated condition with exit $?', ['if ! X=$(gsd_run query a); then exit $?; fi']],
    ['a negated condition that saves $? after the !', ['if ! X=$(gsd_run query a); then rc=$?; echo "failed" >&2; exit "$rc"; fi']],
    ['a status saved after a print', ['gsd_run query a || { echo "failed" >&2; RC=$?; }', 'echo "$RC"']],
    ['a status saved inside $( )', ['X=$(gsd_run query a || RC=$?)', 'echo "$RC"']],
    ['a status saved inside a subshell', ['(gsd_run query a || RC=$?)', 'echo "$RC"']],
    ['an advisory line for an output that goes to a file', ['gsd_run query a > out.json || echo "skipped" >&2', 'echo done']],
    ['an advisory line in a group whose output goes to a file', ['{ gsd_run query a || echo "skipped" >&2; } > out.json', 'echo done']],
    ['an advisory line in a function whose output is captured', ['f() { gsd_run query a || echo "skipped" >&2; }', 'X=$(f) || exit', 'echo "$X"']],
    ['|| exit in the background', ['gsd_run query a || exit 1 &', 'echo done']],
    ['an exit in the background of a group', ['gsd_run query a || { exit 1 & }', 'echo done']],
    ['|| exit 256', ['gsd_run query a || exit 256', 'echo done']],
    ['an arithmetic write between the save and the exit', ['gsd_run query a || { rc=$?; ((rc=0)); exit "$rc"; }', 'echo done']],
    ['an advisory line without text', ['gsd_run query a || echo >&2', 'echo done']],
    ['a continue whose only print is in an if', ['for i in 1 2; do', '  if ! X=$(gsd_run query a); then if [ -n "$i" ]; then echo "no"; fi; continue; fi', 'done']],
    ['a printed continue after ||', ['for i in 1 2; do', '  X=$(gsd_run query a) || { echo "skipped" >&2; continue; }', 'done']],
    ['a printed break after ||', ['while read -r i; do', '  X=$(gsd_run query a) || { echo "stopped" >&2; break; }', 'done']],
    ['a status tested by the next statement', ['X=$(gsd_run query a)', 'if [ $? -ne 0 ]; then exit 1; fi', 'echo "$X"']],
    ['a call before the last statement under set -e', ['set -e', 'gsd_run query a', 'echo done']],
    ['a saved status that is written again', ['gsd_run query a || rc=$?', 'rc=0', 'exit "$rc"']],
    ['a value that is the status itself', ['X=$(gsd_run query a) || X=$?', 'echo "$X"']],
    ['a value that says there was no error', ['X=$(gsd_run query a) || X="no error"', 'echo "$X"']],
    ['a value from a variable', ['X=$(gsd_run query a) || X="$unknown"', 'echo "$X"']],
    ['a value for another variable that nothing reads', ['X=$(gsd_run query a) || Y=unknown', 'echo "$X"']],
    ['a condition with &&', ['if gsd_run query a && true; then echo yes; else echo failed >&2; exit 1; fi']],
    ['a condition with its own handler', ['if ! gsd_run query a || exit 1; then echo "failed" >&2; exit 1; fi']],
    ['a captured call whose branch only warns', ['if ! X=$(gsd_run query a); then echo "failed" >&2; fi', 'echo "$X"']],
    ['a branch that gives an ordinary value', ['if ! X=$(gsd_run query a); then echo "failed" >&2; X=true; fi', 'echo "$X"']],
    ['false in a branch with a handler after the if', ['{ if ! gsd_run query a; then false; fi; } || true']],
    ['a failing group with a handler after it', ['gsd_run query a || { echo "failed" >&2; false; } || true']],
    ['a redirect of the advisory group', ['gsd_run query a || { echo "skipped" >&2; } 2>/dev/null', 'echo done']],
    ['an expansion that writes the saved status', ['gsd_run query a || { rc=$?; echo "${rc:=0}" >&2; exit "$rc"; }', 'echo done']],
    ['a wrapper before a command of the handler', ['gsd_run query a || { rc=$?; exec true; exit "$rc"; }', 'echo done']],
    ['a status saved in a loop and read after it', ['for i in 1 2; do gsd_run query a && RC=0 || RC=$?; done', 'echo "$RC"']],
    ['captured error output that a value replaces', ['X=$(gsd_run query a 2>&1) || X=unknown', 'echo "$X"']],
    ['a value that nothing reads', ['X=$(gsd_run query a) || X=unknown', 'echo done']],
    ['a status saved and left in a child shell', ['(gsd_run query a', 'RC=$?', ')', 'echo "$RC"']],
    ['a function that is a child shell', ['f() ( gsd_run query a || exit )', 'f', 'echo done']],
    ['a saved status that a for loop writes again', ['gsd_run query a || RC=$?', 'for RC in 0; do :; done', 'echo "$RC"']],
    ['a call in a doubled parenthesis', ['V=$((gsd_run query a || exit)', ')', 'echo done']],
  ]) {
    test(`${name}: a finding`, () => {
      assert.notDeepEqual(check(...lines).findings, []);
    });
  }

  // Each accepted handler of a capture, as its commands. A change to one of them leaves the list.
  const handlers = [
    ['rc=$?', 'echo "failed" >&2', 'exit "$rc"'],
    ['rc=$?', 'gsd_run query clear', 'exit "$rc"'],
    ['rc=$?', 'rm -f -- "$F"', 'exit 1'],
    ['echo "failed" >&2', 'exit 1'],
    ['X=unknown'],
    ['echo "failed" >&2', 'X=unknown'],
  ];
  const lines = (parts) => [`X=$(gsd_run query a) || { ${parts.join('; ')}; }`, 'echo "$X"'];
  const listed = new Set(handlers.map((parts) => parts.join('; ')));
  const variants = handlers.flatMap((parts) => [
    ...parts.map((_, at) => [...parts.slice(0, at), 'other_command', ...parts.slice(at)]),
    [...parts, 'other_command'],
    ...(parts.at(-1) === 'exit "$rc"' ? [[...parts.slice(0, -1), 'exit "$other"']] : []),
    ...(parts.at(-1).startsWith('exit ') ? [parts.slice(0, -1)] : []),
  ]).filter((parts) => parts.length && !listed.has(parts.join('; ')));

  test('each listed handler is clean and no changed one is', () => {
    for (const parts of handlers) assert.deepEqual(check(...lines(parts)).findings, [], parts.join('; '));
    for (const parts of variants) assert.notDeepEqual(check(...lines(parts)).findings, [], parts.join('; '));
  });
});

describe('gsd-call-failure (#7876): each accepted form shows the failure when bash runs it', () => {
  test('no accepted block of the grammar hides a failed call, and each documented form is accepted', async (t) => {
    if (process.platform === 'win32') return t.skip('the oracle runs the blocks in the POSIX bash of the platform');
    const dir = createTempDir('gsd-7876-oracle-');
    t.after(() => cleanup(dir));
    const { generated, accepted, missingForms, hidden } = await oracle(contract.checkShell, dir);
    assert.ok(generated > 3000 && accepted > 500, `generated ${generated}, accepted ${accepted}`);
    assert.deepEqual(missingForms, []);
    assert.deepEqual(hidden.slice(0, 20).map((run) => `status ${run.status}\n${run.block}`), []);
    assert.equal(hidden.length, 0);
  });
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

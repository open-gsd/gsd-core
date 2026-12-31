'use strict';

/**
 * Pure-core tests for the gate-predicate evaluator — #2008 / #5318.
 *
 * The evaluator is a pure, deps-injected function:
 *   evaluatePredicate(predicate, context, deps) -> { block, message, details? }
 * Malformed predicates / unknown kinds THROW (the CLI wrapper maps a throw to a
 * check-command failure so the workflow's `onError` step-1 contract applies).
 *
 * Built-in kind: `command-exit-zero` — runs a declared command via an injected
 * bounded-shell seam; exit 0 => pass, non-zero => block, timeout => block.
 *
 * Per RULESET.TESTS.boundary-coverage: exit code boundary (0/1/2), timedOut
 * true/false, message-trim boundary (MAX / MAX+1), timeout pass-through.
 * Per RULESET.TESTS.property-based-testing: command identity and environment round-trip properties (fast-check).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const { spell, ALLOWED, PAIRS, INDEPENDENT_COMMAND, INDEPENDENT_REFUSED } = require('./helpers/gate-placeholder-rows.cjs');

const {
  LEGACY_CONTEXT_PLACEHOLDER_RE,
  LegacyContextPlaceholderError,
  evaluatePredicate,
  COMMAND_EXIT_ZERO_DEFAULT_TIMEOUT_MS,
  COMMAND_MAX_OUTPUT_CHARS,
  COMMAND_MAX_LENGTH,
  EVALUATOR_KINDS,
  PHASE_ENV_NAMES,
  PHASE_REFUSAL_REASON,
} = require('../gsd-core/bin/lib/gate-predicate-evaluator.cjs');

/**
 * NOT a subprocess spawn timeout. Fixture DATA: an arbitrary declarative
 * `timeout` value (seconds) feeding a canned timedOut:true fake-shell
 * response -- the value itself is not asserted on, only the resulting
 * block/message behavior.
 */
const PREDICATE_TIMEOUT_FIXTURE_SECONDS = 5;
/**
 * NOT a subprocess spawn timeout. Fixture DATA: specifically tests the
 * predicate's own seconds-to-milliseconds conversion -- the assertion
 * below checks the converted value is exactly this times 1000.
 */
const PREDICATE_TIMEOUT_CUSTOM_SECONDS = 90;
/** NOT a subprocess spawn timeout. Fixture DATA: a declarative timeout that floors to 0 ms. */
const PREDICATE_TIMEOUT_SUB_MS_SECONDS = 0.0005;
/** NOT a subprocess spawn timeout. Fixture DATA: a deliberately-invalid (zero) declarative timeout value, proving the predicate validator rejects a non-positive timeout. */
const INVALID_PREDICATE_TIMEOUT_ZERO = 0;
/** NOT a subprocess spawn timeout. Fixture DATA: a deliberately-invalid (negative) declarative timeout value, proving the predicate validator rejects a non-positive timeout. */
const INVALID_PREDICATE_TIMEOUT_NEGATIVE = -5;

// ─── Fake bounded-shell seam ──────────────────────────────────────────────────

/** Build a fake runBoundedShell that records the invocation and returns a preset result. */
function fakeShell(preset) {
  const calls = [];
  const run = (opts) => {
    calls.push(opts);
    return {
      exitCode: preset.exitCode === undefined ? 0 : preset.exitCode,
      stdout: preset.stdout ?? '',
      stderr: preset.stderr ?? '',
      signal: preset.signal ?? null,
      timedOut: preset.timedOut ?? false,
    };
  };
  return { run, calls };
}

const baseCtx = { cwd: '/proj', phaseNumber: '03', phaseDir: '/proj/.planning/phases/03-x', phaseReqIds: 'R-1' };

/** Discover the context namespace from the actual shell seam, rather than a second name roster. */
function phaseContextVariableNames() {
  const shell = fakeShell({ exitCode: 0 });
  evaluatePredicate({ kind: 'command-exit-zero', command: 'true' }, baseCtx, { runBoundedShell: shell.run });
  assert.deepEqual(shell.calls[0].env, {
    GSD_GATE_PHASE_NUMBER: baseCtx.phaseNumber,
    GSD_GATE_PHASE_DIR: baseCtx.phaseDir,
    GSD_GATE_PHASE_REQ_IDS: baseCtx.phaseReqIds,
  });
  return Object.keys(shell.calls[0].env).map((name) => name.slice('GSD_GATE_'.length));
}

// ─── command-exit-zero: exit-code boundary (0 / 1 / 2) ─────────────────────────

describe('evaluatePredicate — command-exit-zero exit mapping', () => {
  test('exit 0 => block:false (gate passes)', () => {
    const shell = fakeShell({ exitCode: 0 });
    const res = evaluatePredicate(
      { kind: 'command-exit-zero', command: 'true' },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(res.block, false);
    assert.match(res.message, /exit/i);
  });

  test('exit 1 => block:true', () => {
    const shell = fakeShell({ exitCode: 1, stderr: 'boom' });
    const res = evaluatePredicate(
      { kind: 'command-exit-zero', command: 'false' },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(res.block, true);
    assert.match(res.message, /1/);
    assert.match(res.message, /boom/);
  });

  test('exit 2 => block:true (boundary above 1)', () => {
    const shell = fakeShell({ exitCode: 2 });
    const res = evaluatePredicate(
      { kind: 'command-exit-zero', command: 'bad' },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(res.block, true);
  });

  test('a signal-only result with a null exit code blocks', () => {
    const shell = fakeShell({ exitCode: null, signal: 'SIGKILL' });
    const result = evaluatePredicate({ kind: 'command-exit-zero', command: 'x' }, baseCtx, { runBoundedShell: shell.run });
    assert.equal(result.block, true);
    assert.equal(result.details.exitCode, null);
    assert.equal(result.details.signal, 'SIGKILL');
  });

  test('exit 127 (ENOENT) => block:true, surfaces not-found', () => {
    const shell = fakeShell({ exitCode: 127, stderr: 'sh: not found' });
    const res = evaluatePredicate(
      { kind: 'command-exit-zero', command: 'nope' },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(res.block, true);
    assert.match(res.message, /not found|127/);
  });

  test('non-zero exit with empty stderr still yields a block message', () => {
    const shell = fakeShell({ exitCode: 3, stderr: '', stdout: '' });
    const res = evaluatePredicate(
      { kind: 'command-exit-zero', command: 'x' },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(res.block, true);
    assert.match(res.message, /3/);
  });
});

// ─── timeout ──────────────────────────────────────────────────────────────────

describe('evaluatePredicate — command-exit-zero timeout', () => {
  test('timedOut => block:true with timed-out message', () => {
    const shell = fakeShell({ timedOut: true, exitCode: null, signal: 'SIGTERM' });
    const res = evaluatePredicate(
      { kind: 'command-exit-zero', command: 'sleep 100', timeout: PREDICATE_TIMEOUT_FIXTURE_SECONDS },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(res.block, true);
    assert.match(res.message, /timed out|timeout/i);
  });

  test('default timeout applied when predicate.timeout absent', () => {
    const shell = fakeShell({ exitCode: 0 });
    evaluatePredicate(
      { kind: 'command-exit-zero', command: 'true' },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(shell.calls[0].timeoutMs, COMMAND_EXIT_ZERO_DEFAULT_TIMEOUT_MS);
  });

  // A shell seam reads timeoutMs 0 as no limit.
  test('a declared timeout below 1 ms still limits the command', () => {
    const shell = fakeShell({ exitCode: 0 });
    evaluatePredicate(
      { kind: 'command-exit-zero', command: 'true', timeout: PREDICATE_TIMEOUT_SUB_MS_SECONDS },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(shell.calls[0].timeoutMs, 1);
  });

  test('custom timeout (seconds) honored and converted to ms', () => {
    const shell = fakeShell({ exitCode: 0 });
    evaluatePredicate(
      { kind: 'command-exit-zero', command: 'true', timeout: PREDICATE_TIMEOUT_CUSTOM_SECONDS },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(shell.calls[0].timeoutMs, 90_000);
  });
});

// ─── phase context transport ──────────────────────────────────────────────────

describe('evaluatePredicate — phase context environment', () => {
  test('phase values are environment data and command text is unchanged', () => {
    for (const accepted of ['echo "$PHASE_DIRECTORY"', 'echo "$PHASE_DIR_OLD"', 'echo "$GSD_GATE_PHASE_DIR"']) {
      const acceptedShell = fakeShell({ exitCode: 0 });
      evaluatePredicate({ kind: 'command-exit-zero', command: accepted }, baseCtx, { runBoundedShell: acceptedShell.run });
      assert.equal(acceptedShell.calls[0].command, accepted);
    }
    const shell = fakeShell({ exitCode: 0 });
    const command = 'echo "$GSD_GATE_PHASE_DIR" "$GSD_GATE_PHASE_NUMBER" "$GSD_GATE_PHASE_REQ_IDS"';
    evaluatePredicate(
      { kind: 'command-exit-zero', command },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(shell.calls[0].command, command);
    assert.deepEqual(shell.calls[0].env, {
      GSD_GATE_PHASE_NUMBER: baseCtx.phaseNumber,
      GSD_GATE_PHASE_DIR: baseCtx.phaseDir,
      GSD_GATE_PHASE_REQ_IDS: baseCtx.phaseReqIds,
    });
  });

  test('missing phase values are explicit empty environment values', () => {
    const shell = fakeShell({ exitCode: 0 });
    evaluatePredicate(
      { kind: 'command-exit-zero', command: 'echo "$GSD_GATE_PHASE_REQ_IDS"' },
      { cwd: '/proj' },
      { runBoundedShell: shell.run },
    );
    assert.deepEqual(shell.calls[0].env, {
      GSD_GATE_PHASE_NUMBER: '', GSD_GATE_PHASE_DIR: '', GSD_GATE_PHASE_REQ_IDS: '',
    });
  });

  describe('every placeholder must be provably in plain double quotes (a conservative refusal)', () => {
    const ctx = { cwd: '/proj', phaseNumber: '01', phaseDir: '/a b', phaseReqIds: 'R-1' };
    const run = (command) => evaluatePredicate({ kind: 'command-exit-zero', command }, ctx, { runBoundedShell: fakeShell({ exitCode: 0 }).run });
    // `@` is the braced placeholder `${NAME}`, `%` the bare `$NAME`; each row runs once per placeholder name.
    const REFUSED = [
      'echo @',
      'echo %',
      "echo '@'",
      "echo '%'",
      "echo $'@'",
      'echo \\@',
      'echo "\\@"',
      'echo "$$@"',
      'echo "$%"',
      'echo "$(ls -A "@")"',
      'echo "`ls "@"`"',
      'echo "`echo \'@\'`"',
      'cat <<EOF\n@\nEOF',
      "cat <<'EOF'\n@\nEOF",
      'cat <<<"@"',
      'echo "${x:-\'@\'}"',
      'echo "${x:-"@"}"',
      "echo \"${x#'@'}\"",
      'for id in %; do :; done',
      'test -d "@" && for id in @; do :; done',
      // A double-quoted placeholder in the text a consumer parses again: the value would run as code.
      'sh -c "test -e @"',
      'sh -ec "test -e @"',
      'bash -o pipefail -c "test -e @"',
      '/bin/sh -c -e "test -e @"',
      'sh -c -o pipefail "test -e @"',
      'bash -eo pipefail -c "test -e @"',
      'bash -euo pipefail -c "test -e @"',
      'bash -c -eo pipefail "echo @"',
      'bash -oe pipefail -c "test -e @"',
      'bash -oo pipefail errexit -c "test -e @"',
      'bash --noprofile -c "test -e @"',
      'sh -c +e "test -e @"',
      'eval "test -e @"',
      'eval echo "@"',
      'trap "rm @" EXIT',
      'python3 -c "print(@)"',
      'awk -v n=1 "@"',
      'watch echo "@"',
      'echo "@" | sh',
      'source <(echo "@")',
      '[[ "@" -eq 1 ]]',
      '(( n = "@" ))',
      'let "x=@"',
      'test -v "@"',
      'printf x | xargs sh -c "test -e @"',
      'find . -exec sh -c "test -e @" \\;',
      'echo "@" | xargs ls',
      'echo "@" | xargs -n 10 ls',
      'echo "@" | xargs --replace ls -0',
      'test -d "@" && echo "@" | xargs ls',
      `sh -${'e'.repeat(15)}c "test -e @"`,
      `sh -${'e'.repeat(16)}c "test -e @"`,
      `sh -${'e'.repeat(17)}c "test -e @"`,
      `sh -${'e'.repeat(40)}c "test -e @"`,
      '"eval" "test -e @"',
      '\\sh -c "test -e @"',
      "'bash' -c \"test -e @\"",
      'eval echo 2>&1 "@"',
      'sh 2>&1 -c "test -e @"',
      'trap 2>&1 "rm @" EXIT',
      'eval echo >| out "@"',
      'eval echo <(true) "@"',
      'eval echo 0<&3 "@"',
      'eval cat <&3 "@"',
      'sh -ac "test -e @"',
      'sh -zc "test -e @"',
      'sh -Ac "test -e @"',
      'sh -Zc "test -e @"',
      'sh -Cc "test -e @"',
      'sh > out -c "test -e @"',
      'sh 2> /dev/null -c "test -e @"',
      'sh < /dev/null -c "test -e @"',
      'sh >| out -c "test -e @"',
      'ksh -c "test -e @"',
      'zsh -c "test -e @"',
      'ash -c "test -e @"',
      'echo "@" | xargs -ed ls',
      'echo "@" | xargs -id ls',
      'echo "@" | xargs -ld ls',
      'echo "@" | xargs -L 1 ls',
      'echo "@" | xargs -E x ls',
      'echo "@" | xargs -a f ls',
      'echo "@" | xargs --max-procs 2 ls',
      'echo "@" | xargs --max-lines 1 ls',
      'echo "@" | xargs --max-chars 9 ls',
      'echo "@" | xargs --arg-file f ls',
      'echo "@" | xargs -- ls',
      'echo "@" | xargs -- -0',
      'if true; then eval "@"; fi',
      '{ trap "@" EXIT; }',
      'A="x y" eval "@"',
      'A="" eval "@"',
      '! eval "@"',
      'while true; do eval "@"; done',
      'if false; then :; elif eval "@"; then :; fi',
      'if false; then :; else eval "@"; fi',
      'until eval "@"; do :; done',
      'while eval "@"; do :; done',
      'time eval "@"',
      'echo a | xargs ls "@"',
      'if true; then xargs ls "@"; fi',
      'A="x y" xargs ls "@"',
      "sh -c 'echo \"$1\" | xargs ls' sh \"@\"",
      // Single-quoted script text is read on its own: an unquoted or `$(`-nested use in it splits or runs, and a marker in dead text is no variable.
      "sh -c 'test -d @'", "sh -c 'test -d %'", "eval 'echo @'", "trap 'rm @' EXIT", "sh -c 'echo \"$(ls \"@\")\"'", "sh -c 'echo \"@\" | xargs ls'", "sh -c 'echo \"@\"' | xargs ls",
      "sh -c 'x' sh '@'", "sh script.sh '@'", "eval true; echo '@'", "echo '@' | sh -c 'cat'", "sh -c 'x'; echo '@'",
      "echo '\"@\"'", "sh -c 'x' sh '\"@\"'", "sh script.sh '\"@\"'",
      'echo "$\\\n(echo \'@\')"',
      "cat <\\\n<'EOF'\n\"@\"\nEOF",
      // An offset, a subscript and an indirection: the shell evaluates the value there (`a[$(cmd)]`), and `${!X}` reads it as a name.
      'echo "${y:@}"', 'echo "${arr[@]}"', 'test "${a[%]}"', 'echo "${!%}"',
    ];
    const unprovable = (name) => ({ reason: PHASE_REFUSAL_REASON.UNPROVABLE_PLACEHOLDER, placeholder: name });

    test('a placeholder outside plain double quotes, or after a construct the check does not read, throws and names it', () => {
      for (const name of PHASE_ENV_NAMES) {
        for (const template of REFUSED) {
          assert.throws(() => run(spell(template, name)), unprovable(name), JSON.stringify(template));
        }
      }
    });
    test('an indirect ${!NAME} and a length ${#NAME} are refused: no expansion form is read', () => {
      for (const name of PHASE_ENV_NAMES) {
        for (const form of ['!', '#']) assert.throws(() => run(`echo "${'$'}{${form}${name}}"`), unprovable(name));
        assert.throws(() => run(`echo ${'$'}{!${name}}`), unprovable(name));
      }
    });
    test('a similar name, a construct without a placeholder and a non-GSD variable throw nothing', () => {
      for (const command of [
        "echo '${GSD_GATE_PHASE_DIR_X}' '$GSD_GATE_PHASE_DIRX' '${HOME}'",
        'echo "$(date)" `date` $HOME ${HOME}',
        "cat <<'EOF'\nx\nEOF",
        '# a comment\necho ok',
        "echo \"${GSD_GATE_PHASE_DIR_X}\" $'x'",
      ]) {
        assert.doesNotThrow(() => run(command), JSON.stringify(command));
      }
    });
    test('each rewrite that ADR-2008 and gate-predicates.md give for a refused command passes, and the original throws', () => {
      for (const { refused, rewrite } of PAIRS) {
        assert.throws(() => run(refused), { reason: PHASE_REFUSAL_REASON.UNPROVABLE_PLACEHOLDER }, refused);
        assert.doesNotThrow(() => run(rewrite), rewrite);
      }
    });
    test('every ALLOWED row passes the check', () => {
      for (const name of PHASE_ENV_NAMES) {
        for (const template of ALLOWED) {
          assert.doesNotThrow(() => run(spell(template, name)), JSON.stringify(template));
        }
      }
    });
    test('a backslash-newline pair refuses the text, whatever run of backslashes holds it', () => {
      for (const name of PHASE_ENV_NAMES) {
        for (const backslashes of [1, 2, 3]) {
          const command = spell(`echo a${'\\'.repeat(backslashes)}\n#b "@"`, name);
          assert.throws(() => run(command), unprovable(name), JSON.stringify(command));
        }
      }
    });
  });

  test('each retired context spelling is rejected before execution, including quoted forms', () => {
    for (const name of phaseContextVariableNames()) {
      for (const spelling of [
        `\${${name}}`,
        `$${name}`,
        `\${${name}:-fallback}`,
        `\${${name}%/*}`,
        `\${#${name}}`,
        `\${!${name}}`,
      ]) {
        for (const quote of ['', "'", '"']) {
          const shell = fakeShell({ exitCode: 0 });
          assert.throws(
            () => evaluatePredicate(
              { kind: 'command-exit-zero', command: 'check ' + quote + spelling + quote },
              baseCtx,
              { runBoundedShell: shell.run },
            ),
            (err) => {
              assert.ok(err instanceof LegacyContextPlaceholderError);
              assert.deepEqual({ retired: err.retired, replacement: err.replacement }, { retired: name, replacement: 'GSD_GATE_' + name });
              return true;
            },
          );
          assert.deepEqual(shell.calls, []);
        }
      }
    }
  });
});

// ─── output trimming ──────────────────────────────────────────────────────────

describe('evaluatePredicate — message trimming', () => {
  test('stderr longer than COMMAND_MAX_OUTPUT_CHARS is trimmed', () => {
    const long = 'E'.repeat(COMMAND_MAX_OUTPUT_CHARS + 50);
    const shell = fakeShell({ exitCode: 1, stderr: long });
    const res = evaluatePredicate(
      { kind: 'command-exit-zero', command: 'x' },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(res.block, true);
    assert.equal(res.message.length, COMMAND_MAX_OUTPUT_CHARS);
  });

  test('stderr exactly at COMMAND_MAX_OUTPUT_CHARS is trimmed to fit the exit prefix (boundary)', () => {
    const exact = 'E'.repeat(COMMAND_MAX_OUTPUT_CHARS);
    const shell = fakeShell({ exitCode: 1, stderr: exact });
    const res = evaluatePredicate(
      { kind: 'command-exit-zero', command: 'x' },
      baseCtx,
      { runBoundedShell: shell.run },
    );
    assert.equal(res.message.length, COMMAND_MAX_OUTPUT_CHARS);
  });

  // #5593: ADR-2008 says the message keeps the TAIL of the output (errors land last).
  const run = (shellResult, command = 'x') => evaluatePredicate(
    { kind: 'command-exit-zero', command },
    baseCtx,
    { runBoundedShell: fakeShell(shellResult).run },
  );

  const exitPrefix = (code) => `command exited ${code}: `;
  const TIMEOUT_PREFIX = 'command timed out after 30s: ';

  const assertCappedTail = (res, prefix, filler) => {
    const tail = filler.repeat(COMMAND_MAX_OUTPUT_CHARS - prefix.length - 'MARKER'.length) + 'MARKER';
    assert.equal(res.message, prefix + tail);
  };

  test('non-zero exit keeps the stderr tail and the exit prefix within the cap', () => {
    assertCappedTail(run({ exitCode: 3, stderr: 'E'.repeat(COMMAND_MAX_OUTPUT_CHARS + 50) + 'MARKER' }), exitPrefix(3), 'E');
  });

  test('non-zero exit keeps the stdout tail when stderr is empty', () => {
    assertCappedTail(
      run({ exitCode: 2, stderr: '', stdout: 'O'.repeat(COMMAND_MAX_OUTPUT_CHARS + 50) + 'MARKER' }),
      exitPrefix(2),
      'O',
    );
  });

  test('timeout keeps the stderr tail and the timeout prefix within the cap', () => {
    assertCappedTail(
      run({ timedOut: true, exitCode: null, stderr: 'E'.repeat(COMMAND_MAX_OUTPUT_CHARS + 50) + 'MARKER' }),
      TIMEOUT_PREFIX,
      'E',
    );
  });

  // A value that starts with "-" is one word, but a command reads it as an option (`find "-delete"`).
  test('a phase value that starts with "-" is unevaluable and never reaches the shell (#5482)', () => {
    const shell = fakeShell({ exitCode: 0 });
    assert.throws(
      () => evaluatePredicate(
        { kind: 'command-exit-zero', command: 'find "$GSD_GATE_PHASE_NUMBER" -name x' },
        { ...baseCtx, phaseNumber: '-delete' },
        { runBoundedShell: shell.run },
      ),
      { reason: PHASE_REFUSAL_REASON.OPTION_LIKE_VALUE, placeholder: 'GSD_GATE_PHASE_NUMBER' },
    );
    assert.equal(shell.calls.length, 0);
  });

  test('a gate command written before the check stays accepted', () => {
    const shell = fakeShell({ exitCode: 0 });
    evaluatePredicate({ kind: 'command-exit-zero', command: INDEPENDENT_COMMAND }, baseCtx, { runBoundedShell: shell.run });
    assert.equal(shell.calls.length, 1);
  });

  test('a workflow command with other quotes and a second variable is unevaluable', () => {
    const shell = fakeShell({ exitCode: 0 });
    assert.throws(
      () => evaluatePredicate({ kind: 'command-exit-zero', command: INDEPENDENT_REFUSED }, baseCtx, { runBoundedShell: shell.run }),
      { reason: PHASE_REFUSAL_REASON.UNPROVABLE_PLACEHOLDER },
    );
    assert.equal(shell.calls.length, 0);
  });

  test('the refusal reasons are a closed set', () => {
    assert.deepEqual(Object.keys(PHASE_REFUSAL_REASON).sort(), ['OPTION_LIKE_VALUE', 'UNPROVABLE_PLACEHOLDER']);
  });

  test('timeout with empty stderr keeps the HEAD of a long command (program name survives)', () => {
    const command = 'myprog --flag ' + 'a'.repeat(COMMAND_MAX_OUTPUT_CHARS) + ' TAILEND';
    const res = run({ timedOut: true, exitCode: null, stderr: '' }, command);
    const head = command.slice(0, COMMAND_MAX_OUTPUT_CHARS - TIMEOUT_PREFIX.length);
    assert.equal(res.message, TIMEOUT_PREFIX + head);
  });

  test('tail cut between an emoji surrogate pair drops the orphaned low surrogate', () => {
    const prefix = exitPrefix(3);
    const budget = COMMAND_MAX_OUTPUT_CHARS - prefix.length;
    // slice(-budget) starts exactly on the emoji's low surrogate.
    const stderr = 'E'.repeat(10) + '\u{1F600}' + 'T'.repeat(budget - 7) + 'MARKER';
    const tail = run({ exitCode: 3, stderr }).message.slice(prefix.length);
    assert.equal(tail, 'T'.repeat(budget - 7) + 'MARKER');
  });

  // prefix.length + output.length at {cap-1, cap, cap+1}: only cap+1 may cut, and by exactly one char.
  for (const [label, prefix, mk] of [
    ['non-zero exit', exitPrefix(3), (stderr) => ({ exitCode: 3, stderr })],
    ['timeout', TIMEOUT_PREFIX, (stderr) => ({ timedOut: true, exitCode: null, stderr })],
  ]) {
    for (const delta of [-1, 0, 1]) {
      test(`${label}: prefix + output length = cap${delta >= 0 ? '+' : ''}${delta}`, () => {
        const len = COMMAND_MAX_OUTPUT_CHARS - prefix.length + delta;
        const out = 'a'.repeat(len - 1) + 'Z';
        const { message } = run(mk(out));
        assert.equal(message.length, Math.min(prefix.length + len, COMMAND_MAX_OUTPUT_CHARS));
        assert.equal(message, prefix + out.slice(-(COMMAND_MAX_OUTPUT_CHARS - prefix.length)));
      });
    }
  }

  test('timeout with empty stderr does not end on a lone high surrogate', () => {
    const prefix = TIMEOUT_PREFIX;
    const budget = COMMAND_MAX_OUTPUT_CHARS - prefix.length;
    const command = 'a'.repeat(budget - 1) + '\u{1F600}tail';
    const { message } = run({ timedOut: true, exitCode: null, stderr: '' }, command);
    assert.ok(!/[\uD800-\uDBFF]$/.test(message));
    assert.ok(message.length <= COMMAND_MAX_OUTPUT_CHARS);
  });

  test('timeout with empty stderr keeps a short command that genuinely ends in a lone high surrogate', () => {
    const command = 'echo \uD83D';
    assert.equal(run({ timedOut: true, exitCode: null, stderr: '' }, command).message, `${TIMEOUT_PREFIX}${command}`);
  });

  // Head branch (timeout, empty stderr): prefix + command length at {cap-1, cap, cap+1}; only cap+1 may cut.
  for (const delta of [-1, 0, 1]) {
    test(`timeout head: prefix + command length = cap${delta >= 0 ? '+' : ''}${delta}`, () => {
      const prefix = TIMEOUT_PREFIX;
      const len = COMMAND_MAX_OUTPUT_CHARS - prefix.length + delta;
      const command = 'A' + 'a'.repeat(len - 1);
      const { message } = run({ timedOut: true, exitCode: null, stderr: '' }, command);
      assert.equal(message, prefix + command.slice(0, COMMAND_MAX_OUTPUT_CHARS - prefix.length));
      assert.equal(message.length, Math.min(prefix.length + len, COMMAND_MAX_OUTPUT_CHARS));
    });
  }

  test('property: message never exceeds the cap and keeps the output tail', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: 'binary', maxLength: COMMAND_MAX_OUTPUT_CHARS + 200 }),
        fc.integer({ min: 1, max: 255 }),
        (output, exitCode) => {
          const { message } = run({ exitCode, stderr: output });
          const prefix = exitPrefix(exitCode);
          if (message.length > COMMAND_MAX_OUTPUT_CHARS) return false;
          if (output.trim() === '') return message === `command exited ${exitCode}`;
          const kept = message.slice(prefix.length);
          // a cut may drop one orphaned low surrogate, never more
          return output.endsWith(kept) && (kept.length === output.length || kept.length >= COMMAND_MAX_OUTPUT_CHARS - prefix.length - 1);
        },
      ),
    );
  });

  // Well-formed input (astral chars make cuts land mid-pair) must yield a well-formed message on every path.
  const wellFormed = fc.string({
    unit: fc.constantFrom('a', 'b', '\u{1F600}'),
    minLength: COMMAND_MAX_OUTPUT_CHARS - 40,
    maxLength: COMMAND_MAX_OUTPUT_CHARS + 40,
  });

  test('property: a cut never leaves a lone surrogate on any path (exit/stdout/timeout stderr/timeout head)', () => {
    fc.assert(
      fc.property(wellFormed, (text) => {
        for (const [shell, command] of [
          [{ exitCode: 3, stderr: text }],
          [{ exitCode: 3, stderr: '', stdout: text }],
          [{ timedOut: true, exitCode: null, stderr: text }],
          [{ timedOut: true, exitCode: null, stderr: '' }, text],
        ]) {
          const { message } = run(shell, command);
          if (message.length > COMMAND_MAX_OUTPUT_CHARS || !message.isWellFormed()) return false;
        }
        return true;
      }),
    );
  });

  test('property: timeout stderr and stdout fallback keep the output tail within the cap', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', minLength: 1, maxLength: COMMAND_MAX_OUTPUT_CHARS + 200 }).filter((o) => o.trim() !== ''), (output) => {
        for (const [shell, prefix] of [
          [{ timedOut: true, exitCode: null, stderr: output }, TIMEOUT_PREFIX],
          [{ exitCode: 3, stderr: '', stdout: output }, exitPrefix(3)],
        ]) {
          const { message } = run(shell);
          const kept = message.slice(prefix.length);
          if (message.length > COMMAND_MAX_OUTPUT_CHARS || !message.startsWith(prefix) || !output.endsWith(kept)) return false;
          // the whole tail that fits is kept (a cut may drop one orphaned low surrogate)
          if (kept.length !== output.length && kept.length < COMMAND_MAX_OUTPUT_CHARS - prefix.length - 1) return false;
        }
        return true;
      }),
    );
  });

  test('whitespace-only stderr falls back to stdout on exit', () => {
    assert.equal(run({ exitCode: 1, stderr: ' \n', stdout: 'real error' }).message, `${exitPrefix(1)}real error`);
  });

  test('whitespace-only stderr on timeout shows the command head, not stdout', () => {
    assert.equal(
      run({ timedOut: true, exitCode: null, stderr: '\t\n', stdout: 'ignored' }, 'myprog').message,
      `${TIMEOUT_PREFIX}myprog`,
    );
  });

  test('whitespace-only stderr and stdout give the bare exit message', () => {
    assert.equal(run({ exitCode: 1, stderr: ' ', stdout: '\n' }).message, 'command exited 1');
  });

  test('oversized prefix never pushes the message over the cap', () => {
    const code = 'x'.repeat(COMMAND_MAX_OUTPUT_CHARS + 5);
    const { message } = run({ exitCode: code, stderr: 'boom' });
    assert.equal(message, `command exited ${code}: `.slice(0, COMMAND_MAX_OUTPUT_CHARS));
  });

  test('prefix at cap-1, cap and cap+1 units: one text unit, prefix whole, prefix cut', () => {
    const codeFor = (prefixLen) => 'x'.repeat(prefixLen - exitPrefix('').length);
    const at = (prefixLen) => run({ exitCode: codeFor(prefixLen), stderr: 'boom' }).message;
    const cap = COMMAND_MAX_OUTPUT_CHARS;
    assert.equal(at(cap - 1), exitPrefix(codeFor(cap - 1)) + 'm');
    assert.equal(at(cap), exitPrefix(codeFor(cap)));
    assert.equal(at(cap + 1), exitPrefix(codeFor(cap + 1)).slice(0, cap));
  });

  test('short output is kept whole after the prefix', () => {
    assert.equal(run({ exitCode: 1, stderr: 'boom' }).message, `${exitPrefix(1)}boom`);
  });

  test('empty output yields no colon', () => {
    assert.equal(run({ exitCode: 1, stderr: '', stdout: '' }).message, 'command exited 1');
  });
});

// ─── malformed predicate / fail-closed ────────────────────────────────────────

describe('evaluatePredicate — malformed predicate throws (maps to check-cmd failure)', () => {
  test('missing command throws', () => {
    assert.throws(
      () => evaluatePredicate({ kind: 'command-exit-zero' }, baseCtx, { runBoundedShell: fakeShell({}).run }),
      /command/i,
    );
  });

  test('non-string command throws', () => {
    assert.throws(
      () => evaluatePredicate({ kind: 'command-exit-zero', command: 42 }, baseCtx, { runBoundedShell: fakeShell({}).run }),
      /command/i,
    );
  });

  test('empty-string command throws', () => {
    assert.throws(
      () => evaluatePredicate({ kind: 'command-exit-zero', command: '   ' }, baseCtx, { runBoundedShell: fakeShell({}).run }),
      /command/i,
    );
  });

  test('command-length boundary accepts max-1 and max without rewriting', () => {
    for (const length of [COMMAND_MAX_LENGTH - 1, COMMAND_MAX_LENGTH]) {
      const shell = fakeShell({ exitCode: 0 });
      const command = 'x'.repeat(length);
      evaluatePredicate({ kind: 'command-exit-zero', command }, baseCtx, { runBoundedShell: shell.run });
      assert.equal(shell.calls[0].command, command);
    }
  });

  test('oversized command throws (ARGV-overflow guard)', () => {
    const huge = 'a'.repeat(COMMAND_MAX_LENGTH + 1);
    assert.throws(
      () => evaluatePredicate({ kind: 'command-exit-zero', command: huge }, baseCtx, { runBoundedShell: fakeShell({}).run }),
      /max length/i,
    );
  });

  test('non-positive timeout throws', () => {
    assert.throws(
      () => evaluatePredicate({ kind: 'command-exit-zero', command: 'x', timeout: INVALID_PREDICATE_TIMEOUT_ZERO }, baseCtx, { runBoundedShell: fakeShell({}).run }),
      /timeout/i,
    );
    assert.throws(
      () => evaluatePredicate({ kind: 'command-exit-zero', command: 'x', timeout: INVALID_PREDICATE_TIMEOUT_NEGATIVE }, baseCtx, { runBoundedShell: fakeShell({}).run }),
      /timeout/i,
    );
  });

  test('non-finite timeout throws', () => {
    assert.throws(
      () => evaluatePredicate({ kind: 'command-exit-zero', command: 'x', timeout: 'forever' }, baseCtx, { runBoundedShell: fakeShell({}).run }),
      /timeout/i,
    );
  });

  test('unknown kind throws', () => {
    assert.throws(
      () => evaluatePredicate({ kind: 'no-such-kind', command: 'x' }, baseCtx, { runBoundedShell: fakeShell({}).run }),
      /kind|unknown|no-such-kind/i,
    );
  });

  test('predicate not an object throws', () => {
    assert.throws(
      () => evaluatePredicate('nope', baseCtx, { runBoundedShell: fakeShell({}).run }),
      /predicate/i,
    );
  });
});

// ─── contract surface ─────────────────────────────────────────────────────────

describe('evaluatePredicate — exported contract surface', () => {
  test('EVALUATOR_KINDS advertises every built-in predicate kind', () => {
    assert.ok(Array.isArray(EVALUATOR_KINDS));
    assert.ok(EVALUATOR_KINDS.includes('command-exit-zero'));
    assert.ok(EVALUATOR_KINDS.includes('artifact-frontmatter-equals'));
  });

  test('default timeout is 30s', () => {
    assert.equal(COMMAND_EXIT_ZERO_DEFAULT_TIMEOUT_MS, 30_000);
  });

  test('cwd is passed through to the shell seam', () => {
    const shell = fakeShell({ exitCode: 0 });
    evaluatePredicate(
      { kind: 'command-exit-zero', command: 'true' },
      { cwd: '/custom/proj' },
      { runBoundedShell: shell.run },
    );
    assert.equal(shell.calls[0].cwd, '/custom/proj');
  });
});

// ─── properties: command identity and context round-trip ───────────────────────

describe('evaluatePredicate — phase transport properties (fast-check)', () => {
  test('accepted commands are byte-for-byte identical regardless of context', () => {
    fc.assert(fc.property(
      fc.string({ minLength: 1, maxLength: 80 }).filter((s) => s.trim().length > 0 && !LEGACY_CONTEXT_PLACEHOLDER_RE.test(s)),
      fc.option(fc.string({ maxLength: 80 }), { nil: undefined }),
      fc.option(fc.string({ maxLength: 80 }), { nil: undefined }),
      fc.option(fc.string({ maxLength: 80 }), { nil: undefined }),
      (command, phaseNumber, phaseDir, phaseReqIds) => {
        const shell = fakeShell({ exitCode: 0 });
        evaluatePredicate(
          { kind: 'command-exit-zero', command },
          { cwd: '/proj', phaseNumber, phaseDir, phaseReqIds },
          { runBoundedShell: shell.run },
        );
        assert.equal(shell.calls[0].command, command);
        assert.deepEqual(shell.calls[0].env, {
          GSD_GATE_PHASE_NUMBER: phaseNumber ?? '',
          GSD_GATE_PHASE_DIR: phaseDir ?? '',
          GSD_GATE_PHASE_REQ_IDS: phaseReqIds ?? '',
        });
      },
    ), { numRuns: 100 });
  });

  // The ctx field behind each placeholder: one loop covers every name, so a new placeholder cannot skip the property.
  const CTX_FIELD = { GSD_GATE_PHASE_NUMBER: 'phaseNumber', GSD_GATE_PHASE_DIR: 'phaseDir', GSD_GATE_PHASE_REQ_IDS: 'phaseReqIds' };

  for (const name of PHASE_ENV_NAMES) {
    test(`${name}: any value reaches the environment and never the command text`, () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 40 }).filter((v) => !v.startsWith('-')), (value) => {
          const shell = fakeShell({ exitCode: 0 });
          evaluatePredicate(
            { kind: 'command-exit-zero', command: `echo "\${${name}}"` },
            { ...baseCtx, [CTX_FIELD[name]]: value },
            { runBoundedShell: shell.run },
          );
          assert.equal(shell.calls[0].env[name], value);
          assert.equal(shell.calls[0].command, `echo "\${${name}}"`);
        }),
      );
    });
  }
});

describe('predicate kinds (#7971)', () => {
  const { COMMAND_KINDS } = require('../gsd-core/bin/lib/gate-predicate-evaluator.cjs');
  // A new kind must join one of the two lists: the trust gate discloses each command kind.
  const READ_ONLY_KINDS = ['artifact-frontmatter-equals'];

  test('each evaluator kind is classified as command or read-only', () => {
    assert.ok(Object.isFrozen(COMMAND_KINDS));
    assert.deepEqual([...COMMAND_KINDS], ['command-exit-zero']);
    assert.deepEqual([...COMMAND_KINDS, ...READ_ONLY_KINDS].sort(), [...EVALUATOR_KINDS].sort());
  });

  test('a kind starts the shell only when it is a command kind', () => {
    for (const kind of EVALUATOR_KINDS) {
      const shell = fakeShell({ exitCode: 0 });
      evaluatePredicate(
        { kind, command: 'true', artifact: 'X.md', field: 'status', equals: 'ok' },
        baseCtx,
        { runBoundedShell: shell.run, findPhaseArtifact: () => [], readFrontmatter: () => ({}) },
      );
      assert.equal(shell.calls.length > 0, COMMAND_KINDS.includes(kind), kind);
    }
  });

  test('a kind that names an inherited object property is an unknown kind', () => {
    for (const kind of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      assert.throws(
        () => evaluatePredicate({ kind }, baseCtx, { runBoundedShell: fakeShell({}).run }),
        /Unknown predicate kind/,
        kind,
      );
    }
  });
});

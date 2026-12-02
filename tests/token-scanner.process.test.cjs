'use strict';

// #5482: bash is the oracle for `firstUnprovenMarker`; the spawning cases live apart from tests/token-scanner.test.cjs.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { isDeepStrictEqual } = require('node:util');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { oracleLines, runShellText } = require('./helpers/oracle-shell.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { firstUnprovenMarker } = require('../gsd-core/bin/lib/token-scanner.cjs');

describe('firstUnprovenMarker against the real shell', () => {
  const MARKER = /\$\{?(GSD_MARK)\b/;
  const first = (template) => firstUnprovenMarker(template.replaceAll('@', '${GSD_MARK}'), MARKER);

  // Its own row here: a PowerShell word in tests/token-scanner.test.cjs would add that file to the Windows conformance tier.
  test('a PowerShell command string is code: its word is refused, its script path is not', () => {
    assert.equal(first('pwsh -c "@"'), 'GSD_MARK');
    assert.equal(first('pwsh check.ps1 "@"'), undefined);
  });

  test('a backslash-newline pair is deleted after an odd run of backslashes only: the real shell and the scan agree', () => {
    // 0 to 3 backslashes before the newline, then one row where a deleted pair is followed by an even run.
    const ROWS = [
      ['a\n#b', ['a', ''], 'GSD_MARK'],
      ['a\\\n#b', ['a#b', ''], undefined],
      ['a\\\\\n#b', ['a\\', ''], 'GSD_MARK'],
      ['a\\\\\\\n#b', ['a\\#b', ''], undefined],
      ['a\\\n\\\\\n#b', ['a\\', ''], 'GSD_MARK'],
    ];
    const env = isolatedEnv({ home: os.tmpdir() });
    for (const [text, printed, refused] of ROWS) {
      assert.deepStrictEqual(oracleLines(`printf '%s\\n' ${text}`, { interpreter: 'bash', env }), printed, JSON.stringify(text));
      assert.equal(first(`echo ${text} "@"`), refused, JSON.stringify(text));
    }
  });

  describe('property: no marker that the real shell leaves literal is accepted', () => {
    // `@` is the marker; a literal one shows its name in the real shell's stdout. The fragments use bash syntax
    // (`$'..'`, `<<<`), so each must run clean in `bash` on its own: a syntax error would skip the assertion.
    const FRAGMENTS = [
      'echo @', "echo '@'", "echo $'a\\'b @'", "cat <<'EOF'\n@\nEOF", 'cat <<"EOF"\n@\nEOF', 'cat <<\\EOF\n@\nEOF',
      "echo $(echo '@')", 'echo "it\'s @"', "# it's @", "cat <<EOF\nit's @\nEOF", "echo `echo \"it's @\"`", 'echo $((1<<2)) "@"',
      'echo "${x:-"it\'s"}" \'@\'', 'echo "${x:-"it\'s"}" "@"', 'echo "$(case $v in (a) echo "it\'s";; esac)" \'@\'',
      'echo "$(echo case) it\'s" "@"', 'echo $(( (1<<2) ))\necho \'@\'', 'echo "${x:-\'@\'}"', "cat <<-EOF\n\tit's @\n\tEOF",
      "cat << 'EOF'\n@\nEOF", "cat <<<'@'", 'cat <<<"@"',
      'echo it\\\'s "@"', 'echo "a\\"b @"', "echo a#b '@'", "echo x;# it's @", "cat <<'a\\b'\n@\na\\b",
      "cat <<EOF\n\tEOF\nit's @\nEOF", "cat <<EOF # it's\nbody it's @\nEOF", "echo '\\' '@'", 'echo ${x:-\'@\'}', 'echo "${x%% #*}" \'@\'',
      "echo $(:)#'@'", "(:)# it's @", 'echo "$(echo $((1)))" \'@\'',
      'echo \\@', 'echo "\\@"', 'echo "$$@"', 'echo "${GSD_MARK#\'@\'}"', 'echo ">#@"', 'echo "a"\'@\'', 'echo "$(echo "@")"',
      'echo "$\\\n(echo \'@\')"', "cat <\\\n<'EOF'\n\"@\"\nEOF",
    ];
    const env = isolatedEnv({ home: os.tmpdir(), override: { GSD_MARK: 'SENT' } });
    const probe = (command) => runShellText(command, { interpreter: 'bash', env });
    test('each fragment runs clean in the oracle shell, so no combination is silenced by a syntax error', () => {
      const failed = FRAGMENTS.filter((text) => probe(text.replaceAll('@', '${GSD_MARK}')).exitCode !== 0);
      assert.deepStrictEqual(failed, []);
    });
    test('each fragment also runs inside the oracle wrapper, so no draw of the property throws', () => {
      // A here-document that never ends would swallow the wrapper's closing brace; that is a failed oracle shell.
      const broken = FRAGMENTS.filter((text) => {
        try { oracleLines(text.replaceAll('@', '${GSD_MARK}'), { interpreter: 'bash', env }); return false; } catch { return true; }
      });
      assert.deepStrictEqual(broken, []);
    });
    test('a fragment that breaks the wrapper is a failed oracle shell, not a JSON error', () => {
      assert.throws(() => oracleLines("cat <<'ab\n${GSD_MARK}'", { interpreter: 'bash', env }), /oracle shell failed/);
      assert.throws(() => oracleLines('if', { interpreter: 'bash', env }), /oracle shell failed/);
    });
    test('a shell that cannot start is a failed oracle shell, not an empty answer', () => {
      assert.throws(() => oracleLines('echo x', { interpreter: 'gsd-no-such-shell', env }), /oracle shell failed/);
    });
    test('the oracle returns the output of a command that exits non-zero, and the text byte-exact', () => {
      assert.deepStrictEqual(oracleLines('echo a; false', { interpreter: 'bash', env }), ['a', '']);
      assert.deepStrictEqual(oracleLines("printf '%s\\n' a\\\\\n#b", { interpreter: 'bash', env }), ['a\\', '']);
    });
    test('the oracle prints a literal marker by name and an expanded one by value', () => {
      assert.deepStrictEqual(oracleLines("echo '${GSD_MARK}'", { interpreter: 'bash', env }), ['${GSD_MARK}', '']);
      assert.deepStrictEqual(oracleLines('echo "${GSD_MARK}"', { interpreter: 'bash', env }), ['SENT', '']);
    });
    test('every combination with a literal marker is refused', () => {
      fc.assert(
        fc.property(fc.array(fc.constantFrom(...FRAGMENTS), { minLength: 1, maxLength: 5 }), (picked) => {
          const command = picked.map((text) => text.replaceAll('@', '${GSD_MARK}')).join('\n');
          // A marker that is only a plain expanded value prints what its value would: the same command with 'SENT' written out.
          const written = command.replaceAll('${GSD_MARK}', 'SENT');
          if (!isDeepStrictEqual(oracleLines(command, { interpreter: 'bash', env }), oracleLines(written, { interpreter: 'bash', env }))) assert.notEqual(firstUnprovenMarker(command, MARKER), undefined, command);
        }),
        // Two oracle shells per run (the command and its written-out form), each a bash process: a small count.
        { numRuns: 30 },
      );
    });
  });

  describe('property: no marker that a consumer runs as code is accepted', () => {
    // The marker's value is `a$(echo RAN)`. A shell that only expands it prints that text; one that parses it
    // again runs the substitution and prints `aRAN`. The real shell is the oracle, as in the property above.
    const CONSUMERS = [
      'eval "echo @"', 'eval "echo \\"@\\""', 'sh -c "echo @"', 'bash -c "echo @"', 'sh -ec "echo @"', 'sh -o pipefail -c "echo @"',
      'bash -eo pipefail -c "echo @"', 'bash -c -eo pipefail "echo @"', 'bash -oo pipefail errexit -c "echo @"',
      'command eval "echo @"', 'builtin eval "echo @"', 'command trap "echo @" EXIT',
      '2>/dev/null eval "echo @"', '2>&1 eval "echo @"', '2> /dev/null trap "echo @" EXIT',
      'trap "echo @" EXIT', 'echo x | xargs sh -c "echo @"', 'find . -prune -exec sh -c "echo @" \\;', 'echo x | xargs -0 sh -c "echo @"',
    ];
    const SAFE = ['echo "@"', "sh -c 'echo \"$1\"' sh \"@\"", 'd="@"; eval \'echo "$d"\'', 'd="@"; trap \'echo "$d"\' EXIT', 'echo "@" | xargs -0 echo', "find . -prune -exec sh -c 'echo \"$1\"' sh \"@\" \\;"];
    const env = isolatedEnv({ home: os.tmpdir(), override: { GSD_MARK: 'a$(echo RAN)' } });
    const spell = (text) => text.replaceAll('@', '${GSD_MARK}');

    test('the oracle runs the value from each consumer row and only expands it from each safe row', () => {
      const ran = (text) => oracleLines(spell(text), { interpreter: 'bash', env }).includes('aRAN');
      for (const text of CONSUMERS) assert.equal(ran(text), true, text);
      for (const text of SAFE) assert.equal(ran(text), false, text);
    });
    test('each consumer row is refused and each safe row is accepted', () => {
      for (const text of CONSUMERS) assert.notEqual(firstUnprovenMarker(spell(text), MARKER), undefined, text);
      for (const text of SAFE) assert.equal(firstUnprovenMarker(spell(text), MARKER), undefined, text);
    });
    test('every combination whose run executes the value is refused', () => {
      fc.assert(
        fc.property(fc.array(fc.constantFrom(...CONSUMERS, ...SAFE), { minLength: 1, maxLength: 4 }), (picked) => {
          const command = picked.map(spell).join('\n');
          if (oracleLines(command, { interpreter: 'bash', env }).includes('aRAN')) assert.notEqual(firstUnprovenMarker(command, MARKER), undefined, command);
        }),
        { numRuns: 30 },
      );
    });
  });
});

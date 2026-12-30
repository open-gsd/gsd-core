'use strict';

// #5482: bash is the oracle for `firstUnprovenMarker`; the spawning cases live apart from tests/token-scanner.test.cjs.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { oracleLines, runShellText } = require('./helpers/oracle-shell.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { firstUnprovenMarker } = require('../gsd-core/bin/lib/token-scanner.cjs');

describe('firstUnprovenMarker against the real shell', () => {
  const NAMES = ['GSD_MARK'];
  const first = (template) => firstUnprovenMarker(template.replaceAll('@', '${GSD_MARK}'), NAMES);

  // Its own row here: a PowerShell word in tests/token-scanner.test.cjs would add that file to the Windows conformance tier.
  test('PowerShell is no allowed command: its code word and its script path are both refused', () => {
    assert.equal(first('pwsh -c "@"'), 'GSD_MARK');
    assert.equal(first('pwsh check.ps1 "@"'), 'GSD_MARK');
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
      assert.throws(() => oracleLines("cat <<'ab\n${GSD_MARK}'", { interpreter: 'bash', env }), { code: 'ORACLE_SHELL_FAILED' });
      assert.throws(() => oracleLines('if', { interpreter: 'bash', env }), { code: 'ORACLE_SHELL_FAILED' });
    });
    test('a shell that cannot start is a failed oracle shell, not an empty answer', () => {
      assert.throws(() => oracleLines('echo x', { interpreter: 'gsd-no-such-shell', env }), { code: 'ORACLE_SHELL_FAILED' });
      assert.throws(() => runShellText('echo x', { interpreter: 'gsd-no-such-shell', env }), { code: 'ORACLE_SHELL_FAILED' });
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
          if (!isDeepStrictEqual(oracleLines(command, { interpreter: 'bash', env }), oracleLines(written, { interpreter: 'bash', env }))) assert.notEqual(firstUnprovenMarker(command, NAMES), undefined, command);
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
    const SAFE = ['echo "@"', 'd="@"; echo x', 'test -n "@" && echo "@"', 'echo "@" > /dev/null; ls "@"'];
    const env = isolatedEnv({ home: os.tmpdir(), override: { GSD_MARK: 'a$(echo RAN)' } });
    const spell = (text) => text.replaceAll('@', '${GSD_MARK}');

    // Each runs the value of `a[$(touch RAN)]`: by a glued redirection, or by reading a name as arithmetic.
    const RUNS = [
      'eval>./cat "@"', 'sh>./cat -c "@"', 'd=1> cat eval "@"', '>& cat eval "@"',
      'test $((GSD_MARK)) -gt 3', 'n="@"; [[ n -gt 3 ]]', 'n="@"; let n', 'n="@"; declare -i m=n',
      'd="@"; OPTIND=d', 'd="@"; RANDOM=d', 'd="@"; printf -v RANDOM d', 'echo "@"; [[ _ -gt 0 ]]', 'echo "@"; let _',
      'set -o posix\nalias cat=eval\ncat "@"', 'set -o posix\nalias echo=eval\necho "@"', 'hash -p /bin/sh cat; cat -c "@"',
      'd="@"; printf -vRANDOM d', 'd="@"; for OPTIND in d; do :; done', 'echo "@"; OPTIND=_', 'echo "@"; d=_ OPTIND=d', 'for d in _; do echo "@"; OPTIND=d; done', 'd="@"; time for OPTIND in d; do :; done', 'd="@"; time -p for OPTIND in d; do :; done', 'd="@"; time -- for OPTIND in d; do :; done', 'echo "@"; for d\nin _\ndo OPTIND=d; done', 'd="@"; if :; then for OPTIND in d; do :; done; fi', `echo "@"; OPTIND=${'0,'.repeat(40)}_`,
    ];
    test('each glued-redirection and by-name row runs the value in the shell and is refused', (t) => {
      const cwd = createTempDir('gsd-oracle-');
      t.after(() => cleanup(cwd));
      const hostile = isolatedEnv({ home: os.tmpdir(), override: { GSD_MARK: 'a[$(touch RAN)]' } });
      const ran = path.join(cwd, 'RAN');
      for (const text of RUNS) {
        runShellText(spell(text), { interpreter: 'bash', env: hostile, cwd });
        assert.equal(fs.existsSync(ran), true, text);
        cleanup(ran);
        assert.notEqual(firstUnprovenMarker(spell(text), NAMES), undefined, text);
      }
    });
    test('the oracle runs the value from each consumer row and only expands it from each safe row', () => {
      const ran = (text) => oracleLines(spell(text), { interpreter: 'bash', env }).includes('aRAN');
      for (const text of CONSUMERS) assert.equal(ran(text), true, text);
      for (const text of SAFE) assert.equal(ran(text), false, text);
    });
    test('each consumer row is refused and each safe row is accepted', () => {
      for (const text of CONSUMERS) assert.notEqual(firstUnprovenMarker(spell(text), NAMES), undefined, text);
      for (const text of SAFE) assert.equal(firstUnprovenMarker(spell(text), NAMES), undefined, text);
    });
    test('every combination whose run executes the value is refused', () => {
      fc.assert(
        fc.property(fc.array(fc.constantFrom(...CONSUMERS, ...SAFE), { minLength: 1, maxLength: 4 }), (picked) => {
          const command = picked.map(spell).join('\n');
          if (oracleLines(command, { interpreter: 'bash', env }).includes('aRAN')) assert.notEqual(firstUnprovenMarker(command, NAMES), undefined, command);
        }),
        { numRuns: 30 },
      );
    });
  });
});

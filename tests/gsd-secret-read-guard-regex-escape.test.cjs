'use strict';

/**
 * gsd-secret-read-guard.js — a regex escape is not a path separator (#5883)
 *
 * Seam: hooks/gsd-secret-read-guard.js, spawned with a PreToolUse JSON payload
 * on stdin. In a POSIX shell a quoted backslash reaches the program literally
 * and no POSIX path uses `\` as a separator, so the `\` of `\.env` inside a
 * quoted grep pattern must not make `.env` the "basename" of an operand. A
 * Windows-shaped token (drive prefix or UNC prefix) keeps the split, and the
 * Read and Grep-glob arms keep their backslash handling.
 *
 * Every assertion reads typed fields off the stdout JSON — never a regex over
 * the reason prose (CONTRIBUTING.md).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fc = require('fast-check');
const { runHook: runHookSeam } = require('./helpers/process-seam.cjs');
const { QUICK_SPAWN_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const HOOK_PATH = path.join(__dirname, '..', 'hooks', 'gsd-secret-read-guard.js');

function runHook(payload) {
  const r = runHookSeam(HOOK_PATH, [], {
    input: JSON.stringify(payload),
    env: { ...process.env },
    timeoutMs: QUICK_SPAWN_TIMEOUT_MS,
  });
  return { status: r.exitCode, stdout: r.stdout };
}

const read = (file_path) => ({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path } });
const grep = (tool_input) => ({ hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'KEY', ...tool_input } });
const bash = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });

const PROPERTY_RUNS = { seed: 5883, numRuns: 40 };

function assertAllowed(r, label) {
  assert.equal(r.status, 0, `${label}: expected allow (exit 0), got exit ${r.status}; stdout=${r.stdout}`);
  assert.equal(r.stdout, '', `${label}: an allow must emit nothing on stdout`);
}

function assertBlocked(r, label) {
  assert.equal(r.status, 2, `${label}: expected block (exit 2), got exit ${r.status}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block', label);
  assert.equal(out.code, 'secret-read', `${label}: code`);
  return out;
}

describe('gsd-secret-read-guard: a regex escape in a quoted operand is not a path separator (#5883)', () => {
  const allows = [
    // The three reporter commands (G1-G3) and the fourth, run-of-backslashes case.
    "grep -nE 'loadEnvFile|console\\.(log|error)\\(.*process\\.env' src/",
    "git diff --name-only HEAD~1 | grep -E 'migrations/|\\.env'",
    "git ls-files | grep -i 'data|\\.env'",
    "grep -n -E 'grep|--exclude|env-file|\\\\\\\\\\.env' tests/x.cjs",
    // Negative control and a lone escaped name: a POSIX word, not a file.
    "grep -E 'migrations/|\\.envx' list.txt",
    // A quoted word with a space is not a Windows path: the piece with the
    // escape carries a regex-only character.
    "grep -E 'foo bar|\\.env' list.txt",
    "grep 'x .env' list.txt",
    // A grep pattern operand is a name, not a file read (#5884), so a bare escape
    // there is allowed.
    "grep '\\.env' list.txt",
    "grep -E 'foo\\.env' list.txt",
  ];
  for (const cmd of allows) {
    test(`allows ${JSON.stringify(cmd)}`, () => {
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

  const blocks = [
    'cat .env',
    'cat ./config/.env',
    'cat config/.env.local',
    'cat config/.secrets',
    // Windows-shaped tokens keep the backslash split, bare or quoted.
    "cat 'C:\\proj\\.env'",
    'cat "C:\\proj\\.env"',
    "cat '\\\\host\\share\\.env'",
    "cat < 'C:\\proj\\.env'",
    "source 'C:\\proj\\.env'",
    "grep KEY 'D:\\a\\b\\.secrets'",
    // Windows relative paths, bare or inside a command string handed to another
    // interpreter, are not a regex: they stay blocked.
    "cat '.\\.env'",
    "cat '..\\.env'",
    "cat 'config\\.env'",
    'powershell -c "type .\\.env"',
    'powershell -NoProfile -Command "Get-Content .\\.env | Select -First 1"',
    'cmd /c "type config\\.env"',
    // Fail-safe: a bare escape, or one whose word carries only characters legal
    // in a Windows name, is a Windows relative path as readily as a pattern.
    // (A grep pattern operand is a name, not a read, since #5884: see allows.)
    "cat 'config(1)\\.env'",
    "cat 'a+b\\.env'",
  ];
  for (const cmd of blocks) {
    test(`still blocks ${JSON.stringify(cmd)}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd);
    });
  }

  // Parity: the other arms keep deliberate backslash handling.
  test('the Read arm still blocks a Windows path', () => {
    assertBlocked(runHook(read('C:\\proj\\.env')), 'Read C:\\proj\\.env');
  });
  test('the Grep glob arm still reduces config\\.env to .env', () => {
    assertBlocked(runHook(grep({ glob: 'config\\.env' })), 'Grep glob config\\.env');
  });

  // `|`, `*` and `?` never occur in a Windows file name, so a word carrying one
  // is a pattern and the `\` of its escape is not a separator. The metacharacter
  // sits before or after the escape, never between a drive prefix and the name.
  const META = fc.constantFrom('|', '*', '?');
  const DIR = fc.constantFrom('migrations/', 'src/', 'a/b/', '');
  test('property: a backslash escape in a quoted word with a regex-only character is never a separator', () => {
    fc.assert(fc.property(DIR, META, fc.constantFrom('', 'x', 'data'), fc.boolean(), (dir, meta, alt, metaFirst) => {
      const word = metaFirst ? `${dir}${alt}${meta}\\.env` : `${dir}\\.env${meta}${alt}`;
      const cmd = `grep -E '${word}' list.txt`;
      assertAllowed(runHook(bash(cmd)), cmd);
    }), PROPERTY_RUNS);
  });

  // Parity table: the SAME path run through each arm. Bash differs from Read
  // and Grep on purpose for a regex escape, and only for it.
  const PARITY = [
    // [name, bash command, Read path or null, Grep glob or null, bash blocks, other arm blocks]
    ['drive path', "cat 'C:\\proj\\.env'", 'C:\\proj\\.env', 'C:\\proj\\.env', true, true],
    ['relative escape', "cat 'config\\.env'", 'config\\.env', 'config\\.env', true, true],
    ['regex escape with alternation', "grep -E 'a|\\.env' f", 'a|\\.env', 'a|\\.env', false, true],
    ['plain relative', 'cat config/.env', 'config/.env', 'config/.env', true, true],
  ];
  for (const [name, cmd, readPath, glob, bashBlocks, otherBlocks] of PARITY) {
    test(`parity: ${name}`, () => {
      (bashBlocks ? assertBlocked : assertAllowed)(runHook(bash(cmd)), `Bash ${cmd}`);
      (otherBlocks ? assertBlocked : assertAllowed)(runHook(read(readPath)), `Read ${readPath}`);
      (otherBlocks ? assertBlocked : assertAllowed)(runHook(grep({ glob })), `Grep glob ${glob}`);
    });
  }

  test('property: a Windows-shaped quoted token keeps the backslash split', () => {
    const DRIVE = fc.constantFrom('C', 'D', 'z', 'E');
    const SEG = fc.constantFrom('proj', 'a', 'config', 'x y');
    fc.assert(fc.property(DRIVE, fc.array(SEG, { maxLength: 3 }), fc.constantFrom('.env', '.env.local', '.secrets'), (drive, dirs, name) => {
      const cmd = `cat '${drive}:\\${[...dirs, name].join('\\')}'`;
      assertBlocked(runHook(bash(cmd)), cmd);
    }), PROPERTY_RUNS);
  });
});

describe('gsd-secret-read-guard: a regex literal in a sed or perl script is not a path (#7173)', () => {
  const R = String.raw;
  const P = R`sed -n '/cat \.env a/p' notes.txt`;
  // One sed or perl command on its own. A row marked control is also allowed without the #7173 rule.
  const allows = [
    R`perl -pi -e 's/configuredSecrets\(c\.env as X\)/y/' src/operator.ts`,
    R`sed -i '' 's/configuredSecrets\(c\.env as X\)/y/' src/operator.ts`,
    R`perl -ne 'print if /c\.env/' src/operator.ts`,
    R`perl -pi -e "s/configuredSecrets\(c\.env as X\)/y/" src/operator.ts`,
    R`perl -ne "print if /c\.env/" src/operator.ts`,
    R`perl -0pe 's/b\.env a/y/' src/operator.ts`,
    R`sed '/b\.env a/d' src/operator.ts`,
    R`sed -n -e '/b\.env a/p' src/operator.ts`,
    R`sed 's/c\.env as X/y/g' src/operator.ts`,
    R`perl -ne 'print if m{c\.env} and 1' src/operator.ts`, // control
    R`perl -I/home/me/lib -ne 'print if /c\.env a/' src/operator.ts`,
    R`perl -i.bak -pe 's/c\.env a/y/' src/operator.ts`,
    R`sed -nE '/c\.env a/p' src/operator.ts`,
    P,
    `/usr/bin/${P}`,
    `${P} 2>/dev/null`,
    `${P} 2>&1`,
    // As before: a script that opens a file by a string is a documented gap.
    R`perl -e 'open F, ".env"; print <F>'`, // control
  ];
  for (const cmd of allows) {
    test(`allows ${JSON.stringify(cmd)}`, () => {
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

  // Every row here is a control: each is also blocked without the #7173 rule.
  const blocks = [
    R`bash -c 'cat ./config/.env'`,
    R`powershell -c "type .\.env"`,
    R`powershell -NoProfile -Command "Get-Content .\.env | Select -First 1"`,
    R`cmd /c "type C:\x\.env"`,
    R`cmd /c "type \\srv\s\.env"`,
    R`cmd /c "type config\.env"`,
    R`cmd /c "type ..\.env"`,
    R`powershell -c "type ~\.env"`,
    R`perl -ne 'print' .env`,
    R`sed -n 'p' .env`,
    // Only sed, and perl behind -e, take the word for a script.
    R`cmd /c "type s/x\.env/"`,
    R`cmd /c "type if /x\.env/"`,
    R`perl run.pl 's/c\.env a/y/'`,
    // Outside the leading pattern a script word is judged as before.
    R`sed 'r x\.env' src/operator.ts`,
    R`sed 's/a/type x\.env/' src/operator.ts`,
    R`perl -e 'system q(type .\.env )'`,
    // A pattern that can run code or interpolate is not set aside.
    R`perl -e 's/$x .\.env /y/'`,
    R`perl -e 'print if /(?{ system q(type .\.env ) })/'`,
    // perl joins every -e into one program, so a later word can continue a string an earlier one opened.
    R`perl -e 'system q' -e '/cat \.env /'`,
    R`perl -e 'print qx' -e '/cat \.env /'`,
    R`perl -E 'system q' -E '/cat \.env /'`,
    R`perl -e'system q' -e '/cat \.env /'`,
    // -M puts code in front of the script.
    R`perl -M'strict;system q' -e '/cat \.env /'`,
    // sed can run or write what the pattern matched.
    R`sed '/cat \.env a/e' notes.txt`,
    R`sed 's/cat \.env a/&/e' notes.txt`,
    R`sed 's/cat \.env a/&/ge' notes.txt`,
    R`sed 's/cat \.env a/&/w x\.env' notes.txt`,
    R`sed '/cat \.env a/w x\.env' notes.txt`,
    R`sed '/echo \.env a/r x\.env' notes.txt`,
    // Several script words: a later one can act on what an earlier one matched.
    R`sed -e '/cat \.env a/!d' -e 'e' notes.txt`,
    R`sed -e '/cat \.env a/!d' --expression=e notes.txt`,
    R`sed -f run.sed -e '/cat \.env a/d' notes.txt`,
    // perl code after the pattern, or in the replacement, can run the match.
    R`perl -ne '/cat \.env a/ and system $&' notes.txt`,
    R`perl -pe 's/cat \.env a/$&/ee' notes.txt`,
    R`perl -pe 's/cat \.env a/@{[ system $& ]}/' notes.txt`,
    // A switch that is not on the list.
    R`perl '-w -esystem q' -e '/echo \.env /'`,
    R`perl -w-e 'system q' -e '/echo \.env /'`,
    R`perl -pie 's/c\.env a/y/' src/operator.ts`,
    R`sed --posix '/echo \.env a/e' notes.txt`,
    // An expansion or substitution outside single quotes finishes a word the guard does not see.
    R`perl -$x 'system q' -e '/echo \.env /'`,
    R`perl $(echo -e) 'system q' -e '/echo \.env /'`,
    R`perl {-w,-e} 'system q' -e '/echo \.env /'`,
    R`perl -$'e' 'system q' -e '/echo \.env /'`,
    R`sed -n$(echo f) '/c\.env a/p' src/operator.ts`,
    R`sed "/cat \.env a/p$(echo ';e')" notes.txt`,
    R`perl -ne 'print if /c\.env a/' "cat .env$(echo '|')"`,
    // The first word is not sed or perl: an assignment, a wrapper or a group.
    R`PERL5OPT='-Mstrict;system(q' perl -e '/echo \.env /'`,
    R`env PERL5OPT='-Mstrict;system(q' perl -e '/echo \.env /'`,
    R`sudo perl -e 'system q' -e '/cat \.env /'`,
    `(${P})`,
    // Anything chained, piped or redirected, whatever it runs.
    `${P} | head -3`,
    `${P} | sh`,
    `${P} | cat "$(sh)"`,
    `${P} | cat <(sh)`,
    `${P} > x.sh`,
    `${P} > >(sh)`,
    `cd x && ${P}`,
    `${P}; sh x.sh`,
    `${P} &`,
    `${P}\nsh x.sh`,
    `eval 'cat() { sh; }'; ${P} | cat`,
    `eval 'exec >x.sh'; ${P}; sh x.sh`,
    `hash -p /bin/sh cat; ${P} | cat`,
    `PATH=./bin:$PATH; ${P} | cat`,
    `BASH_ALIASES[cat]=sh; ${P} | cat`,
    `eval "$(${P})"`,
    R`x='cat .env|'; perl -ne 'print if /c\.env a/' "$x"`,
    R`p=PERL; export "$p"5OPT='-Mstrict;system(q'; perl -e '/echo \.env /'`,
    // perl's two-argument open runs or reads through these file operands.
    R`perl -ne 'print if /c\.env a/' "cat .env|"`,
    R`perl -ne 'print if /c\.env a/' "<.env"`,
    R`perl -ne 'print if /c\.env a/' " .env"`,
    R`perl -ne 'print if /c\.env a/' "+<.env"`,
    R`perl -ne 'print if /c\.env a/' '+< .env'`,
    R`perl -ne 'print if /c\.env a/' "+>.env"`,
  ];
  for (const cmd of blocks) {
    test(`still blocks ${JSON.stringify(cmd)}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd);
    });
  }

  const STEM = fc.constantFrom('c', 'config', 'x_y', 'process', 'cfg-1', 'a b');
  const NAME = fc.constantFrom(R`\.env`, R`\.env.local`, R`\.env.production`, R`\.secrets`);
  const SUFFIX = fc.constantFrom(' a', ' as X', R` as X\)`);
  const REPLACEMENT = fc.constantFrom('', 'y', 'configured', 'a_b-2');
  const FLAGS = fc.constantFrom('', 'g', 'gi', 'p', '2g', 'gIM');
  test('property: the same escape is a pattern to sed and a path to a nested Windows command', () => {
    fc.assert(fc.property(STEM, NAME, SUFFIX, REPLACEMENT, FLAGS, (stem, name, suffix, replacement, flags) => {
      const script = `sed 's/${stem}${name}${suffix}/${replacement}/${flags}' f`;
      const nested = `cmd /c "type ${stem}${name}${suffix}"`;
      // The twin: the same script with the flag that runs the result as a command.
      const executing = `sed 's/${stem}${name}${suffix}/${replacement}/${flags}e' f`;
      assertAllowed(runHook(bash(script)), script);
      assertBlocked(runHook(bash(nested)), nested);
      assertBlocked(runHook(bash(executing)), executing);
    }), PROPERTY_RUNS);
  });

  test('a sed command with 110,000 patterns is judged, and allowed', () => {
    // Short patterns: the whole command stays under the hook's length limit.
    const cmd = `sed -n ${"'/a b/p' ".repeat(110000)}notes.txt`;
    assertAllowed(runHook(bash(cmd)), '110,000 patterns');
  });

  // A trailing separator fails the whole-command match. Without the lookahead that ends each unquoted run, the
  // match then tries every split of the letters and does not finish.
  for (const end of [';', '|']) {
    test(`a long word before a trailing ${end} is judged, and allowed`, () => {
      const cmd = `sed ${'a'.repeat(60)}${end}`;
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }
});

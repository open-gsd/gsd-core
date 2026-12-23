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
    R`perl -ne 'print if m{c\.env} and 1' src/operator.ts`,
    R`perl -I/home/me/lib -ne 'print if /c\.env/' src/operator.ts`,
    R`perl -i.bak -pe 's/c\.env a/y/' src/operator.ts`,
    R`sed -i '' 's/c\.env a/y/' src/operator.ts`,
    R`sed -nE '/c\.env a/p' src/operator.ts`,
    R`sed 's/c\.env a/y/' src/operator.ts | head -3`,
    // As before: a script that opens a file by a string is a documented gap.
    R`perl -e 'open F, ".env"; print <F>'`,
  ];
  for (const cmd of allows) {
    test(`allows ${JSON.stringify(cmd)}`, () => {
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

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
    R`sudo perl -e 'system q' -e '/cat \.env /'`,
    R`env perl -we 'system q' -e '/cat \.env /'`,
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
    // Several script words: a later one can act on what an earlier one matched.
    R`sed -e '/cat \.env a/!d' -e 'e' notes.txt`,
    R`sed -e '/cat \.env a/!d' --expression=e notes.txt`,
    R`sed -f run.sed -e '/cat \.env a/d' notes.txt`,
    // perl code after the pattern, or in the replacement, can run the match.
    R`perl -ne '/cat \.env a/ and system $&' notes.txt`,
    R`perl -pe 's/cat \.env a/$&/ee' notes.txt`,
    R`perl -pe 's/cat \.env a/@{[ system $& ]}/' notes.txt`,
    // A replacement that writes a command, or re-emits the match, stays judged as written.
    R`sed 's/c\.env a/cat \.env/g' notes.txt | sh`,
    R`sed 's/cat \.env a/&/g' notes.txt | sh`,
    // A switch that is not on the list, or one a substitution, brace or variable finishes.
    R`perl '-w -esystem q' -e '/echo \.env /'`,
    R`perl '-w -Mstrict;system q' -e '/echo \.env /'`,
    R`perl -w-e 'system q' -e '/echo \.env /'`,
    R`x=e; perl -$x 'system q' -e '/echo \.env /'`,
    R`perl $(echo -e) 'system q' -e '/echo \.env /'`,
    R`perl {-w,-e} 'system q' -e '/echo \.env /'`,
    R`perl -{w,e} 'system q' -e '/echo \.env /'`,
    R`perl -$'e' 'system q' -e '/echo \.env /'`,
    R`perl -pie 's/c\.env a/y/' src/operator.ts`,
    R`x=e; sed -n -$x e -e '/echo \.env a/p' notes.txt`,
    R`sed -n {-e,e} -e '/echo \.env a/p' notes.txt`,
    R`sed -n -e '/echo \.env a/p' --exp=e notes.txt`,
    R`sed --posix '/echo \.env a/e' notes.txt`,
    R`sed '/echo \.env a/r x\.env' notes.txt`,
    R`sed -n$(echo f) '/c\.env a/p' src/operator.ts`,
    R`sed "-n$(echo f)" '/c\.env a/p' src/operator.ts`,
    R`sed "/cat \.env a/p$(echo ';e')" notes.txt`,
    // PERL5OPT adds code to the perl the command starts.
    R`PERL5OPT='-Mstrict;system(q' perl -e '/echo \.env /'`,
    R`env PERL5OPT='-Mstrict;system(q' perl -e '/echo \.env /'`,
    R`export PERL5OPT='-Mstrict;system(q'; perl -e '/echo \.env /'`,
    // Output piped into anything but a plain filter may be run.
    R`sed -n '/echo \.env a/p' notes.txt | sh`,
    R`perl -ne 'print if /echo \.env a/' notes.txt | sh`,
    R`ls -a | sed -n '/x \.env a/p' | xargs cat`,
    R`sed 's/x \.env a/y/' notes.txt | cat | sh`,
    R`(sed 's/x \.env a/y/' notes.txt) | python3`,
    R`echo "$(sed 's/x \.env a/y/' notes.txt)" | sh`,
    R`sed 's/x \.env a/y/' notes.txt > >(sh)`,
    // The output can be run or name a file without a pipe: a substitution, a script handed to a shell, a redirect,
    // a function, or a PERL5 variable.
    R`eval "$(sed -n '/cat \.env a/p' notes.txt)"`,
    R`$(sed -n '/cat \.env a/p' notes.txt)`,
    R`sh -c "$(sed -n '/cat \.env a/p' notes.txt)"`,
    R`sh <<< "$(sed -n '/cat \.env a/p' notes.txt)"`,
    R`x=$(sed -n '/cat \.env a/p' notes.txt); $x`,
    R`cat $(sed -n '/cat \.env a/p' notes.txt)`,
    R`sed -n '/cat \.env a/p' notes.txt > x.sh; sh x.sh`,
    R`sed -n '/cat \.env a/p' notes.txt | cat > x.sh; sh x.sh`,
    R`(sed -n '/cat \.env a/p' notes.txt) > x.sh; sh x.sh`,
    R`cat() { sh; }; sed -n '/cat \.env a/p' notes.txt | cat`,
    R`source <(sed -n '/cat \.env a/p' notes.txt)`,
    R`export PERL5{OPT,X}=a; perl -e '/echo \.env /'`,
    // A sink that writes a file or runs a program.
    R`sed -n '/cat \.env a/p' notes.txt | uniq - x.sh; sh x.sh`,
    R`sed -n '/cat \.env a/p' notes.txt | less -ox.sh; sh x.sh`,
    R`export LESSOPEN='||-sh %s'; sed -n '/cat \.env a/p' notes.txt | less`,
    // In place, printing leaves a file of what matched.
    R`sed -i -n '/cat \.env a/p' x.sh; sh x.sh`,
    // perl's two-argument open runs or reads through these file operands.
    R`perl -ne 'print if /c\.env a/' "cat .env|"`,
    R`perl -ne 'print if /c\.env a/' "<.env"`,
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
});

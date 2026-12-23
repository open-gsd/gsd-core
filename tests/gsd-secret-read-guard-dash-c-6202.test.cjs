'use strict';

/**
 * gsd-secret-read-guard.js — the script behind -c options and -- (#6202).
 *
 * A file of its own, with new rows only (none moved out of another file): #7102 split the secret-read-guard
 * suite into parts that run in parallel inside a run-tests chunk, and this topic (the mode-c script lookup shared
 * by five readers) is one part, so it does not lengthen the longest existing part
 * (tests/gsd-secret-read-guard-split-7102.test.cjs holds the per-part rules). See tests/gsd-secret-read-guard.test.cjs
 * for the hook seam and acceptance criteria; the shared hook API and scan wrappers live in
 * tests/helpers/secret-read-guard-harness.cjs.
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { hookApi, checkBashCommand } = require('./helpers/secret-read-guard-harness.cjs');

// #6202 (Minor 5): the mode-c script lookup has five readers — the secret-read
// scan (scanShellInterpreter), the debugger-spawn check
// (findDebuggerCliSpawnUnder), the xargs sub-shell scan
// (scanXargsShellScripts), the xargs holder check and xargsSubTakesWords — and
// every one gets its candidate script operands from modeCCandidates (which
// calls modeCScan), so for any option cluster, flag list and `--`
// placement they locate the same script operand. The property leg checks the
// helper's own rule on generated operand lists; the parity leg drives three of
// the reader surfaces of the loaded hook over the same generated words:
// reader 1 as `<shell> WORDS 'cat .env'` (blocked exactly when the script it
// locates is the secret-reading one), reader 2 as the same WORDS around a
// debugger launch (its own scan, not the Bash leg), reader 3 as
// `echo 'cat .env' | xargs -I{} <shell> WORDS '{}'` (the replace string is
// the script operand: each piped word runs as the script once it is located).
describe('gsd-secret-read-guard: the three mode-c readers agree on the script operand (#6202)', () => {
  const SHELLS = ['bash', 'sh', 'dash', 'zsh', 'ksh', 'ash', 'fish', 'csh', 'tcsh'];
  // Each `-c` cluster with the value words it owes: `-co` and `-oc` hold an
  // `o`, so the shell takes the next word as that option's value.
  const C_CLUSTERS = [
    ['-c', []], ['-lc', []], ['-ec', []], ['-cx', []], ['-xc', []], ['-euc', []], ['-cs', []],
    ['-co', ['pipefail']], ['-oc', ['pipefail']],
  ];
  // A no-value option word, a long option, a separator (`--` or a lone `-`),
  // an option cluster carrying `o`/`O`, or a SHELL_VALUE_FLAGS flag, each with
  // the words its values occupy.
  const OPTION_ATOMS = [
    ['-x'], ['-e'], ['-v'], ['-eu'], ['+e'], ['+x'], ['--norc'], ['--'], ['-'],
    ['-o', 'pipefail'], ['-O', 'extglob'], ['+o', 'posix'], ['-eo', 'pipefail'], ['+eo', 'pipefail'],
    ['--rcfile', 'x'], ['--init-file', 'x'], ['+'], ['-T', '1'],
  ];
  // The first separator in the words (`--` or a lone `-`), or -1.
  const separatorIndex = (words) => words.findIndex((word) => word === '--' || word === '-');
  // Options may also stand before the `-c` cluster; findIndex still locates it.
  const LEADING_ATOMS = [[], ['-e'], ['-x'], ['-o', 'pipefail'], ['+e']];

  // The words are built, not parsed: every generated option atom carries the
  // value words it owes (`-o pipefail`, `-eo pipefail`, `--rcfile x`), the
  // `-c` cluster carries its own (`-co pipefail`), and an optional `--` or
  // lone `-` ends the options. So the script word, when present, is the one
  // operand left over by construction: no second parser in the oracle.
  const PROPERTY_CLUSTERS = [
    [['-c'], 0], [['-lc'], 0], [['-ec'], 0], [['-cx'], 0], [['-co'], 1], [['-oc'], 1],
  ];
  const PROPERTY_ATOMS = [
    [['-x'], 0], [['-e'], 0], [['+e'], 0], [['--norc'], 0],
    [['-o', 'pipefail'], 1], [['-O', 'extglob'], 1], [['+o', 'posix'], 1],
    [['-eo', 'pipefail'], 1], [['+eo', 'pipefail'], 1], [['--rcfile', 'x'], 1], [['+'], 0], [['-T', '1'], 1],
  ];
  const PROPERTY_TERMINATORS = [[], ['--'], ['-']];

  test('property: modeCScan returns the script operand the words were built around, and null without one', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...LEADING_ATOMS),
        fc.constantFrom(...PROPERTY_CLUSTERS),
        fc.array(fc.constantFrom(...PROPERTY_ATOMS), { maxLength: 4 }),
        fc.constantFrom(...PROPERTY_TERMINATORS),
        fc.boolean(),
        fc.constantFrom('bash', 'sh', 'zsh', 'fish', 'tcsh'),
        (leading, [clusterWords, clusterArity], atoms, terminator, withScript, base) => {
          const clusterValue = clusterArity === 1 ? ['pipefail'] : [];
          const words = [
            ...leading, ...clusterWords, ...clusterValue,
            ...atoms.flatMap(([atomWords]) => atomWords), ...terminator,
          ];
          const operands = (withScript ? [...words, 'cat .env'] : words).map((text) => ({ text }));
          const script = hookApi.modeCScan(operands, leading.length, base).scripts[0] || null;
          const { scripts } = hookApi.modeCCandidates(operands, base);
          const described = `${base} ${words.join(' ')}${withScript ? " 'cat .env'" : ''}`;
          if (base === 'fish' || base === 'tcsh') {
            // fish and tcsh take the word right after the marker, option-shaped or not.
            const next = operands[leading.length + 1];
            assert.equal(script === null ? null : script.text, next === undefined ? null : next.text, described);
            if (next !== undefined) assert.ok(scripts.some((w) => w.text === next.text), described);
          } else if (!withScript) {
            // A lone `+` makes the word after it the script (zsh and ksh end options there): null when `+` is last.
            const plusAt = words.indexOf('+');
            if (plusAt !== -1) {
              const afterPlus = plusAt + 1 < words.length ? words[plusAt + 1] : null;
              assert.equal(script === null ? null : script.text, afterPlus, described);
            } else assert.equal(script, null, described);
          } else {
            assert.ok(script, `${described} located no script`);
            assert.equal(script.text, 'cat .env', described);
            assert.ok(scripts.some((w) => w.text === 'cat .env'), `${described} candidates miss the script`);
          }
          return true;
        },
      ),
      { seed: 6202, numRuns: 300 },
    );
  });

  test('parity: the secret scan, the debugger scan and the xargs sub-shell scan locate the same script', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...SHELLS),
        fc.constantFrom(...LEADING_ATOMS),
        fc.constantFrom(...C_CLUSTERS),
        fc.array(fc.constantFrom(...OPTION_ATOMS), { maxLength: 4 }),
        (shell, leading, [cluster, clusterValue], atoms) => {
          const words = [...leading, cluster, ...clusterValue, ...atoms.flat()];
          // The script operand each command appends is the one modeCScan
          // locates, unless `--` or a lone `-` handed the role to an earlier
          // word (the word after it — an option-shaped word included, or the
          // appended word itself when the separator is last).
          const sep = separatorIndex(words);
          // fish, csh and tcsh take the word right after the `-c` cluster as the
          // script, option-shaped or not, so no option skipping applies to them.
          const unconditional = ['fish', 'csh', 'tcsh'].includes(shell);
          const markerAt = leading.length;
          const locatedAppended = (word) => {
            if (unconditional) return markerAt + 1 < words.length ? words[markerAt + 1] : word;
            return sep === -1 || sep === words.length - 1 ? word : words[sep + 1];
          };
          const LAUNCH = 'claude --agent gsd-debugger -p x';
          const w = words.join(' ');
          // Reader 1: the secret-read scan blocks exactly when the operand it
          // locates is the secret-reading script.
          const readBlocked = checkBashCommand(`${shell} ${w} 'cat .env'`) !== null;
          assert.equal(readBlocked, locatedAppended('cat .env') === 'cat .env',
            `secret scan vs modeCScan:${shell} ${w}`);
          assert.equal(checkBashCommand(`${shell} ${w} 'echo hi'`), null,
            `benign script must stay allowed: ${shell} ${w}`);
          // Reader 2: the debugger-spawn scan finds the launch exactly when
          // the operand it locates is the launch script.
          const spawn = hookApi.scanDebuggerSpawn(`${shell} ${w} '${LAUNCH}'`);
          assert.equal(spawn !== null, locatedAppended(LAUNCH) === LAUNCH,
            `debugger scan vs modeCScan:${shell} ${w}`);
          assert.equal(hookApi.scanDebuggerSpawn(`${shell} ${w} 'claude --version'`), null,
            `benign launch text must stay allowed: ${shell} ${w}`);
          // Reader 3: the xargs sub-shell scan runs each piped word as the
          // script exactly when the operand it locates is the replace string.
          // Word sets carrying a `--` or a lone `-` are excluded here: xargs's
          // own option parsing (#6282) consumes that `--` before the sub-shell
          // sees the words, which shifts the script role this parity model
          // reads off the raw words — the separator-behind-xargs shapes are
          // pinned by the explicit xargs rows in the blocks above.
          // The piped words are unseen (`ls -A` has no text), so no piped word can name a secret by itself: the scan
          // blocks only through the holder, a script holding the replace string whose fill-ins read `.env`
          // (`cat {}nv` filled with `.e`), and that holder is a script only where the shell locates the appended word.
          if (sep === -1) {
            const HOLDER = 'cat {}nv';
            const xargsBlocked = checkBashCommand(`ls -A | xargs -I{} ${shell} ${w} '${HOLDER}'`) !== null;
            assert.equal(xargsBlocked, locatedAppended(HOLDER) === HOLDER,
              `xargs scan vs modeCCandidates: ${shell} ${w}`);
            assert.equal(checkBashCommand(`ls -A | xargs -I{} ${shell} ${w} 'echo {}'`), null,
              `benign holder must stay allowed: ${shell} ${w}`);
          }
          return true;
        },
      ),
      { seed: 6203, numRuns: 300 },
    );
  });
});

describe('gsd-secret-read-guard: the script behind -c options and -- is scanned (#6202)', () => {
  // Oracle: #6202 requires the script after `-c` options and `--` to be scanned like a plain `-c` script; benign
  // scripts stay allowed.
  // Each row names the verdict code it must produce, so a row cannot pass on
  // some other block: the script itself reads the secret (`secret-read`), or
  // the xargs holder cannot see what the piped words become
  // (`xargs-input-unseen`).
  const SECRET = 'secret-read';
  const UNSEEN = 'xargs-input-unseen';
  const BLOCKS = [
    ["bash -c -- 'cat .env'", SECRET],
    ["bash -c -e 'cat .env'", SECRET],
    ["bash -c -o pipefail 'cat .env'", SECRET],
    ["bash -ec -- 'cat .env'", SECRET],
    ["bash -cx 'cat .env'", SECRET],
    ["sh -c -x -- 'cat .env'", SECRET],
    ["busybox sh -c -- 'cat .env'", SECRET],
    ["find . -exec bash -c -- 'cat .env' \\;", SECRET],
    ["bash -c - 'cat .env'", SECRET],
    ["bash -co pipefail 'cat .env'", SECRET],
    ["bash -oc pipefail 'cat .env'", SECRET],
    ["bash -c -eo pipefail 'cat .env'", SECRET],
    ["bash -c +eo pipefail 'cat .env'", SECRET],
    ["bash -c --rcfile x 'cat .env'", SECRET],
    ["bash +c 'cat .env'", SECRET],
    ["bash -c -T -o pipefail 'cat .env'", SECRET],
    ["bash -norc <<< 'cat .env'", SECRET],
    ["echo 'cat .env' | xargs -I{} sh +c {}", SECRET],
    ["ls -A | xargs -I{} sh -c -- 'cat {}nv'", UNSEEN],
    ["ls -A | xargs -I{} sh -c -e -- 'cat {}nv'", UNSEEN],
    ["ls -A | xargs -I{} sh -c -x 'cat {}nv'", UNSEEN],
    ["ls -A | xargs -I{} sh -c - 'cat {}nv'", UNSEEN],
    // File mode: bash stops option parsing at `.env`, so `-cx` is $1, not mode c.
    ['bash .env -cx', SECRET],
    ['bash .env -c', SECRET],
    // An unquoted expansion in the script slot may split into options.
    ["bash -c $OPTS 'cat .env'", SECRET],
    // fish's long form of -c, whole, attached and as a prefix.
    ["fish --command 'cat .env'", SECRET],
    ["fish --command='cat .env'", SECRET],
    ["fish --comm 'cat .env'", SECRET],
    ["fish --c 'cat .env'", SECRET],
    // An unquoted expansion before `-c` may split into options: the shell is not yet at a file operand.
    ["bash $UNSET -c 'cat .env'", SECRET],
    ["sh $X -c 'cat .env'", SECRET],
    ["bash -e $X -c 'cat .env'", SECRET],
    ["bash `true` -c 'cat .env'", SECRET],
    ["bash $(true) -c 'cat .env'", SECRET],
    // fish, csh and tcsh take the word right after the marker as the script, option-shaped or not.
    ["fish -c '-x; cat .env'", SECRET],
    ["fish --command '-q;cat .env'", SECRET],
    ["tcsh -c '-x; cat .env'", SECRET],
    ["csh -c '-x; cat .env'", SECRET],
    // An expansion that may split into `-c` hides the marker; the literal operand after it is a possible script.
    ["X=-c; bash $X 'cat .env'", SECRET],
    ["bash $X 'cat .env'", SECRET],
    ["bash -$X 'cat .env'", SECRET],
    ["sh ${OPTS} 'cat .env'", SECRET],
    // fish runs the value of every -c, not only the first.
    ["fish -c 'echo ok' -c 'cat .env'", SECRET],
    ["fish -c 'echo ok' --command='cat .env'", SECRET],
    // zsh's -O takes no value here: `-c` after it is still the marker, and `-c -O`/`-cO` leave the script next.
    ["zsh -O -c 'cat .env'", SECRET],
    ["zsh -eO -c 'cat .env'", SECRET],
    ["zsh -c -O 'cat .env' x", SECRET],
    ["zsh -cO 'cat .env' x", SECRET],
    // A quoted expansion still splits or substitutes at run time: every later operand may be the script.
    ['bash "${U:--c}" \'cat .env\'', SECRET],
    ['X=-c; bash "$X" \'cat .env\'', SECRET],
    ['bash "-c$U" \'cat .env\'', SECRET],
    ['bash "-c"$U \'cat .env\'', SECRET],
    // An expansion in an option's value slot may hold `-c` too.
    ["X='pipefail -c'; bash -o $X 'cat .env'", SECRET],
    ["X='f -c'; bash --rcfile $X 'cat .env'", SECRET],
    // The outer shell drops an empty `$U`, so the script is the next word for the shells that take it unconditionally.
    ["tcsh -c $U 'cat .env'", SECRET],
    ["csh -c $U 'cat .env'", SECRET],
    ["fish -c $U 'cat .env'", SECRET],
    // su and fish read options after their first operand.
    ["fish $X 'cat .env'", SECRET],
    ["su root $X 'cat .env'", SECRET],
    // No literal follows the expansion: the word xargs appends may be the script.
    ['echo "\'cat .env\'" | xargs bash $X', SECRET],
    // The marker's options run past the end: the word xargs appends is the script (or a value word of an option).
    ['echo "\'cat .env\'" | xargs sh -c --', SECRET],
    ['echo "\'cat .env\'" | xargs sh -c -x', SECRET],
    ['echo "\'cat .env\'" | xargs bash -c -o pipefail', SECRET],
    ['echo "\'cat .env\'" | xargs bash $X -c', SECRET],
    // The same with the piped text unseen: the added words may be the script.
    ['xargs sh -c -- < list', UNSEEN],
    ['xargs sh -c -x < list', UNSEEN],
    ['xargs bash -c -o pipefail < list', UNSEEN],
    ['xargs bash $X -c < list', UNSEEN],
    ['xargs -a list bash $X run.sh', UNSEEN],
    // `-O`/`-o` take a value word in bash only: in zsh the word after `-c -O` is the script.
    ["zsh -c +O 'cat .env' x", SECRET],
    ["zsh -c -eO 'cat .env' x", SECRET],
    // A lone `+` ends the options in zsh and ksh and is skipped in bash and dash: the word after it and the rest are scripts.
    ["bash -c + 'cat .env'", SECRET],
    ["sh -c + 'cat .env'", SECRET],
    ["zsh -c + 'cat .env'", SECRET],
    ["dash -c + -x 'cat .env'", SECRET],
    ["bash -c + -x 'cat .env'", SECRET],
    ['xargs sh -c + \'cat "$1"\' sh < list', UNSEEN],
    // ksh93's `-T` takes a value word: `ksh -c -T 1 'cat .env'` runs the script after the `1`.
    ["ksh -c -T 1 'cat .env'", SECRET],
    ["ksh -cT 1 'cat .env'", SECRET],
    // dash's `-s` beside `-c` runs stdin after the -c script: a piped, heredoc or here-string body is scanned.
    ["echo 'cat .env' | dash -cs true", SECRET],
    ["dash -cs ':' <<EOF\ncat .env\nEOF", SECRET],
    ["dash -cs true <<< 'cat .env'", SECRET],
    ["sh -c -s true <<< 'cat .env'", SECRET],
    ["dash -c -s true <<< 'cat .env'", SECRET],
    ["sh -sc true <<< 'cat .env'", SECRET],
    // A counted value letter that takes no value in this shell leaves `--` or `-` as its word: the script follows it.
    ["bash -c -T -- '-x;cat .env'", SECRET],
    ["bash -cT -- '-x;cat .env'", SECRET],
    ["bash -c -T - '-x;cat .env'", SECRET],
    ["zsh -c -O -- '-x;cat .env'", SECRET],
    ["zsh -c -R -- '-x;cat .env'", SECRET],
    ["zsh -c +O -- '-x;cat .env'", SECRET],
    // A `-c` among the shell's own words is its marker only before the script operand: none here, so the words
    // xargs appends may be what the shell runs.
    ['xargs bash -rcfile f run.sh < list', UNSEEN],
    ['xargs bash -restricted run.sh < list', UNSEEN],
    ['xargs bash run.sh -cx foo < list', UNSEEN],
    ['xargs bash run.sh -check foo < list', UNSEEN],
    ['xargs bash run.sh --c foo < list', UNSEEN],
    ['xargs -a list bash run.sh -cache dir', UNSEEN],
    ['xargs -I{} bash -rcfile f {} < list', UNSEEN],
    // An expansion that may become an option before the script operand: every later word may be the script.
    ['bash "$X" \'cat .env\'', SECRET],
    ['bash -c "$X" \'cat .env\'', SECRET],
    ["X=-c; bash -x $X 'cat .env'", SECRET],
    ["bash -o $X 'cat .env'", SECRET],
  ];
  for (const [cmd, code] of BLOCKS) {
    test(`blocks ${cmd}`, () => {
      const { block } = hookApi.scanBashReadings(cmd);
      assert.ok(block, `${cmd} must be blocked`);
      assert.equal(block.code, code, cmd);
    });
  }

  const ALLOWS = [
    "bash -c 'echo hi'",
    "bash -c -- 'echo hi'",
    "sh -c -x 'echo hi'",
    "bash -c - 'echo hi'",
    "bash -co pipefail 'echo hi'",
    "bash -c -eo pipefail 'echo hi'",
    "ls -A | xargs -I{} sh -c -- 'echo {}'",
    "bash -c $OPTS 'echo ok'",
    "fish --command 'echo ok'",
    "bash $X -c 'echo ok'",
    "fish -c '-x; echo ok'",
    "bash $X 'echo ok'",
    'bash $FLAGS script.sh',
    "fish -c 'echo a' -c 'echo b'",
    'bash "$SCRIPT" arg',
    'sh "$0" "$@"',
    "zsh -O -c 'echo ok'",
    'bash "$X" \'echo ok\'',
    "echo 'echo ok' | xargs bash $X",
    "dash -c 'echo hi'",
    "sh -cs 'echo hi' <<< 'echo ok'",
    "bash -c -T 1 'echo hi'",
    // Words after the script operand are its arguments, and a path such as `$DIR/x` cannot become an option.
    'bash -c \'echo "$1"\' _ \'cat .env\'',
    'bash "$ROOT/commit.sh" -m "fix: never cat .env in hooks"',
    'bash "$DIR/note.sh" "docs: explain the .env file"',
    'bash ${DIR}/note.sh "docs: explain the .env file"',
    'bash scripts/run.sh -check "fix: never cat .env"',
    "sh -c 'npm test' _ -c 'cat .env'",
    'echo "cat .env" | bash "$DIR/run.sh" prod',
  ];
  for (const cmd of ALLOWS) {
    test(`allows ${cmd}`, () => {
      assert.equal(checkBashCommand(cmd), null, cmd);
    });
  }

  // dash runs stdin after the -c script when an expansion in option position holds `-s` (real dash: each prints .env).
  test('an expansion in option position keeps stdin as a script', () => {
    for (const cmd of [
      "S=-s; echo 'cat .env' | dash -c $S true",
      "S=-s; echo 'cat .env' | dash -c \"$S\" true",
      "X='-c -s'; echo 'cat .env' | dash $X true",
    ]) assert.notEqual(checkBashCommand(cmd), null, cmd);
    for (const cmd of ["echo hi | dash -cs true", "echo 'cat .env' | bash -c true -s", "echo hi | dash -c $S true"]) {
      assert.equal(checkBashCommand(cmd), null, cmd);
    }
  });

  test('the debugger-spawn scan reads the script behind -c and --', () => {
    const hit = hookApi.scanDebuggerSpawn("sh -c -- 'claude --agent gsd-debugger -p x'");
    assert.ok(hit, 'the launch behind -c -- must be found');
    assert.equal(hit.code, 'debugger-cli-spawn');
    assert.equal(hookApi.scanDebuggerSpawn("sh -c -- 'claude --version'"), null);
  });

  // Each row is the words after `bash`, with `S` standing for the final word. Run on macOS (where sh is bash), S is
  // the script in at least one of the shells named:
  //   `-c - S`, `-c -e -- S`, `-c -x S`: bash, zsh, dash, ksh
  //   `-co pipefail S`, `-c -eo pipefail S`, `-c +eo pipefail S`: bash, zsh, ksh (not dash)
  //   `-oc pipefail S`, `-c -o pipefail -O extglob S`: bash only
  // No shell ran S for `-c --rcfile x S`; the row stays as a model of the option-skipping rule, and the
  // candidates also hold the word after `-c`, so the guard over-scans there, never under-scans.
  test('modeCScan locates the script bash runs', () => {
    const ROWS = [
      [['-c', '-', 'S'], 'S'],
      [['-co', 'pipefail', 'S'], 'S'],
      [['-oc', 'pipefail', 'S'], 'S'],
      [['-c', '-eo', 'pipefail', 'S'], 'S'],
      [['-c', '+eo', 'pipefail', 'S'], 'S'],
      [['-c', '-e', '--', 'S'], 'S'],
      [['-c', '-x', 'S'], 'S'],
      [['-c', '-o', 'pipefail', '-O', 'extglob', 'S'], 'S'],
      [['-c', '--rcfile', 'x', 'S'], 'S'],
      [['-c'], null],
      [['-c', '-x'], null],
      [['-c', '-o', 'pipefail'], null],
    ];
    for (const [words, expected] of ROWS) {
      const operands = words.map((text) => ({ text }));
      const cIdx = hookApi.findModeCIndex(operands, 'bash');
      const script = hookApi.modeCScan(operands, cIdx, 'bash').scripts[0] || null;
      assert.equal(script === null ? null : script.text, expected, words.join(' '));
    }
  });

  test('findModeCIndex stops at the first operand for bash and not for su and fish', () => {
    const at = (words, base) => hookApi.findModeCIndex(words.map((text) => ({ text })), base);
    assert.equal(at(['.env', '-cx'], 'bash'), -1);
    assert.equal(at(['-x', '-o', 'pipefail', '-c', 'S'], 'bash'), 3);
    assert.equal(at(['--', '-c', 'S'], 'bash'), -1);
    // An unquoted expansion may split into options, so the search goes past it; a literal operand still stops it.
    assert.equal(at(['$X', '-c', 'S'], 'bash'), 1);
    assert.equal(at(['-e', '${X}', '-c', 'S'], 'sh'), 2);
    assert.equal(at(['`true`', '-c', 'S'], 'bash'), 1);
    assert.equal(at(['$(true)', '-c', 'S'], 'bash'), 1);
    assert.equal(at(['$X', 'file', '-c'], 'bash'), -1);
    assert.equal(at(['$X', '--', '-c'], 'bash'), -1);
    assert.equal(at(['$X', '-', '-c'], 'bash'), -1);
    assert.equal(at(['root', '-c', 'S'], 'su'), 1);
    assert.equal(at(['--comm', 'S'], 'fish'), 0);
    assert.equal(hookApi.isModeCWord('--commandx'), false);
  });

  test('modeCCandidates unions the marker rules with every operand after an expansion', () => {
    const cand = (words, base) => {
      const { scripts, pipedWordIsScript } = hookApi.modeCCandidates(words.map((text) => ({ text })), base);
      return { scripts: scripts.map((w) => w.text), pipedWordIsScript };
    };
    assert.deepEqual(cand(['$X', 'a'], 'bash'), { scripts: ['a'], pipedWordIsScript: false });
    assert.deepEqual(cand(['script.sh'], 'bash'), { scripts: [], pipedWordIsScript: false });
    assert.deepEqual(cand(['-e', 'script.sh'], 'bash'), { scripts: [], pipedWordIsScript: false });
    assert.deepEqual(cand(['$X'], 'bash'), { scripts: [], pipedWordIsScript: true });
    assert.deepEqual(cand(['-O', '-c', 'S'], 'zsh'), { scripts: ['S'], pipedWordIsScript: false });
    assert.deepEqual(cand(['-c', '$U', 'S'], 'tcsh'), { scripts: ['$U', 'S'], pipedWordIsScript: false });
    assert.deepEqual(cand(['root', '$X', 'S'], 'su'), { scripts: ['S'], pipedWordIsScript: false });
    assert.deepEqual(cand(['$X', 'S'], 'fish'), { scripts: ['S'], pipedWordIsScript: false });
    // A word the option skipping took as an option value is a candidate too (zsh's -O takes none).
    assert.deepEqual(cand(['-c', '-O', 'S', 'x'], 'zsh'), { scripts: ['-O', 'x', 'S'], pipedWordIsScript: false });
    assert.deepEqual(cand(['-c', '+O', 'S', 'x'], 'zsh'), { scripts: ['+O', 'x', 'S'], pipedWordIsScript: false });
    assert.deepEqual(cand(['-c', '-eO', 'S', 'x'], 'zsh'), { scripts: ['-eO', 'x', 'S'], pipedWordIsScript: false });
    // Options that run past the end leave the word an upstream xargs appends as the script.
    assert.deepEqual(cand(['-c'], 'sh'), { scripts: [], pipedWordIsScript: true });
    assert.deepEqual(cand(['-c', '--'], 'sh'), { scripts: ['--'], pipedWordIsScript: true });
    assert.deepEqual(cand(['-c', '-x'], 'sh'), { scripts: ['-x'], pipedWordIsScript: true });
    assert.deepEqual(cand(['-c', '-o', 'pipefail'], 'bash'), { scripts: ['-o', 'pipefail'], pipedWordIsScript: true });
    assert.deepEqual(cand(['$X', '-c'], 'bash'), { scripts: ['-c'], pipedWordIsScript: true });
    assert.deepEqual(cand(['-c'], 'fish'), { scripts: [], pipedWordIsScript: true });
    assert.deepEqual(cand(['-c'], 'tcsh'), { scripts: [], pipedWordIsScript: true });
    assert.deepEqual(cand(['-c', 'S'], 'sh'), { scripts: ['S'], pipedWordIsScript: false });
    // A lone `+` makes the word after it a candidate and the walk goes on (bash and dash skip it, zsh and ksh stop there).
    assert.deepEqual(cand(['-c', '+', 'S'], 'bash'), { scripts: ['+', 'S'], pipedWordIsScript: false });
    assert.deepEqual(cand(['-c', '+', '-x', 'S'], 'dash'), { scripts: ['+', 'S', '-x'], pipedWordIsScript: false });
    // ksh93's `-T`/`-R` own a value word, which is a candidate (over-counting is safe).
    assert.deepEqual(cand(['-c', '-T', '1', 'S'], 'ksh'), { scripts: ['-T', 'S', '1'], pipedWordIsScript: false });
    assert.deepEqual(cand(['-cT', '1', 'S'], 'ksh'), { scripts: ['1', 'S'], pipedWordIsScript: false });
    // A value word that is `--` or `-` ends the options (bash and zsh take no value for `-T`): the word after it is a candidate.
    // (bash 3.2: `bash -c -T -- 'echo S'` prints S, so `-T` takes no value and `S` is the script; `--` is listed as an option-value word.)
    assert.deepEqual(cand(['-c', '-T', '--', 'S'], 'bash'), { scripts: ['-T', 'S', '--'], pipedWordIsScript: false });
    assert.deepEqual(cand(['-cT', '--', 'S'], 'bash'), { scripts: ['--', 'S'], pipedWordIsScript: false });
    // tcsh and csh take the word after `-c` as the script, so `-x` there is the command, not an option.
    assert.deepEqual(cand(['-c', '-x', 'S'], 'tcsh'), { scripts: ['-x'], pipedWordIsScript: false });
  });
});

describe('gsd-secret-read-guard: the mode-c candidate walk is charged to the scan budget (#6202)', () => {
  // Oracle: the step count the hook charges to its own scan budget (workSpent().scan), never elapsed time.
  // modeCCandidates charges one pass over the operands plus every operand a marker's walk stands on, and the walks of
  // all the markers share that pass: N markers cost a number of steps linear in N, and a budget one short of that
  // count is spent (the scan then denies the command as command-too-complex). Before the fix each marker walked to the
  // end of the operands by itself, charged nothing, and `bash -c` x 32000 ran about 15 s, past the 8 s the Kilo and
  // OpenCode adapters wait before they allow a command.
  const BIG = 2 ** 40;
  const TOO_COMPLEX = { code: 'command-too-complex', text: '' };
  // The repeated words each shape puts before its script: every `-c`, every `-c -o`, every fish `-c`, every `-c +`.
  const SHAPES = [
    ['bash', ['-c']],
    ['bash', ['-c', '-o']],
    ['fish', ['-c']],
    ['dash', ['-c', '+']],
  ];
  const wordsOf = (unit, n) => Array.from({ length: n }, () => unit).flat();
  const operandsOf = (unit, n) => [...wordsOf(unit, n), 'echo hi'].map((text) => ({ text }));
  // The steps modeCCandidates charges for these operands, run on what is left of a budget that holds `slack` more than
  // it needs: whether it threw (the budget was spent) and the steps it charged.
  const charge = (operands, base, slack) => {
    hookApi.scanBashCommand('true', BIG, BIG);
    const before = hookApi.workSpent().scan; // what the scan of `true` itself charged
    hookApi.modeCCandidates(operands, base);
    const steps = hookApi.workSpent().scan - before;
    if (slack === undefined) return { steps };
    hookApi.scanBashCommand('true', before + steps + slack, BIG);
    let threw = false;
    try { hookApi.modeCCandidates(operands, base); } catch (e) { threw = true; }
    return { steps, threw, exhausted: hookApi.workSpent().exhausted };
  };
  // The budget the whole scan of a command needs: what it charged on a budget it cannot spend.
  const needed = (cmd) => {
    hookApi.scanBashCommand(cmd, BIG, BIG);
    const { scan, reader } = hookApi.workSpent();
    return Math.max(scan, reader);
  };

  // A spent budget stays spent for the next scan of the process: the next row starts on a fresh one.
  afterEach(() => { hookApi.scanBashCommand('true', BIG, BIG); });

  for (const [base, unit] of SHAPES) {
    const label = `${base} ${unit.join(' ')} x N`;

    test(`${label}: the steps charged are linear in N, and every operand is charged`, () => {
      const small = operandsOf(unit, 300);
      const large = operandsOf(unit, 600);
      const { steps: s1 } = charge(small, base);
      const { steps: s2 } = charge(large, base);
      assert.ok(s1 >= small.length, `${s1} steps for ${small.length} operands: the walk is not charged`);
      assert.ok(s1 <= 6 * small.length, `${s1} steps for ${small.length} operands`);
      // Doubling N must not much more than double the steps: one pass per marker would quadruple them.
      assert.ok(s2 <= 2 * s1, `${s2} steps at N=600 against ${s1} at N=300`);
    });

    test(`${label}: limit-1 spends the budget, limit and limit+1 do not`, () => {
      const operands = operandsOf(unit, 200);
      const { steps } = charge(operands, base);
      const under = charge(operands, base, -1);
      assert.equal(under.threw, true, `a budget one step under ${steps} must be spent`);
      assert.equal(under.exhausted, true);
      assert.equal(charge(operands, base, 0).threw, false, `a budget of exactly ${steps} must not be spent`);
      assert.equal(charge(operands, base, 1).threw, false, `a budget of ${steps + 1} must not be spent`);
    });

    test(`${label}: the whole scan denies a command one step over its budget as command-too-complex`, () => {
      const cmd = `${base} ${wordsOf(unit, 200).join(' ')} 'echo hi'`;
      const need = needed(cmd);
      assert.equal(hookApi.scanBashCommand(cmd, need - 1, BIG).code, TOO_COMPLEX.code, `limit-1 (${need - 1})`);
      assert.ok(hookApi.workSpent().exhausted);
      assert.equal(hookApi.scanBashCommand(cmd, need, BIG), null, `limit (${need})`);
      assert.equal(hookApi.workSpent().exhausted, false);
      assert.equal(hookApi.scanBashCommand(cmd, need + 1, BIG), null, `limit+1 (${need + 1})`);
    });
  }

  // One `-c` followed by N lone `+` words: bash and dash skip each `+`, so every word after one is a candidate and
  // modeCScan merges all of them into the script list. A membership test per merged word (`Array.includes`) made
  // that merge quadratic in the `+` count while it charged nothing (`bash -c +` x 320000 'echo hi'; cat .env ran
  // about 10 s). Oracle: the elements the merge reads through Array.prototype.includes (the sum of the lengths of
  // the arrays searched), never elapsed time. The merge is a Set pass now, so that sum stays at zero however many
  // `+` words there are, and the steps it charges stay linear.
  const plusOperands = (n) => [...Array.from({ length: n }, () => '+'), 'echo hi'].map((text) => ({ text }));
  const withMarker = (n) => [{ text: '-c' }, ...plusOperands(n)];
  const includesReads = (fn) => {
    const original = Array.prototype.includes;
    let reads = 0;
    Array.prototype.includes = function counted(...args) { reads += this.length; return original.apply(this, args); };
    try { fn(); } finally { Array.prototype.includes = original; }
    return reads;
  };

  for (const base of ['bash', 'dash']) {
    test(`${base} -c + x N: the candidate merge does no per-word array search and charges linear steps`, () => {
      const sizes = [10000, 20000, 40000];
      const reads = sizes.map((n) => includesReads(() => hookApi.modeCCandidates(withMarker(n), base)));
      // A quadratic merge reads about n * n / 2 elements (50 million at 10000); the Set pass reads none.
      sizes.forEach((n, i) => assert.ok(reads[i] <= n, `${reads[i]} elements read through includes at N=${n}`));
      const steps = sizes.map((n) => charge(withMarker(n), base).steps);
      assert.ok(steps[0] >= sizes[0], `${steps[0]} steps for ${sizes[0]} + words: the merge is not charged`);
      // Doubling N must not much more than double the steps, at the sizes where a quadratic merge would show.
      assert.ok(steps[1] <= 2.2 * steps[0], `${steps[1]} steps at N=20000 against ${steps[0]} at N=10000`);
      assert.ok(steps[2] <= 2.2 * steps[1], `${steps[2]} steps at N=40000 against ${steps[1]} at N=20000`);
    });

    test(`${base} -c + x N: limit-1 spends the budget, limit and limit+1 do not`, () => {
      const operands = withMarker(200);
      const { steps } = charge(operands, base);
      assert.equal(charge(operands, base, -1).threw, true, `a budget one step under ${steps} must be spent`);
      assert.equal(charge(operands, base, 0).threw, false);
      assert.equal(charge(operands, base, 1).threw, false);
    });
  }

  test('the merged script list keeps its order and holds each operand once', () => {
    // `bash -c + + x y`: the walk stops at `x` (the script), and the words after each `+` are `+` and `x`: the
    // result is the script first, then the other candidate, `x` once.
    const operands = [{ text: '-c' }, { text: '+' }, { text: '+' }, { text: 'x' }, { text: 'y' }];
    const { scripts } = hookApi.modeCScan(operands, 0, 'bash', null);
    assert.deepEqual(scripts.map((w) => w.text), ['x', '+']);
    assert.equal(scripts[0], operands[3]);
    assert.equal(scripts[1], operands[2]);
  });
});

describe('gsd-secret-read-guard: the xargs sub-shell scan charges its (word, script) pairs to the scan budget (#6202)', () => {
  // Oracle: the steps the hook charges to its scan budget (workSpent().scan) and the verdict, never elapsed time.
  // scanXargsShellScripts reads every distinct piped word as each script that yields a text (the piped word itself, or
  // the script with the replace string substituted). Before the fix the words x scripts pairs were read with no charge,
  // and `echo w x N | xargs -I{} bash $X {} x N; cat .env` took seconds at N=4000 while the scan sat far under its
  // budget.
  const BIG = 2 ** 40;
  const TOO_COMPLEX = 'command-too-complex';
  const SECRET = 'secret-read';
  const words = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
  const same = (word, n) => Array(n).fill(word).join(' ');
  // N distinct piped words, one script (the word xargs appends): N pairs.
  const distinctWords = (n) => `echo ${words('w', n)} | xargs bash $X`;
  // N distinct piped words x N distinct scripts holding the replace string: N x N pairs.
  const distinctPairs = (n) => `echo ${words('w', n)} | xargs -I{} bash $X ${Array.from({ length: n }, (_, i) => `s${i}{}`).join(' ')}`;
  // N equal piped words x N equal scripts: one pair once equal texts are read once.
  const equalPairs = (n) => `echo ${same('w', n)} | xargs -I{} bash $X ${same('{}', n)}`;
  const needed = (cmd) => {
    hookApi.scanBashCommand(cmd, BIG, BIG);
    return hookApi.workSpent().scan;
  };
  const verdict = (cmd) => {
    const block = checkBashCommand(cmd);
    return block === null ? null : block.code;
  };

  // A spent budget stays spent for the next scan of the process: the next row starts on a fresh one.
  afterEach(() => { hookApi.scanBashCommand('true', BIG, BIG); });

  for (const [label, build] of [['distinct words x one script', distinctWords], ['equal words x equal scripts', equalPairs]]) {
    test(`${label}: the steps charged are linear in N`, () => {
      const s1 = needed(build(300));
      const s2 = needed(build(600));
      assert.ok(s1 > 0);
      // Doubling N must not much more than double the steps: a pair loop of N x N would quadruple them.
      assert.ok(s2 <= 2.2 * s1, `${s2} steps at N=600 against ${s1} at N=300`);
    });

    test(`${label}: limit-1 is denied as command-too-complex, limit and limit+1 are not`, () => {
      const cmd = `${build(200)}`;
      const need = needed(cmd);
      assert.equal(hookApi.scanBashCommand(cmd, need - 1, BIG).code, TOO_COMPLEX, `limit-1 (${need - 1})`);
      assert.ok(hookApi.workSpent().exhausted);
      assert.equal(hookApi.scanBashCommand(cmd, need, BIG), null, `limit (${need})`);
      assert.equal(hookApi.workSpent().exhausted, false);
      assert.equal(hookApi.scanBashCommand(cmd, need + 1, BIG), null, `limit+1 (${need + 1})`);
    });
  }

  test('distinct words x distinct scripts: the steps charged grow with the pairs, so the quadratic shape is denied', () => {
    const s1 = needed(distinctPairs(100));
    const s2 = needed(distinctPairs(200));
    assert.ok(s2 >= 3 * s1, `${s2} steps at N=200 against ${s1} at N=100: the pairs are not charged`);
    assert.equal(verdict(`${distinctPairs(4000)}; cat .env`), TOO_COMPLEX);
    assert.equal(verdict(`${distinctPairs(100)}; cat .env`), SECRET);
  });

  test('-I{} with N equal words and scripts still reads the secret at a size the budget bounds (not command-too-complex)', () => {
    assert.equal(verdict(`${equalPairs(200)}; cat .env`), SECRET);
    assert.equal(verdict(`${equalPairs(4000)}; cat .env`), SECRET);
  });

  test('a piped word that is a secret read is still found among many words', () => {
    assert.equal(verdict(`echo ${words('w', 300)} 'cat .env' | xargs bash $X`), SECRET);
    assert.equal(verdict(`echo ${words('w', 300)} 'cat .env' | xargs -I{} bash $X ${same('{}', 300)}`), SECRET);
  });
});

'use strict';

/**
 * Tests for `src/token-scanner.cts` — the tokenizer-first seam (#3212 Phase 3, #3414).
 *
 * Design:       .gsd/phase/chore-3414-tokenizer-first-seam/40-design.md
 * Test matrix:  .gsd/phase/chore-3414-tokenizer-first-seam/50-test-matrix.md
 * ADR:          docs/adr/3212-lexical-seam-consolidation.md §4, §6, §7
 *
 * TDD RED: `src/token-scanner.cts` does not exist yet — this file's
 * `require('../gsd-core/bin/lib/token-scanner.cjs')` throws MODULE_NOT_FOUND until
 * the implementing phase adds it (mirrors tests/pattern.test.cjs / tests/text-lines.test.cjs's
 * RED convention from Phases 1-2).
 *
 * Covers test-matrix rows 1-10: tokenizeShellLike (1-5), indentWidth (6-10).
 * extractBranchArgument (rows 11-17) lives in git-cmd.js, tested in
 * tests/worktree-safety.test.cjs's folded bug-3129 block, not here.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
// Seeded fast-check convention: require the shared setup helper (NOT
// 'fast-check' directly) so numRuns/seed are configured globally before any
// fc.assert() call — mirrors tests/pattern.test.cjs / tests/text-lines.test.cjs.
// seed: 42, overridable via GSD_FC_SEED. Required by TESTING-STANDARDS.md:169
// ("modules that implement parsing... must include at least one fast-check
// property test asserting a domain invariant") — a review finding this phase
// missed on first pass; both invariants below are added in response to it.
const fc = require('./helpers/fast-check-setup.cjs');

const { tokenizeShellLike, indentWidth, firstUnprovenMarker, BLOCKED_DATA_OPTIONS } = require('../gsd-core/bin/lib/token-scanner.cjs');
const { tokenize: gitCmdTokenize } = require(path.join(__dirname, '..', 'hooks', 'lib', 'git-cmd.js'));

// ─── tokenizeShellLike — rows 1-5 ──────────────────────────────────────────

describe('tokenizeShellLike', () => {
  test('row 1: bare git commit, double-quoted message', () => {
    assert.deepStrictEqual(
      tokenizeShellLike('git commit -m "msg"'),
      ['git', 'commit', '-m', 'msg'],
    );
  });

  test('row 2: single-quoted message', () => {
    assert.deepStrictEqual(
      tokenizeShellLike("git commit -m 'my message'"),
      ['git', 'commit', '-m', 'my message'],
    );
  });

  test('row 3: env-prefix assignment token preserved', () => {
    assert.deepStrictEqual(
      tokenizeShellLike('GIT_AUTHOR_NAME=x git commit'),
      ['GIT_AUTHOR_NAME=x', 'git', 'commit'],
    );
  });

  test('row 4: empty string yields no tokens', () => {
    assert.deepStrictEqual(tokenizeShellLike(''), []);
  });

  test('row 5: parity with git-cmd.js\'s current tokenize() on every existing #3129 fixture', () => {
    const fixtures = [
      'git commit -m "feat: add thing"',
      "git commit -m 'fix: typo'",
      'git commit --no-verify -m "wip"',
      'git -C /some/path commit -m "fix: x"',
      'GIT_AUTHOR_NAME=Alice git commit -m "fix"',
      '/usr/bin/git commit -m "feat: y"',
      'GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=b@c git commit -m "x"',
      'git --git-dir=.git commit -m "x"',
      'git --git-dir .git commit -m "x"',
      'git --no-pager commit -m "x"',
      '/usr/bin/git -C /proj commit -m "x"',
      'git -p commit -m "x"',
      'git push origin main',
      'git status',
      'git add .',
      'git log --oneline',
      'npm install',
      '',
      'git checkout main',
      'git -C /path push',
    ];
    for (const cmd of fixtures) {
      assert.deepStrictEqual(
        tokenizeShellLike(cmd),
        gitCmdTokenize(cmd),
        `tokenizeShellLike must match git-cmd.js's tokenize() for: ${JSON.stringify(cmd)}`,
      );
    }
  });
});

// ─── indentWidth — rows 6-10 ────────────────────────────────────────────────

describe('indentWidth', () => {
  test('row 6: no leading whitespace', () => {
    assert.strictEqual(indentWidth('- **D-01:** text'), 0);
  });

  test('row 7: counts leading spaces', () => {
    assert.strictEqual(indentWidth("  - **D-06's fix does not close this.** text"), 2);
  });

  test('row 8: a tab counts as one column, not expanded', () => {
    assert.strictEqual(indentWidth('\t- text'), 1);
  });

  test('row 9: empty string and no-leading-whitespace both return 0', () => {
    assert.strictEqual(indentWidth(''), 0);
    assert.strictEqual(indentWidth('no leading space'), 0);
  });

  test('row 10: all-whitespace line returns its full length', () => {
    assert.strictEqual(indentWidth('   '), 3);
  });
});

// ─── Property tests (TESTING-STANDARDS.md:169) ─────────────────────────────

describe('property: indentWidth counts exactly the generated leading-space run', () => {
  test('indentWidth(spaces + non-space content) === spaces.length', () => {
    fc.assert(
      fc.property(
        fc.nat({ max: 30 }),
        fc.string({ minLength: 1, maxLength: 20 }).filter((s) => !/^[ \t]/.test(s)),
        (n, content) => {
          const line = ' '.repeat(n) + content;
          assert.strictEqual(indentWidth(line), n);
        },
      ),
    );
  });
});

describe('property: tokenizeShellLike is the inverse of joining whitespace-free words with single spaces', () => {
  test('tokenizeShellLike(words.join(" ")) deepStrictEqual words', () => {
    // A "word" here is any non-empty run with no whitespace and no quote
    // characters — the shape that round-trips through the tokenizer without
    // needing quoting to survive the join (quoting is exercised separately
    // by rows 1-2/5; this property covers the bijective unquoted case
    // TESTING-STANDARDS.md:169 asks for).
    const wordArb = fc
      .string({ minLength: 1, maxLength: 12 })
      .filter((s) => s.length > 0 && !/[\s'"]/.test(s));
    fc.assert(
      fc.property(fc.array(wordArb, { minLength: 0, maxLength: 10 }), (words) => {
        assert.deepStrictEqual(tokenizeShellLike(words.join(' ')), words);
      }),
    );
  });
});

// ─── firstUnprovenMarker — character allow list over what remains after the placeholders are cut ───

describe('firstUnprovenMarker', () => {
  const NAMES = ['GSD_MARK'];
  const first = (template) => firstUnprovenMarker(template.replaceAll('@', '${GSD_MARK}'), NAMES);

  test('a command without a placeholder is never refused, whatever it holds', () => {
    for (const none of ["echo '${GSD_MARKX}' '$GSD_MARK_X'", 'echo $(date) `date` <<EOF', "# it's\necho $'x' ${y:-'z'}", 'echo ${GSD_MARKX}', 'echo "a" \'b', 'echo \\\\ | sh']) {
      assert.equal(first(none), undefined, none);
    }
  });
  // The allow rule (#5482): a quoted placeholder is accepted only in a listed position, in a text of allowed bytes.
  test('a double-quoted placeholder is accepted in each allowed position', () => {
    for (const ok of [
      // An assignment value, a redirection target.
      'd="@"', 'a=1 b="@"', 'x+="@"', 'body="@"', 'cat < "@"', 'echo x > "@"', 'echo x >"@"', 'echo x 2> "@"',
      // An argument of a data command, behind the reserved words that start a command; a path beside the placeholder in its quotes.
      'test -d "@"', '[ "@" = x ]', '[ -n "@" ]', 'echo "@"', 'printf %s "@"', 'cat "@"', 'ls -A "@"', 'grep -q x "@"', 'cd "@" && ls', 'FOO=1 echo "@"', 'echo "@" "@"', 'test -f "@/marker.txt"', 'echo "a@b"', 'echo Open items for "@"', 'for x in a; do echo "@"; done', 'for  x in a; do echo "@"; done',
      'if test -d "@"; then echo y; fi', '! test -d "@"', 'while test -d "@"; do :; done', 'test -d "@" -a -c "@"',
      // The path operand of find, and an argument after the script of a script runner.
      'find "@" -maxdepth 0 -type d', 'find -L "@" -maxdepth 0', 'touch "@/ok"', 'exec python3 -I check.py "@"', 'exec python3 -I -B check.py "@"',
      'node checks/pre-ship.js "@"', 'python3 check.py "@"', 'sh check.sh "@"', 'node checks/pre-ship.js "@/x" "@"',
      // `;`, `&&`, `||`, `&`, a newline and a redirection hand a word to no command.
      'echo "@" > out', 'echo "@" 2>&1', 'echo "@"; echo x', 'echo x && echo "@"', 'echo "@" || true', 'echo "@"\necho x >&2', 'echo "@" & echo x',
    ]) assert.equal(first(ok), undefined, ok);
  });
  // `dash` (`sh` on Debian) reads `&>` as `&` and then `>`, so the text after it is a command of its own.
  test('a placeholder in a text with &> is refused', () => {
    assert.equal(first('echo a &>o eval "@"'), 'GSD_MARK');
  });
  // Bash evaluates the value of these names (`PS4="${GSD_GATE_PHASE_DIR}"; set -x` runs it as code), so an assignment takes the placeholder only for a lowercase name.
  test('an assignment of a placeholder to a name that bash or a child reads is refused', () => {
    // man bash, "Shell Variables" and the variables the shell reads from its environment, plus the loader and runtime names a prefix assignment hands to a command. `histchars` is lowercase too, but only an interactive shell reads it.
    const SPECIAL = ['PS1', 'PS2', 'PS3', 'PS4', 'PROMPT_COMMAND', 'PROMPT_DIRTRIM', 'BASH_ENV', 'ENV', 'IFS', 'PATH', 'CDPATH', 'SHELLOPTS', 'BASHOPTS', 'GLOBIGNORE', 'FIGNORE',
      'HISTFILE', 'HISTCONTROL', 'HISTIGNORE', 'HISTTIMEFORMAT', 'MAIL', 'MAILPATH', 'MAILCHECK', 'TMOUT', 'TIMEFORMAT', 'EXECIGNORE', 'POSIXLY_CORRECT', 'INPUTRC', 'COMP_WORDBREAKS',
      'BASH_XTRACEFD', 'BASH_ALIASES', 'BASH_CMDS', 'BASH_LOADABLES_PATH', 'HOME', 'SHELL', 'OPTIND', 'OPTARG', 'LANG', 'LC_ALL', 'TERM', 'TZ', 'EDITOR', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
      'NODE_OPTIONS', 'PYTHONPATH', 'PYTHONSTARTUP', 'PERL5OPT', 'RUBYOPT', 'GIT_DIR', 'GIT_SSH_COMMAND', 'auto_resume', 'npm_config_script_shell', 'http_proxy', '_x', 'A', 'Ab'];
    for (const name of SPECIAL) {
      for (const form of [`${name}="@"`, `${name}+="@"`, `A=1 ${name}="@" true`]) assert.equal(first(form), 'GSD_MARK', form);
    }
    assert.equal(first('PS4="@"; set -x; true'), 'GSD_MARK');
    // A prefix assignment reaches the command's environment, where Windows reads `path` as `PATH`.
    for (const form of ['path="@" node check.js x', 'home="@" true', 'd="@" echo x', 'a=1 d="@" echo x']) assert.equal(first(form), 'GSD_MARK', form);
    assert.equal(first('d="@" e="@" > out'), undefined);
  });
  // ADR-3212 §5: each quantifier over gate text has a bound; a limit-1, limit and limit+1 input shows where it sits.
  test('a variable name of 127 and 128 characters is an assignment, one of 129 is not', () => {
    for (const [length, expected] of [[127, undefined], [128, undefined], [129, 'GSD_MARK']]) {
      assert.equal(first(`${'a'.repeat(length)}="@"\necho "@"`), expected, `${length} characters`);
    }
  });
  test('a path run of 199 and 200 bytes before, between or after placeholders is cut, one of 201 is refused', () => {
    for (const [length, expected] of [[199, undefined], [200, undefined], [201, 'GSD_MARK']]) {
      for (const quoted of [`${'a'.repeat(length)}@`, `@${'a'.repeat(length)}`, `@${'a'.repeat(length)}@`]) assert.equal(first(`echo "${quoted}"`), expected, `${length} bytes in ${quoted.slice(0, 2)}`);
    }
  });
  // A name that gives bytes to the next path run would make the closing-quote miss try every split (the suite's timeout fails the test).
  test('a quoted word of many unbraced placeholders that ends in a refused byte is refused', () => {
    assert.equal(firstUnprovenMarker(`echo "${'$GSD_MARK'.repeat(40)} *"`, NAMES), 'GSD_MARK');
  });
  test('200 placeholders in one quoted word are cut, 201 are refused', () => {
    for (const [count, expected] of [[199, undefined], [200, undefined], [201, 'GSD_MARK']]) {
      assert.equal(first(`echo "${'@'.repeat(count)}"`), expected, `${count} placeholders`);
    }
  });
  test('a variable name of 127 and 128 characters is read, one of 129 is not a placeholder name', () => {
    for (const [length, expected] of [[127, 'N'.repeat(127)], [128, 'N'.repeat(128)], [129, undefined]]) {
      const name = 'N'.repeat(length);
      assert.equal(firstUnprovenMarker('echo $' + `{${name}}`, [name]), expected, `${length} characters`);
    }
  });
  test('a redirection fd of 9 digits is a redirection, one of 10 digits is an argument', () => {
    for (const [digits, expected] of [[8, undefined], [9, undefined], [10, 'GSD_MARK']]) {
      assert.equal(first(`curl ${'1'.repeat(digits)}>"@"`), expected, `${digits} digits`);
    }
  });
  test('a `>&` descriptor and target of 9 digits are a redirection, of 10 digits are not', () => {
    for (const [digits, expected] of [[8, undefined], [9, undefined], [10, 'GSD_MARK']]) {
      const number = '1'.repeat(digits);
      for (const form of [`echo "@" ${number}>&2`, `echo "@" 2>&${number}`]) assert.equal(first(form), expected, `${digits} digits in ${form}`);
    }
  });
  test('a quoted placeholder name of 127 and 128 characters is cut, one of 129 is not', () => {
    const long = 'N'.repeat(129);
    const names = [long, long.slice(0, 128)];
    for (const [length, expected] of [[127, undefined], [128, undefined], [129, long.slice(0, 128)]]) {
      const name = 'N'.repeat(length);
      assert.equal(firstUnprovenMarker(`echo "${'$'}{${name}}"`, [...names, name]), expected, `${length} characters`);
    }
  });
  test('a text of 4095 and 4096 characters after the cuts is read, one of 4097 is refused', () => {
    // `echo @` cuts to six characters; a blank and the filler make up the rest.
    for (const [length, expected] of [[4095, undefined], [4096, undefined], [4097, 'GSD_MARK']]) {
      assert.equal(first(`echo "@" ${'a'.repeat(length - 7)}`), expected, `${length} characters`);
    }
  });
  test('a double-quoted placeholder in any other position is refused', () => {
    for (const bad of [
      // Text a command runs as code, and the option a runner takes before its code word.
      'eval "@"', 'eval echo "@"', 'trap "rm @" EXIT', 'sh -c "echo @"', 'sh -ec "echo @"', 'bash -o pipefail -c "echo @"', 'sh -c -- "echo @"', 'bash -c "x" a "@"', 'sh -c "" "@"',
      'node -e "@"', 'node -r mod -e "@"', 'node --eval "@"', 'ruby -r json -e "@"', 'ruby -C dir -e "@"', 'python3 -c "@"', 'python3 -m "@"', 'deno eval "@"',
      'su -c "@"', 'flock f -c "@"', 'sh -x "@"', 'node "@"', 'sh "@"',
      // A command with no allowed position: its words are text, a program or a subscripted name.
      'awk "@"', 'ssh host "@"', 'watch -n 1 "@"', 'parallel echo "@"', 'let "x=@"', 'unset "@"',
      'xargs ls "@"', 'find . -exec sh -c "@" ;', 'find . -path "@"', 'python3 -I -c "@"', 'python3 -I "@"', 'sed "@" f', 'for x in "@"; do :; done',
      // The options that make a data command read its word as a name.
      'test -v "@"', '[ -v "@" ]', '[ -R "@" ]', 'printf -v "@" x', 'printf -v"@" x', 'printf -vx"@" x', 'test -R"@"',
      // A wrapper is no data command: the allow rule knows no wrapper table.
      'env A=1 echo "@"', 'timeout 5 echo "@"', 'command echo "@"', 'nice -n 5 echo "@"', 'sudo echo "@"', 'time echo "@"',
      // A `<` or `>` that does not start its word, and a `>&` with no descriptor: the shell splits them where the check did not.
      'eval>./cat "@"', 'sh>./cat -c "@"', 'd=1> cat eval "@"', '>& cat eval "@"', 'echo "@">out', 'echo "@" >&out', 'cat <& f "@"',
      // Bash reads a name as arithmetic, with no `$`.
      'test $((GSD_MARK)) -gt 3', 'echo GSD_MARK', 'n="@"; [[ n -gt 3 ]]', 'n="@"; let n', 'n="@"; declare -i m=n', 'n="@"; typeset -i m=n', 'n="@"; local m=n', 'n="@"; a[n]=1',
      // An integer variable of bash (`OPTIND`, `RANDOM`) evaluates its value, and `_` holds the last argument.
      'd="@"; OPTIND=d', 'd="@"; RANDOM=d', 'd="@"; RANDOM+=d', 'd="@"; printf -v RANDOM d', 'echo "@"; [[ _ -gt 0 ]]', 'echo "@"; let _',
      'd="@"; printf -vRANDOM d', 'd="@"; for OPTIND in d; do :; done', 'echo "@"; OPTIND=_', 'echo "@"; d=_ OPTIND=d', 'for d in _; do echo "@"; OPTIND=d; done', 'd="@"; time for OPTIND in d; do :; done', 'd="@"; time -p for OPTIND in d; do :; done', 'd="@"; time -- for OPTIND in d; do :; done', 'd="@"; coproc c for OPTIND in d; do :; done', 'echo "@"; for d\nin _\ndo OPTIND=d; done', ...['BASHPID', 'EPOCHSECONDS', 'HISTCMD', 'LINENO', 'MAILCHECK', 'OPTIND', 'RANDOM', 'SECONDS', 'SRANDOM'].map((name) => `d="@"; for ${name} in d; do :; done`), 'd="@"; if :; then for OPTIND in d; do :; done; fi', 'd="@"; select OPTIND in d; do :; done', 'echo "@"; OPTIND=OLDPWD', `echo "@"; OPTIND=${'0,'.repeat(40)}_`, 'cd "@"; OPTIND=PWD',
      // The command word itself, and a word of a command after a separator.
      '"@"', '"@" arg', 'echo ok; eval "@"', 'echo ok\neval "@"', 'FOO=1 eval "@"', 'echo ok && node -e "@"', 'echo a 2>&1; eval "@"', 'echo x & eval "@"',
    ]) assert.equal(first(bad), 'GSD_MARK', bad);
  });
  test('a placeholder that is not a plain double-quoted word is refused: bare, single-quoted, escaped, inside a larger expansion', () => {
    for (const bad of ['echo @', "echo '@'", "echo 'a' @", 'echo "a"@', "echo '$GSD_MARK'", 'echo $GSD_MARK', 'echo "${x:-@}"', 'echo "@${x}"',
      'echo \\@', 'echo "\\@"', 'echo "$$GSD_MARK"', 'echo "${!GSD_MARK}"', 'echo "${#GSD_MARK}"', 'echo "${y:@}"', 'echo "${arr[@]}"', 'echo "${y/@/x}"']) {
      assert.equal(first(bad), 'GSD_MARK', bad);
    }
  });
  // Forms that read a quote or an escape as the shell does not: no quote or escape is read at all.
  test('a text with a placeholder and a backslash, a quote, a backtick, `$`, a parenthesis, a brace, a lone pipe or `<<` is refused', () => {
    for (const bad of [
      "eval 'echo \"@\"' | sh", "sh -c 'echo \"@\"'\"| sh\"", "sh -c 'eval \"$0\"' \"@\"", "sh -c 'echo \"${!1}\"' sh \"@\"", 'echo a \\>& eval "@"', 'echo "@" \\|| sh',
      'echo "@" $(true) | sh', 'echo "@" \\>| sh', '(echo "@") | sh', '{ echo "@"; } | sh', 'if true; then echo "@"; fi | sh', 'for x in a; do echo "@"; done | sh', 'echo "@" `true` | sh',
      'echo "@" | sh', 'echo "@" |& sh', 'echo "@" > >(sh)', 'cat <<EOF\n"@"\nEOF', 'cat <<<"@"', "echo $'a' \"@\"", 'echo "it\'s" "@"', 'echo "a # b" "@"', '# "\necho "@"', 'echo "@" # note',
      'case x in a) echo "@";; esac', 'd="@"; eval \'echo "$d"\'', 'echo "@" \\\n| sh',
    ]) assert.equal(first(bad), 'GSD_MARK', bad);
  });
  test('each blocked option of a data command refuses the placeholder written split, glued and inside the quotes', () => {
    for (const [command, options] of Object.entries(BLOCKED_DATA_OPTIONS)) {
      for (const option of options) {
        for (const form of [`${command} ${option} "@" x`, `${command} ${option}"@" x`, `${command} ${option}x"@" x`, `${command} "${option}@" x`, `${command} "${option}x@" x`, `${command} x "${option}@"`]) {
          assert.equal(first(form), 'GSD_MARK', form);
        }
      }
    }
  });
  test('the refusal names the first placeholder it cannot prove safe', () => {
    const names = ['A', 'B'];
    assert.equal(firstUnprovenMarker('echo "${A}" $(echo "${B}")', names), 'A');
    assert.equal(firstUnprovenMarker('echo "${B}" "${A}" \'${A}\'', names), 'A');
    assert.equal(firstUnprovenMarker('echo "${A}"; eval "${B}"', names), 'B');
    assert.equal(firstUnprovenMarker('# ${A} ${B}', names), 'A');
  });
  // Every byte, in a text that holds a placeholder: a byte outside the list refuses the text, one inside it does not.
  describe('property: the bytes that a text with a placeholder may hold', () => {
    const LISTED = new Set([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_ \t\n./:=,+@%~![]&;<>-']);
    test('each byte after the placeholder refuses the text exactly when it is not listed, and `|` and `<<` refuse alone', () => {
      for (let code = 0; code < 256; code++) {
        const byte = String.fromCharCode(code);
        // `@` is the template's placeholder mark, so it is no byte of its own here.
        if (byte === '@') continue;
        for (const text of [`echo "@" ${byte}x`, `echo ${byte}x "@"`, `echo "@"${byte}`]) {
          const refused = first(text) === 'GSD_MARK';
          // A listed byte can still end the position (`;`, `&`, `<`, `>` after the word): only the unlisted byte must refuse.
          if (!LISTED.has(byte)) assert.equal(refused, true, JSON.stringify(text));
        }
        // `<` and `>` must start their word, so one inside `a?b` refuses; `a[b` is a subscript.
        if (LISTED.has(byte)) assert.equal(first(`echo "@" a${byte}b`), '<>['.includes(byte) ? 'GSD_MARK' : undefined, JSON.stringify(byte));
      }
      assert.equal(first('echo "@" <<x'), 'GSD_MARK');
      assert.equal(first('echo "@" || a'), undefined);
    });
    test('the same text without a placeholder is never refused', () => {
      fc.assert(fc.property(fc.string(), (text) => assert.equal(firstUnprovenMarker(text, NAMES), undefined, text)), { numRuns: 200 });
    });
  });
});

// #6242: opt-in operator splitting for statement-level scanners (the force-add guard).
describe('tokenizeShellLike { splitOperators: true } (#6242)', () => {
  const split = (cmd) => tokenizeShellLike(cmd, { splitOperators: true });

  test('the default call never splits operators (git-cmd parity)', () => {
    assert.deepStrictEqual(tokenizeShellLike('echo hi; git add -f x'), ['echo', 'hi;', 'git', 'add', '-f', 'x']);
    assert.deepStrictEqual(tokenizeShellLike('a&&b'), ['a&&b']);
  });

  test('glued ; && || | & each become their own separator token', () => {
    assert.deepStrictEqual(split('echo hi;git add -f x'), ['echo', 'hi', ';', 'git', 'add', '-f', 'x']);
    assert.deepStrictEqual(split('true&&git add'), ['true', '&&', 'git', 'add']);
    assert.deepStrictEqual(split('a||b'), ['a', '||', 'b']);
    assert.deepStrictEqual(split('a|b'), ['a', '|', 'b']);
    assert.deepStrictEqual(split('a &b'), ['a', '&', 'b']);
  });

  test('a newline is a statement separator', () => {
    assert.deepStrictEqual(split('echo hi\ngit add -f x'), ['echo', 'hi', ';', 'git', 'add', '-f', 'x']);
  });

  test('spaced operators still yield one separator token', () => {
    assert.deepStrictEqual(split('a && b ; c | d'), ['a', '&&', 'b', ';', 'c', '|', 'd']);
  });

  test('operators inside single or double quotes stay part of the word', () => {
    assert.deepStrictEqual(split('echo "a;b" \'c&&d\' e|f'), ['echo', 'a;b', 'c&&d', 'e', '|', 'f']);
    assert.deepStrictEqual(split('git commit -m "x; git add -f y"'), ['git', 'commit', '-m', 'x; git add -f y']);
  });

  test('a backslash-newline continuation is whitespace, not a statement break', () => {
    assert.deepStrictEqual(split('git add \\\n  -f x'), ['git', 'add', '-f', 'x']);
    assert.deepStrictEqual(split('git add \\\r\n -f x'), ['git', 'add', '-f', 'x']);
  });

  test('an escaped operator stays part of its word', () => {
    assert.deepStrictEqual(split('echo a\\;b'), ['echo', 'a\\;b']);
  });

  test('redirections split into harmless fragments and a null option is the default', () => {
    assert.deepStrictEqual(split('git add -f x 2>&1'), ['git', 'add', '-f', 'x', '2>', '&', '1']);
    assert.deepStrictEqual(tokenizeShellLike('a;b', null), ['a;b']);
  });

  test('operators at the string edges produce no empty tokens', () => {
    assert.deepStrictEqual(split(';a;'), [';', 'a', ';']);
    assert.deepStrictEqual(split(''), []);
  });

  test('property: on operator-free input split mode equals the default mode', () => {
    const wordArb = fc
      .string({ minLength: 1, maxLength: 12 })
      .filter((s) => s.length > 0 && !/[\s'";&|]/.test(s));
    fc.assert(
      fc.property(fc.array(wordArb, { minLength: 0, maxLength: 10 }), (words) => {
        const cmd = words.join(' ');
        assert.deepStrictEqual(split(cmd), tokenizeShellLike(cmd));
      }),
    );
  });

  test('property: joining words with a glued operator yields word, operator, word', () => {
    const wordArb = fc
      .string({ minLength: 1, maxLength: 8 })
      .filter((s) => s.length > 0 && !/[\s'";&|\\]/.test(s));
    fc.assert(
      fc.property(wordArb, fc.constantFrom(';', '&&', '||', '|', '&'), wordArb, (a, op, b) => {
        assert.deepStrictEqual(split(`${a}${op}${b}`), [a, op, b]);
      }),
    );
  });
});

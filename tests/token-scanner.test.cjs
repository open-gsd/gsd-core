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

const { tokenizeShellLike, indentWidth, firstUnprovenMarker } = require('../gsd-core/bin/lib/token-scanner.cjs');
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

// ─── firstUnprovenMarker — conservative double-quote check ─────────────────

describe('firstUnprovenMarker', () => {
  const MARKER = /\$\{?(GSD_MARK)\b/;
  const first = (template) => firstUnprovenMarker(template.replaceAll('@', '${GSD_MARK}'), MARKER);

  test('a marker in plain double quotes is proven, with any other quote or word around it', () => {
    for (const ok of ['echo "@"', 'echo "a@b" "@"', 'echo "it\'s" "@"', 'echo "a # b" "@"', 'echo \\" "@"', 'echo "${x:-@}"', 'echo "@" \'q\' "r"', 'echo "$GSD_MARK"', 'echo "@${x}"']) {
      assert.equal(first(ok), undefined, ok);
    }
  });
  test('a command without a marker is never refused, whatever it holds', () => {
    for (const none of ["echo '${GSD_MARKX}' '$GSD_MARK_X'", 'echo $(date) `date` <<EOF', "# it's\necho $'x' ${y:-'z'}", 'echo ${GSD_MARKX}', 'echo "a" \'b']) {
      assert.equal(first(none), undefined, none);
    }
  });
  test('a marker outside double quotes is refused: unquoted, single-quoted, bare', () => {
    for (const bad of ['echo @', "echo '@'", "echo 'a' @", 'echo "a"@', "echo '$GSD_MARK'", 'echo $GSD_MARK', "echo '\\' @", 'echo "a" \'@\'']) {
      assert.equal(first(bad), 'GSD_MARK', bad);
    }
  });
  test('a backslash before a marker makes it literal, and `$$` makes it the pid plus text', () => {
    for (const bad of ['echo \\@', 'echo "\\@"', 'echo "$$GSD_MARK"', 'echo "$${GSD_MARK}"']) {
      assert.equal(first(bad), 'GSD_MARK', bad);
    }
    assert.equal(first('echo \\\\ "@"'), undefined);
  });
  test('a << or $\' inside double quotes is literal text: the marker after it is proven', () => {
    assert.equal(first('echo "a<<b"; test -d "@"'), undefined);
    assert.equal(first('echo "a$\'b"; test -d "@"'), undefined);
    assert.equal(first('echo "$(echo a)"; test -d "@"'), 'GSD_MARK');
  });
  test('a marker after $(, a backtick, <<, $\' or inside a quote in ${...} is refused', () => {
    for (const bad of ['echo "$(ls "@")"', 'echo "`ls "@"`"', 'echo "`echo \'@\'`"', 'cat <<EOF\n@\nEOF', 'cat <<<"@"', "cat <<'ab\n@'", "echo $'a' \"@\"", 'echo "${x:-\'a\'}" "@"', 'echo "${x:-"a"}" "@"', "echo \"${GSD_MARK#'@'}\""]) {
      assert.equal(first(bad), 'GSD_MARK', bad);
    }
  });
  // The allow rule (#5482): a double-quoted marker is accepted only in a listed position; every other position is refused.
  test('a double-quoted marker is accepted in each allowed position', () => {
    for (const ok of [
      // An assignment value, a redirection target.
      'd="@"', 'A=1 B="@"', 'cat < "@"', 'echo x > "@"', 'echo x >"@"', 'echo x 2> "@"',
      // An argument of a data command, behind the reserved words that start a command.
      'test -d "@"', '[ "@" = x ]', '[ -n "@" ]', 'echo "@"', 'printf "%s" "@"', 'cat "@"', 'ls -A "@"', 'grep -q x "@"', 'cd "@" && ls', 'FOO=1 echo "@"',
      'if test -d "@"; then echo y; fi', '! test -d "@"', 'while test -d "@"; do :; done', 'test -d "@" -a -c "@"',
      // An argument after the script of a script runner.
      'find "@" -maxdepth 0 -type d', 'find -L "@" -maxdepth 0', 'touch "@/ok"', 'exec python3 -I check.py "@"', 'exec python3 -I -B check.py "@"',
      'node checks/pre-ship.js "@"', 'python3 check.py "@"', 'sh check.sh "@"', "sh -c 'test -d \"$1\"' sh \"@\"", 'bash -c "x" a "@"', 'sh -c "" "@"',
      // `;`, `&&`, `||`, a newline, a redirection and a `case` pattern end hand a word to no command.
      'echo "@" > out', 'echo "@" 2>&1', 'echo "@"; echo x', 'echo x && echo "@"', 'echo "@" || true', 'echo "@"\necho x >&2', 'case x in a) echo "@";; esac',
      // The marker in a copy, then single-quoted text that reads the copy.
      "d=\"@\"; eval 'echo \"$d\"'", "d=\"@\"; trap 'echo \"$d\"' EXIT",
    ]) assert.equal(first(ok), undefined, ok);
  });
  test('a double-quoted marker in any other position is refused', () => {
    for (const bad of [
      // Text a command runs as code, and the option a runner takes before its code word.
      'eval "@"', 'eval echo "@"', 'trap "rm @" EXIT', 'sh -c "echo @"', 'sh -ec "echo @"', 'bash -o pipefail -c "echo @"', 'sh -c -- "echo @"',
      'node -e "@"', 'node -r mod -e "@"', 'node --eval "@"', 'ruby -r json -e "@"', 'ruby -C dir -e "@"', "perl -e 'a' -e \"@\"", 'python3 -c "@"', 'python3 -m "@"', 'deno eval "@"',
      'su -c "@"', 'flock f -c "@"', 'sh -x "@"', 'node "@"', 'sh "@"',
      // A command with no allowed position: its words are text, a program or a subscripted name.
      'awk "@"', 'awk -v d="@" \'{print d}\'', 'ssh host "@"', 'watch -n 1 "@"', 'parallel echo "@"', 'let "x=@"', 'unset "@"', '[[ "@" == y ]]',
      'xargs ls "@"', 'find . -exec sh -c "@" \\;', 'find . -path "@"', 'python3 -I -c "@"', 'python3 -I "@"', 'sed "@" f', 'for x in "@"; do :; done',
      // The options that make a data command read its word as a name.
      'test -v "@"', '[ -v "@" ]', '[ -R "@" ]', 'printf -v "@" x',
      // A wrapper is no data command: the allow rule knows no wrapper table.
      'env A=1 echo "@"', 'timeout 5 echo "@"', 'command echo "@"', 'nice -n 5 echo "@"', 'sudo echo "@"', 'time echo "@"',
      // The command word itself, and a word of a command after a separator.
      '"@"', '"@" arg', 'echo ok; eval "@"', 'echo ok\neval "@"', 'FOO=1 eval "@"', 'echo ok && node -e "@"', '(sh -c "@")', 'echo a 2>&1; eval "@"',
      // A text that holds a marker holds no pipe, group or substitution: the reader is never judged, so no consumer list exists.
      'echo "@" | sh', 'echo "@" | cat', 'echo "@" | (sh)', 'echo "@" |& sh', 'echo "@" | xargs -0 ls', 'printf "%s\\0" "@" | xargs -0 -I{} sh -c "test -e {}"',
      'source <(echo "@")', 'diff <(echo "@") f', 'echo "@" > >(sh)', 'echo "@" <(true) | sh', 'test -d "@" && echo "@" | wc -c',
      'echo "@"; echo x | sh', 'echo x | cat; echo "@"', 'cat <(true) "@"', '{ echo "@"; }',
      // The three forms of round 15, and the groups that carried a marker across `)`, `;` and a newline.
      'echo "@" $(true) | sh', 'echo "@" \\>| sh', '(echo "@") | sh', '{ echo "@"; } | sh', 'if true; then echo "@"; fi | sh', 'for x in a; do echo "@"; done | sh', 'echo "@" `true` | sh',
      // A quoted or escaped `>` is a literal word, not a redirection that would excuse the next word.
      "eval '>' \"@\"", 'eval \\> "@"', "ssh host '>' \"@\"", 'eval ">" "@"', "xargs '<' \"@\"", 'test <(true) -v "@"',
    ]) assert.equal(first(bad), 'GSD_MARK', bad);
  });
  test('a single-quoted marker is accepted only as the one script of sh -c, eval or trap, and that text is checked on its own', () => {
    for (const ok of ["sh -c 'test -d \"@\"'", "bash -c 'test -d \"$GSD_MARK\"'", "eval 'test -d \"@\"'", "trap 'echo \"@\"' EXIT", "A=1 eval 'echo \"@\"'",
      "sh -c 'echo \"@\"; echo \"@\"'", "sh -c 'echo a' 'b'; sh -c 'echo \"@\"'"]) {
      assert.equal(first(ok), undefined, ok);
    }
    for (const bad of [
      // The inner shell reads the text, so an unquoted, nested or disallowed use in it is refused like one outside.
      "sh -c 'test -d @'", "eval 'test -d @'", "trap 'rm @' EXIT", "sh -c 'echo \"$(ls \"@\")\"'", "sh -c 'echo \"@\" | cat'", "sh -c 'echo \"@\"' | xargs ls", "xargs sh -c 'test -d \"@\"'",
      "sh -c 'eval \"@\"'", "sh -c 'node -e \"@\"'",
      // Not the script word, or not a script reader: the marker is dead text.
      "sh -c 'x' sh '@'", "sh script.sh '@'", "echo '@'", "eval true; echo '@'", "sh -c 'x'; echo '@'", "grep -q trap '@'", "sh -ec 'test -d \"@\"'", "eval 'a' 'test -d \"@\"'",
      "find . -exec sh -c 'test -d \"@\"' \\;", "printf x | xargs -0 sh -c 'test -d \"@\"'",
      // Dead text is refused even when the quoted text itself double-quotes the marker.
      "echo '\"@\"'", "sh -c 'x' sh '\"@\"'", "sh script.sh '\"@\"'", "eval true; echo '\"@\"'",
    ]) {
      assert.equal(first(bad), 'GSD_MARK', bad);
    }
  });
  test('a # that starts a word is refused; a # inside a word, in quotes or in ${...} is not', () => {
    for (const lead of ['', 'echo ok ', 'echo ok;', 'echo ok&', 'echo ok|', '(', 'echo ok)', 'echo >', 'echo <', 'echo ok\n']) {
      // The comment holds a lone `"`: read as code it would open a span that proves the later single-quoted marker.
      assert.equal(first(`${lead}# "\necho '@'`), 'GSD_MARK', JSON.stringify(lead));
    }
    assert.equal(first('echo a#b "@"'), undefined);
    assert.equal(first('echo $# "@"'), undefined);
    assert.equal(first('echo "a # b" "@"'), undefined);
    assert.equal(first('echo "${#x}" "@"'), undefined);
    // `sh` deletes the backslash-newline pair first, so this `#` sits inside the word `a#b`.
    assert.equal(first('echo a\\\n#b "@"'), undefined);
    assert.equal(first('echo a \\\n#b "@"'), 'GSD_MARK');
  });
  test('the refusal names the first marker after the construct, not an earlier proven one', () => {
    const marker = /\$\{?(A|B)\b/;
    assert.equal(firstUnprovenMarker('echo "${A}" $(echo "${B}")', marker), 'A');
    assert.equal(firstUnprovenMarker('echo "${A}" "${B}" \'${A}\'', marker), 'A');
    assert.equal(firstUnprovenMarker('echo "${A}" $(true)', marker), 'A');
    // Two markers after one unread construct: the first one is named.
    assert.equal(firstUnprovenMarker('echo $(echo "${A}" "${B}")', marker), 'A');
    assert.equal(firstUnprovenMarker('# ${A} ${B}', marker), 'A');
    assert.equal(firstUnprovenMarker("cat <<'EOF'\n${A} ${B}\nEOF", marker), 'A');
  });
  // The refusal keeps no state: a form that hands a word on refuses the text wherever it stands, joined to the marker by any separator.
  describe('property: a text with a marker and a refused form is refused, whatever the operator, the joint and the position', () => {
    const OPS = ['|', '|&', '(', ')(', '$(', '`', '{', '}', '<<', "$'", '<(', '>(', '((', '$((', '\\>|', '2>|'];
    const JOINTS = [';', ' && ', ' || ', '\n', ' & ', ' ; '];
    const ORDERS = [(m, o, j) => [m, o].join(j), (m, o, j) => [o, m].join(j), (m, o, j) => [o, m, o].join(j), (m, o, j) => [m, 'echo x', o, 'echo y'].join(j)];
    const holder = 'echo "@"';
    const combos = fc.tuple(fc.constantFrom(...OPS), fc.constantFrom(...JOINTS), fc.constantFrom(...ORDERS));
    test('refused with the operator, accepted with the operator replaced by a plain word', () => {
      fc.assert(fc.property(combos, ([op, joint, order]) => {
        const refused = order(holder, `echo a ${op} b`, joint);
        assert.equal(first(refused), 'GSD_MARK', refused);
        const accepted = order(holder, 'echo a b', joint);
        assert.equal(first(accepted), undefined, accepted);
      }), { numRuns: 300 });
    });
    test('the same text without a marker is never refused', () => {
      fc.assert(fc.property(combos, ([op, joint, order]) => {
        const text = order('echo x', `echo a ${op} b`, joint);
        assert.equal(first(text), undefined, text);
      }), { numRuns: 100 });
    });
  });
  test('a ${...} closes at its brace: a quote after it opens a normal span', () => {
    assert.equal(first('echo "${x}" \'a\' "@"'), undefined);
    assert.equal(first('echo } ${x:-\'a\'} "@"'), 'GSD_MARK');
    assert.equal(first('echo ${x} \'@\''), 'GSD_MARK');
    assert.equal(first('echo "${x:-${y}}" "@" \'@\''), 'GSD_MARK');
  });
  test('a marker inside ${...} is accepted only as the word after :- := :? or :+; elsewhere it is an offset or subscript the shell evaluates', () => {
    for (const ok of ['echo "${y:-@}"', 'echo "${y:=@}"', 'echo "${y:?@}"', 'echo "${y:+@}"']) assert.equal(first(ok), undefined, ok);
    for (const bad of ['echo "${y:@}"', 'echo "${arr[@]}"', 'test "${a[$GSD_MARK]}"', 'echo "${y#@}"', 'echo "${y:0:@}"', 'echo "${y/@/x}"']) assert.equal(first(bad), 'GSD_MARK', bad);
  });
});

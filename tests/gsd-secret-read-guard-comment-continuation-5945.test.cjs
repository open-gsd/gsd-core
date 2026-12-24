'use strict';

/** gsd-secret-read-guard.js — #5945: a `#` comment and a `$\<newline>(` inside substitutions. */

const { describe, test } = require('node:test');
const fc = require('fast-check');
const {
  runHook,
  bash,
  assertAllowed,
  assertBlocked,
} = require('./helpers/secret-read-guard-harness.cjs');

describe('gsd-secret-read-guard: comments and continuations inside substitutions (#5945)', () => {
  // Oracle (the issue's shell observations, rechecked on macOS with bash, dash and zsh against a
  // `.env` holding a marker):
  //  - `#` at a word start inside `$( )` is a comment to the newline, so a `)` in it closes nothing
  //    and the `'` after it is not a string opener: all three run the read after it.
  //  - `"$\<newline>(cat .env)"` runs the `cat` in bash and dash (zsh keeps it as text); the same
  //    text in an unquoted heredoc body runs it in all three. Single quotes and a quoted-tag
  //    heredoc keep it as data; `$#`, `${#x}` and a mid-word `#` are no comment.
  //  - `"$((echo a) # )<newline>cat .env)"` is a `$( (` subshell to bash 3.2 and zsh, so the `)`
  //    in the comment closes nothing and the read runs; with a continuation after `$` bash only.
  //  - `"$$\<newline>$\<newline>(cat .env)"` is the PID and a `$(`: bash and dash run it.

  // Heredoc tags and the `case` row (same shells, bash 3.2.57):
  //  - `<<E$\<newline>(x)F` is the tag `E$(x)F` in bash, zsh and dash at the top level (rechecked:
  //    the double-quoted `<<"E$\<newline>(x)F"` also ends at `E$(x)F` in all three, exit 0, and the
  //    hook blocks the form), unquoted or in "…"; inside `$( )` bash reads it and zsh and dash reject it (zsh exits 1 with
  //    no read); in '…' the continuation stays text and no line ends it. `<<$'E'$(x)F` and
  //    `<<$'E'$\<newline>(x)F` are the tag `E$(x)F` in bash and zsh (dash rejects them).
  //  - `<<\<newline>EOF` inside `$( )`: zsh and dash read the `\<newline>` as a continuation (the
  //    read runs); bash 3.2 takes an empty tag and runs no read.
  //  - `"$((case x in x) :;; esac); cat .env)"` is a `$( (` subshell to zsh: the case pattern's `)`
  //    closes nothing and the read runs, quoted or not. Unquoted, bash 3.2 and dash reject it
  //    (exit 2); quoted, bash 3.2 prints a syntax error and runs no read (exit 0), dash rejects it.
  const blocked = [
    ["a `)` in a comment does not close the span: the read after it runs", "echo $(#)'\n); cat .env #'"],
    ['the same with a `$\'…\'` word naming the file', "echo $(#)'\n); cat $'.env' #'"],
    ['a continuation between `$` and `(` in "…"', 'echo "$\\\n(cat .env)"'],
    ['a continuation between `$` and `(` in an unquoted heredoc body', 'cat <<E\n$\\\n(cat .env)\nE'],
    ['a `)` in a `#` comment of a `$((` span: bash 3.2 and zsh read it as a `$( (` subshell', 'echo "$((echo a) # )\ncat .env)"'],
    ['the same with a continuation between `$` and `((`', 'echo "$\\\n((echo a) # )\ncat .env)"'],
    ['a continuation-split `$(` in "…" in a `$( )` span whose `#` comment hides a quote (dash reads it)', 'echo $(echo "$\\\n(#)")\'\ncat .env #\'\n)") #"'],
    ['an odd run of `$` with continuations, in "…": the PID, then a `$(`', 'echo "$$\\\n$\\\n(cat .env)"'],
    ['an odd run of `$` with continuations, in an unquoted heredoc body', 'cat <<E\n$$\\\n$\\\n(cat .env)\nE'],
    ['a continuation between `$` and `(` in an unquoted heredoc tag: the tag is `E$(x)F`', 'cat <<E$\\\n(x)F\nhi\nE$(x)F\ncat .env'],
    ['a continuation between `$` and `((` in an unquoted heredoc tag', 'cat <<E$\\\n((1))F\nhi\nE$((1))F\ncat .env'],
    ['a continuation in a double-quoted heredoc tag', 'cat <<"E$\\\n(x)F"\nhi\nE$(x)F\ncat .env'],
    ['the continuation-split tag inside `$( )`', 'echo $(cat <<E$\\\n(x)F\nhi\nE$(x)F\ncat .env\n)'],
    ['the continuation-split `$((` tag inside `$( )`', 'echo $(cat <<E$\\\n((1))F\nhi\nE$((1))F\ncat .env\n)'],
    ['a continuation in a double-quoted tag inside `$( )`', 'echo $(cat <<"E$\\\n(x)F"\nhi\nE$(x)F\ncat .env\n)'],
    ['a `\\<newline>` after `<<` inside `$( )`: zsh and dash join it into the tag `EOF`', 'echo $(cat <<\\\nEOF\n\n) \'\nEOF\n); cat .env #\'\n'],
    ["an ANSI-C tag followed by a continuation-split `$(`: the tag is `E$(x)F`", "cat <<$'E'$\\\n(x)F\nE$(x)F\ncat .env\nE$\n"],
    ["an ANSI-C tag followed by `$(`: the tag is `E$(x)F`", "cat <<$'E'$(x)F\nE$(x)F\ncat .env\nE$\n"],
    ['a `)` in a `case` pattern of a `$((` span in "…": zsh reads it as a `$( (` subshell', 'echo "$((case x in x) :;; esac); cat .env)"'],
    ['control: the same `$((` span unquoted', 'echo $((case x in x) :;; esac); cat .env)'],
    ['control: a plain read', 'cat .env'],
    ['control: a read in "$( )"', 'echo "$(cat .env)"'],
    ['`$#` is no comment', 'echo $(echo $#); cat .env'],
    ['`${#x}` is no comment', 'echo $(echo ${#x}); cat .env'],
    ['a mid-word `#` is no comment', 'echo $(echo a#b); cat .env'],
  ];
  for (const [label, cmd] of blocked) {
    test(`blocks ${label}: ${JSON.stringify(cmd)}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', tool: 'Bash', path: '.env' });
    });
  }

  const allowed = [
    ['text in a comment inside `$( )` is data', 'echo $(: # cat .env\n); ls'],
    ['single quotes keep `$\\<newline>(` as data', "echo '$\\\n(cat .env)'"],
    ['a quoted-tag heredoc body is data', "cat <<'E'\n$\\\n(cat .env)\nE"],
    ['a single-quoted tag keeps its continuation as text: no line ends the body', "cat <<'E$\\\n(x)F'\nhi\nE$(x)F\ncat .env"],
    ['a hex base in `$(( ))` is no comment', 'echo "$((16#ff))"'],
    ['a base in an assignment `$(( ))`', 'x=$(( 2#101 ))'],
    ['`$#` in `$(( ))`', 'echo "$(( $# + 1 ))"'],
    ['a `#` between operands in `$(( ))` hides only arithmetic', 'echo "$((1 # 2))"'],
    ['a continuation-split `$(` running `echo` in "…"', 'echo "$\\\n(echo ok)"'],
    ['a continuation after a `$` that opens nothing in "…"', 'echo "cost: $\\\n5"'],
    ['plain arithmetic in "…"', 'echo "$((1+2))"'],
    ['nested parens in unquoted arithmetic', 'echo $(( (1+2)*3 ))'],
  ];
  for (const [label, cmd] of allowed) {
    test(`allows ${label}: ${JSON.stringify(cmd)}`, () => {
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

  describe('property: continuations between `$` and `(`', () => {
    const forms = [
      (k, inner, pre, post) => `echo "${pre}$${'\\\n'.repeat(k)}(${inner})${post}"`,
      (k, inner, pre, post) => `cat <<E\n${pre}$${'\\\n'.repeat(k)}(${inner})${post}\nE`,
    ];
    const text = fc.constantFrom('', 'a ', ' b', 'x=');
    const args = [fc.integer({ min: 1, max: 5 }), fc.constantFrom(...forms), text, text];

    test('a read behind k continuations is denied', () => {
      fc.assert(fc.property(...args, (k, form, pre, post) => {
        const cmd = form(k, 'cat .env', pre, post);
        assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', tool: 'Bash', path: '.env' });
      }), { seed: 5945, numRuns: 100 });
    });

    test('a command that reads nothing stays allowed', () => {
      fc.assert(fc.property(...args, (k, form, pre, post) => {
        const cmd = form(k, 'echo ok', pre, post);
        assertAllowed(runHook(bash(cmd)), cmd);
      }), { seed: 5945, numRuns: 100 });
    });
  });
});

'use strict';

/** gsd-secret-read-guard.js: `<<` inside `((…))` or `$[…]` is a shift, not a heredoc opener (#6116). */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { runHook, bash, assertAllowed, assertBlocked, bashVerdict } = require('./helpers/secret-read-guard-harness.cjs');

describe('gsd-secret-read-guard: a shift in arithmetic opens no heredoc (#6116)', () => {
  // The guard read the shift as a heredoc opener, so the lines after it were heredoc data. bash and zsh run each
  // denied form's last line.
  const blocks = [
    '((x=1<<2))\ncat .env',
    '(( x = 1 << 2 ))\ncat .env',
    '((x<<=2))\ncat .env',
    'true && ((x=1<<2))\ncat .env',
    'if ((x<<2)); then :; fi\ncat .env',
    'for ((i=0;i<1<<2;i++)); do :; done\ncat .env',
    'echo $[1<<2]\ncat .env',
    '(( 1 << ${ <<F ; } ))\nF\ncat .env',
    // bash joins a line continuation inside the opener.
    '$\\\n[1<<2]\ncat .env',
    '(\\\n(x=1<<2))\ncat .env',
    // A comment has no line continuation, so the `((` on the next line opens arithmetic.
    '# cost $\\\n((x=1<<2))\ncat .env',
    // `$[` is matched by the reading as it was before #5255 too.
    "echo $[1<<2]\necho ${x:-$((echo a) # (\n)}\ncase a in a) : ;; esac; cat $'.env' #}",
    // The four controls, denied before and after.
    '((x=1<<2)); cat .env',
    'echo $((1<<2))\ncat .env',
    'let "x=1<<2"\ncat .env',
    'cat .env',
  ];
  for (const cmd of blocks) {
    test(`blocks ${JSON.stringify(cmd)}`, () => assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', path: '.env' }));
  }

  const allows = [
    'cat <<EOF\ncat .env\nEOF',
    '((x=1<<2))\ncat <<EOF\ncat .env\nEOF',
    // No `))` closes the `((`, so it is two subshells and `<<` is a real heredoc.
    '((cat <<EOF\ncat .env\nEOF\n)\n)',
  ];
  for (const cmd of allows) {
    test(`allows ${JSON.stringify(cmd)}`, () => assertAllowed(runHook(bash(cmd)), cmd));
  }

  // The second reading applies to the debugger-spawn check too.
  const spawn = 'claude --agent gsd-debugger -p x';
  for (const cmd of [`((x=1<<2))\n${spawn}`, `echo $[1<<2]\n${spawn}`, `$\\\n[1<<2]\n${spawn}`, `# cost $\\\n((x=1<<2))\n${spawn}`]) {
    test(`blocks ${JSON.stringify(cmd)}`, () => assertBlocked(runHook(bash(cmd)), cmd, { code: 'debugger-cli-spawn' }));
  }

  test('allows a debugger launch named in a heredoc body after arithmetic', () => {
    const cmd = `((x=1<<2))\ncat <<EOF\n${spawn}\nEOF`;
    assertAllowed(runHook(bash(cmd)), cmd);
  });

  // Arithmetic after the last `<<` cannot hold it, so the message is scanned once and keeps the whole budget.
  test('allows a 38 KB heredoc commit message whose body holds one `((x))`', () => {
    const body = 'plain words of prose here\n'.repeat(1500);
    const cmd = `git commit -m "$(cat <<'EOF'\nuse ((x))\n${body}EOF\n)"`;
    assertAllowed(runHook(bash(cmd)), 'commit message');
  });

  // The second reading of 100 KB of unclosed openers runs out of budget, which denies.
  for (const opener of ['((', '$[']) {
    test(`denies 100 KB of unclosed \`${opener}\` before a shift as too complex`, () => {
      assert.equal(bashVerdict(`${opener.repeat(50 * 1024)} 1<<2`)?.code, 'command-too-complex');
    });
  }
});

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
    '((cat <<EOF\ncat .env\nEOF\n) )',
  ];
  for (const cmd of allows) {
    test(`allows ${JSON.stringify(cmd)}`, () => assertAllowed(runHook(bash(cmd)), cmd));
  }

  test('returns a verdict on 100 KB of unclosed `((` before a shift', () => {
    const verdict = bashVerdict(`${'(('.repeat(50 * 1024)} 1<<2`);
    assert.ok(verdict === null || verdict.code === 'command-too-complex', JSON.stringify(verdict));
  });
});

'use strict';

/** gsd-secret-read-guard.js: a $( ) substitution ends where bash ends it (#5512). */

const { describe, test } = require('node:test');
const fc = require('fast-check');
const { runHook, bash, assertAllowed, assertBlocked } = require('./helpers/secret-read-guard-harness.cjs');

describe('gsd-secret-read-guard: a substitution ends where bash ends it (#5512)', () => {
  // #5512: a here-string, an escaped backtick in a backtick span, a heredoc tag with a quoted part followed by more
  // characters, and a backslash-newline in an unquoted heredoc terminator each ended the `$( )` early, so the read
  // after it went unscanned. The four constructs each ended the `$( )` early on the pre-#5714/#6412 scanner (issue
  // #5512 reproduced the read running under bash 5.2 and 3.2); the deny tests pin that the read after the span is
  // seen; each allow twin runs no read.
  const BT = '`';
  const BS = '\\';
  const FORMS = [
    ['here-string', ['echo "$(grep x <<< "$t"', ')"; cat .env'].join('\n')],
    ['escaped backtick', `echo "$(echo ${BT}echo ${BS}${BT} ")" ${BT})"; cat .env`],
    ['quoted heredoc tag', ["echo \"$(cat <<'E'OF", 'x)', 'EOF', ')"; cat .env'].join('\n')],
    ['line continuation', ['echo "$(cat <<EOF', `EO${BS}`, 'F', ')"; cat .env'].join('\n')],
  ];

  for (const [name, cmd] of FORMS) {
    test(`${name}: the read after the substitution is denied`, () =>
      assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', path: '.env' }));

    test(`${name}: the allow twin runs no read and is allowed`, () => {
      const twin = cmd.replace('cat .env', 'echo ok');
      assertAllowed(runHook(bash(twin)), twin);
    });
  }

  test('property: a generated leading word keeps each read denied and each twin allowed', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), (w) => {
        for (const [name, form] of FORMS) {
          const cmd = `echo ${w}; ${form}`;
          assertBlocked(runHook(bash(cmd)), `${name}: ${cmd}`, { code: 'secret-read', path: '.env' });
          const twin = cmd.replace('cat .env', 'echo ok');
          assertAllowed(runHook(bash(twin)), `${name}: ${twin}`);
        }
      }),
      { seed: 5512, numRuns: 50 },
    );
  });

  test('a commit message heredoc stays allowed', () => {
    const cmd = ["git commit -m \"$(cat <<'EOF'", 'msg', 'EOF', ')"'].join('\n');
    assertAllowed(runHook(bash(cmd)), cmd);
  });

  test('a read written as heredoc data stays allowed', () => {
    const cmd = ['cat <<EOF', 'cat .env', 'EOF'].join('\n');
    assertAllowed(runHook(bash(cmd)), cmd);
  });
});

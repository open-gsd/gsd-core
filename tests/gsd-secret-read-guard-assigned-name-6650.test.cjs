'use strict';

/** gsd-secret-read-guard.js: a variable is judged by the literal the same command assigns it (#6650). */

const { describe, test } = require('node:test');
const fc = require('fast-check');
const { runHook, bash, assertAllowed, assertBlocked } = require('./helpers/secret-read-guard-harness.cjs');

const DENIED = [
  'x=.env; cat $x',
  'x=.env; cat "${x}"',
  'x=.env && cat "$x"',
  'export x=.env; cat $x',
  'declare x=.env; cat "$x"',
  'x=.env; ls; pwd; cat $x',
  'x=.env; x=README.md; cat $x',
  'f() { local x=.env; cat $x; }; f',
  'readonly x=.env; cat $x',
  'x=.env; echo "$(cat "$x")"',
];

const ALLOWED = [
  'cat README.md',
  'x=README.md; cat $x',
  'x=.env cat $x',
  'cat "$F"',
  'x=$(cat name.txt); cat $x',
  'x=$(printf a).env; cat $x',
  'x=`printf a`.env; cat $x',
  'x="$OTHER"; cat "$x"',
  'read -r x < name.txt; cat "$x"',
  'x=.env; cat $xy',
  'x=.env; echo $x',
];

// One name assigned `count` distinct values: with the word as written that is `count + 1` candidates.
const assigns = (count, first) => Array.from({ length: count }, (_, i) => `x=${i === 0 && first ? first : `f${i}`}`).join('; ');
const CAP = 4096; // MAX_PARAM_VARIANTS

describe('gsd-secret-read-guard: a literal the same command assigns (#6650)', () => {
  for (const cmd of DENIED) {
    test(`denied: ${cmd}`, () => assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', path: '.env' }));
  }

  for (const cmd of ALLOWED) {
    test(`allowed: ${cmd}`, () => assertAllowed(runHook(bash(cmd)), cmd));
  }

  for (const [count, over] of [[CAP - 2, false], [CAP - 1, false], [CAP, true]]) {
    test(`${count + 1} candidates: a secret among them is denied, benign ones ${over ? 'fail closed' : 'are allowed'}`, () => {
      const secret = `${assigns(count, '.env')}; cat $x`;
      assertBlocked(runHook(bash(secret)), `secret, ${count} values`, { code: 'secret-read' });
      const benign = runHook(bash(`${assigns(count)}; cat $x`));
      if (over) assertBlocked(benign, `benign, ${count} values`, { code: 'secret-read' });
      else assertAllowed(benign, `benign, ${count} values`);
    });
  }

  test('property: any variable name carries its literal to the read', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^v_[A-Za-z0-9_]{0,8}$/), (name) => {
        const cmd = `${name}=.env; cat "\${${name}}"`;
        assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', path: '.env' });
        const twin = cmd.replace('.env', 'notes.txt');
        assertAllowed(runHook(bash(twin)), twin);
      }),
      { seed: 6650, numRuns: 25 },
    );
  });
});

'use strict';

/** gsd-secret-read-guard.js — #7249: a quote nested in a `${…}` inside "…". */

const { describe, test } = require('node:test');
const fc = require('fast-check');
const {
  runHook,
  bash,
  assertAllowed,
  assertBlocked,
} = require('./helpers/secret-read-guard-harness.cjs');

describe('gsd-secret-read-guard: a quote nested in a ${…} inside double quotes (#7249)', () => {
  // Oracle (bash 5.2 and dash, with a non-secret file in place of `.env`): in `echo "${x#"'"}"; cat F; : '"'`
  // the nested `"'"` is a quoted `'`, the `"` after `}` ends the outer string, and `cat F` runs as its own
  // command. The same holds for `%`, `:-` and `/`, and for a `'…'` nested pattern holding a `"`. The plain
  // reading ended the outer string at the nested `"` and took the `'` for an opening quote that hid `cat`.
  const blocked = [
    ['the issue\'s command: a "\'" nested in a `#` pattern', `echo "\${x#"'"}"; cat .env; : '"'`],
    ['a "\'" nested in a `%` pattern', `echo "\${x%"'"}"; cat .env; : '"'`],
    ['a "\'" nested in a `:-` default', `echo "\${x:-"'"}"; cat .env; : '"'`],
    ['a "\'" nested in a `/` replacement pattern', `echo "\${x/"'"/y}"; cat .env; : '"'`],
    ['a \'"\' nested in a `#` pattern', `echo "\${x#'"'}"; cat .env; : "'"`],
    ['the read behind `&&`', `echo "\${x##"'"}" && cat .env; : '"'`],
  ];
  for (const [label, cmd] of blocked) {
    test(`blocks ${label}: ${JSON.stringify(cmd)}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', tool: 'Bash', path: '.env' });
    });
  }

  const allowed = [
    ['the same shape running a harmless command', `echo "\${x#"'"}"; echo hi; : '"'`],
    ['the same shape reading a file that is not a secret', `echo "\${x#"'"}"; cat README.md; : '"'`],
    ['a nested quoted default with no quote inside it', `echo "\${x:-"a b"}" && ls`],
    ['a plain ${…} inside double quotes', `echo "\${HOME}/x"; echo ok`],
  ];
  for (const [label, cmd] of allowed) {
    test(`allows ${label}: ${JSON.stringify(cmd)}`, () => {
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

  describe('property: every pattern operator and nested quote', () => {
    const ops = fc.constantFrom('#', '##', '%', '%%', ':-', '-', ':+', '+', ':=', '/');
    const nests = fc.constantFrom(`"'"`, `'"'`);
    const sep = fc.constantFrom('; ', ' && ', ' || ', '\n');
    const tail = (nest) => (nest === `"'"` ? `: '"'` : `: "'"`);

    test('the read after the expansion is denied', () => {
      fc.assert(fc.property(ops, nests, sep, (op, nest, s) => {
        const cmd = `echo "\${x${op}${nest}}"${s}cat .env${s}${tail(nest)}`;
        assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', tool: 'Bash', path: '.env' });
      }), { numRuns: 20 });
    });

    test('a command that reads nothing stays allowed', () => {
      fc.assert(fc.property(ops, nests, sep, (op, nest, s) => {
        const cmd = `echo "\${x${op}${nest}}"${s}echo hi${s}${tail(nest)}`;
        assertAllowed(runHook(bash(cmd)), cmd);
      }), { numRuns: 20 });
    });
  });
});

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
  // command. The same holds for `%`, `:-` and `/` (dash has no `/`), and for a `'…'` nested pattern holding a `"`. The plain
  // reading ended the outer string at the nested `"` and took the `'` for an opening quote that hid `cat`.
  const blocked = [
    ['the issue\'s command: a "\'" nested in a `#` pattern', `echo "\${x#"'"}"; cat .env; : '"'`],
    ['a "\'" nested in a `%` pattern', `echo "\${x%"'"}"; cat .env; : '"'`],
    ['a "\'" nested in a `:-` default', `echo "\${x:-"'"}"; cat .env; : '"'`],
    ['a "\'" nested in a `/` replacement pattern', `echo "\${x/"'"/y}"; cat .env; : '"'`],
    ['a \'"\' nested in a `#` pattern', `echo "\${x#'"'}"; cat .env; : "'"`],
    ['the read behind `&&`', `echo "\${x##"'"}" && cat .env; : '"'`],
    // A `}` before the nested quote that is not the outer `${`'s own. Oracle: bash 3.2, 5.2 and 5.3, zsh, dash and ksh with
    // a non-secret file. At least one of them runs each read; the `<( )` row runs in bash 5.2 and 5.3 alone,
    // the `${ cmd; }` and `${| cmd; }` rows in bash 5.3 alone.
    ['an inner `${y}` before the nested quote', `echo "\${x#\${y}"'"}"; cat .env; : '"'`],
    ['two inner expansions before it', `echo "\${x#\${y}\${z}"'"}"; cat .env; : '"'`],
    ['an inner `${y}` in a `:-` default', `echo "\${x:-\${y}"'"}"; cat .env; : '"'`],
    ['an inner `${y}` before a \'"\'', `echo "\${x#\${y}'"'}"; cat .env; : "'"`],
    ['an expansion nested in the inner one', `echo "\${x#\${y:-\${z}}"'"}"; cat .env; : '"'`],
    ['an escaped `}` before it', `echo "\${x#\\}"'"}"; cat .env; : '"'`],
    ['a `}` inside a `$( )` before it', `echo "\${x:-$(echo })"'"}"; cat .env; : '"'`],
    ['a `}` inside backticks before it', `echo "\${x:-\`echo }\`"'"}"; cat .env; : '"'`],
    ['a `}` inside a `<( )` before it, which bash skips', `echo "\${x:-<(echo })"'"}"; cat .env; : '"'`],
    ['a `}` inside a bash 5.3 `${ cmd; }` before it', `echo "\${x#\${ echo }; }"'"}"; cat .env; : '"'`],
    ['a `}` inside a bash 5.3 `${| cmd; }` before it', `echo "\${x#\${| echo }; }"'"}"; cat .env; : '"'`],
    ['a `${ cmd; }` split by a line continuation', `echo "\${x#\${\\\n echo }; }"'"}"; cat .env; : '"'`],
    ['an inner `${y}` split by a line continuation', `echo "\${x#$\\\n{y}"'"}"; cat .env; : '"'`],
    ['an escaped backslash and a newline before an inner `${y}`', `echo "\${x#\\\\\n\${y}"'"}"; cat .env; : '"'`],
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
    ['an inner `${y}` with a harmless command after it', `echo "\${x#\${y}"'"}"; echo hi; : '"'`],
    ['an escaped `}` with a harmless command after it', `echo "\${x#\\}"'"}"; cat README.md; : '"'`],
    ['a `$( )` in a default with a harmless command after it', `echo "\${x:-$(echo })"'"}"; echo hi; : '"'`],
    ['a `${ cmd; }` in a pattern with a harmless command after it', `echo "\${x#\${ echo }; }"'"}"; echo hi; : '"'`],
    ['a secret named only in a quoted argument', `echo "\${x#\${y}"a"}"; echo 'cat .env'`],
  ];
  for (const [label, cmd] of allowed) {
    test(`allows ${label}: ${JSON.stringify(cmd)}`, () => {
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

  // The debugger-launch check picks its readings by the same trigger (findDebuggerCliSpawn).
  for (const [label, prefix] of [['straight after the operator', ''], ['after an inner `${y}`', '${y}']]) {
    test(`blocks a debugger launch hidden behind the nested quote, ${label}`, () => {
      const launch = (agent) => `echo "\${x#${prefix}"'"}"; claude --agent ${agent} -p hi; : '"'`;
      assertBlocked(runHook(bash(launch('gsd-debugger'))), label, { code: 'debugger-cli-spawn', tool: 'Bash' });
      assertAllowed(runHook(bash(launch('reviewer'))), label);
    });
  }

  describe('property: every pattern operator, text before the nested quote, and nested quote', () => {
    const ops = fc.constantFrom('#', '##', '%', '%%', ':-', '-', ':+', '+', ':=', '/');
    // All but the first two hold a `}` that does not end the outer `${`.
    const prefixes = fc.constantFrom('', 'a', '${y}', '${y}${z}', '${y:-${z}}', '\\}', '$(echo })', '`echo }`');
    const nests = fc.constantFrom(`"'"`, `'"'`);
    const sep = fc.constantFrom('; ', ' && ', ' || ', '\n');
    const tail = (nest) => (nest === `"'"` ? `: '"'` : `: "'"`);

    test('the read after the expansion is denied', () => {
      fc.assert(fc.property(ops, prefixes, nests, sep, (op, prefix, nest, s) => {
        const cmd = `echo "\${x${op}${prefix}${nest}}"${s}cat .env${s}${tail(nest)}`;
        assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', tool: 'Bash', path: '.env' });
      }), { numRuns: 60 });
    });

    test('a command that reads nothing stays allowed', () => {
      fc.assert(fc.property(ops, prefixes, nests, sep, (op, prefix, nest, s) => {
        const cmd = `echo "\${x${op}${prefix}${nest}}"${s}echo hi${s}${tail(nest)}`;
        assertAllowed(runHook(bash(cmd)), cmd);
      }), { numRuns: 60 });
    });
  });
});

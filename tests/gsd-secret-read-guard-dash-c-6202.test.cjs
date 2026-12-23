'use strict';

/**
 * gsd-secret-read-guard.js — the script a shell runs after a `-c` option
 * terminator or further options (#6202): both Bash scans, the secret read and
 * the debugger spawn, must reach it. Rows and property only; the hook seam and
 * acceptance criteria are in tests/gsd-secret-read-guard.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const {
  PROPERTY_RUNS,
  checkedBashVerdict,
  assertBashAllowed,
  assertBashBlocked,
} = require('./helpers/secret-read-guard-harness.cjs');

// Each script with the verdict a deny of it must carry.
const SCRIPTS = [
  ['cat .env', '.env'],
  ['claude --agent gsd-debugger -p x', { code: 'debugger-cli-spawn' }],
];

const SHELLS = ['bash', 'sh', 'dash', 'zsh', 'ksh'];

// The words in front of the quoted script.
const PREFIXES = [
  ...SHELLS.map((shell) => `${shell} -c --`),
  'bash -c -e',
  'bash -c -o pipefail',
  'bash -ec --',
  'bash -c -e --',
  'bash -e -c --',
  'env A=1 bash -c --',
  'busybox sh -c --',
];

describe('gsd-secret-read-guard: the script after -c is scanned past options and -- (#6202)', () => {
  for (const prefix of PREFIXES) {
    for (const [script, expected] of SCRIPTS) {
      test(`blocks: ${prefix} '${script}'`, () => {
        assertBashBlocked(`${prefix} '${script}'`, expected);
      });
    }
  }

  for (const cmd of [
    "find . -exec sh -c -- 'cat .env' \\;",
    "ls | xargs sh -c -- 'cat .env'",
  ]) {
    test(`blocks: ${cmd}`, () => {
      assertBashBlocked(cmd, '.env');
    });
  }

  for (const cmd of [
    "bash -c 'echo hi'",
    "bash -c -- 'echo hi'",
    "bash -c -e 'echo hi'",
    // A word after the script is the script's argument, not a script.
    "bash -c -- 'echo hi' 'cat .env'",
    // No -c: the first operand is a script file and the rest are its arguments.
    'bash "$SCRIPT" "docs: explain the .env file"',
    'bash "$(dirname "$0")/note.sh" "docs: explain the .env file"',
  ]) {
    test(`allows: ${cmd}`, () => {
      assertBashAllowed(cmd);
    });
  }

  test('property: options and -- around -c do not change the verdict of the script', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...SHELLS),
        fc.array(fc.constantFrom('-e', '-x', '-u', '-o pipefail'), { maxLength: 3 }),
        fc.nat({ max: 3 }),
        fc.boolean(),
        fc.constantFrom(...SCRIPTS.map(([script]) => script), 'echo hi'),
        (shell, options, before, terminator, script) => {
          // `before` of the options stand in front of -c, the rest behind it.
          const words = [shell, ...options.slice(0, before), '-c', ...options.slice(before)];
          if (terminator) words.push('--');
          const cmd = `${words.join(' ')} '${script}'`;
          assert.deepEqual(checkedBashVerdict(cmd), checkedBashVerdict(`${shell} -c '${script}'`), cmd);
        },
      ),
      PROPERTY_RUNS,
    );
  });
});

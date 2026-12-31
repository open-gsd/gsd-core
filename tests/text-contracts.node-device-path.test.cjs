'use strict';

/** #7877: detection cases for the `node-device-path` text contract. */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const { deviceOpenLines } = require('../scripts/static-checks/text-contracts/node-device-path.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const CONTRACT = 'node-device-path';

describe('node-device-path contract (#7877)', () => {
  test('the real tree satisfies the contract', () => {
    assert.deepEqual(textContracts.run({ root: REPO_ROOT, only: [CONTRACT], minContracts: 1 }), []);
  });

  for (const refused of [
    `echo "$X" | node -e "const p=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'))"`,
    `node -e 'require("fs").readFileSync("/dev/stdin", "utf8")'`,
    `node -e "require('fs').readFileSync(\\"/dev/stdin\\")"`,
    "const out = fs.openSync(`/dev/tty`, 'w');",
    "fs.createReadStream('/dev/fd/3');",
    "fs.readFileSync(\n  '/dev/stdin',\n);",
    "const source = '/dev/stdin';",
    'let s="/dev/stdin";',
    "fs.open('/dev/tty', 'r', done);",
    "fs.writeFileSync('/dev/stdout', text);",
    "fs.writeFileSync('/dev/stderr', text);",
  ]) {
    test(`refused: ${JSON.stringify(refused)}`, () => {
      assert.equal(deviceOpenLines(refused).length, 1);
    });
  }

  for (const accepted of [
    `echo "$X" | node -e "require('fs').readFileSync(0,'utf8')"`,
    'DATA="$(cat /dev/stdin)"',
    "bash /dev/fd/3 3<<'CDT_BASH' </dev/null",
    'read -r answer </dev/tty',
    'SOURCE="/dev/stdin"',
    '[ "$SRC" = "/dev/stdin" ]',
    "[[ $f == '/dev/tty' ]]",
    'if (p === "/dev/stdin") return;',
    'python3 -c \'open("/dev/tty")\'',
    'A pipe (`/dev/stdin`) is not a regular file.',
  ]) {
    test(`accepted: ${JSON.stringify(accepted)}`, () => {
      assert.deepEqual(deviceOpenLines(accepted), []);
    });
  }

  test('a finding names the line', () => {
    assert.deepEqual(deviceOpenLines("a\nb\nfs.readFileSync('/dev/stdin')\n"), [3]);
  });
});

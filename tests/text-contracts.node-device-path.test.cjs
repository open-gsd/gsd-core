'use strict';

/** #7877: detection cases for the `node-device-path` text contract. */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const { deviceOpenLines, encodedStdinLines } = require('../scripts/static-checks/text-contracts/node-device-path.cjs');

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

  for (const refused of [
    `node -e "require('fs').readFileSync(0,'utf8')"`,
    `node -e 'require("fs").readFileSync(0, "utf-8")'`,
    `node -e "require('fs').readFileSync(0, \\"utf8\\")"`,
    "fs.readFileSync(0, { encoding: 'utf8' });",
    "fs.readFileSync(\n  0,\n  { flag: 'r', 'encoding': `utf8` },\n);",
    "fs.readFileSync(process.stdin.fd, 'utf8').split('\\n');",
    "fs.readFile(0, 'utf8', done);",
    "const STDIN = 0;\nfs.readFileSync(STDIN, 'utf8');",
    "const fd = process.stdin.fd; fs.readFileSync(fd, 'latin1');",
    "const fd: number = 0;\nfs.readFileSync(fd, 'utf8');",
    `node -e 'require("fs").readFileSync("/dev/stdin", "utf8")'`,
    // Shell quoting and TypeScript do not parse here: what does not parse is refused.
    String.raw`node -e 'require("fs").readFileSync(0,'\''utf8'\'')'`,
    `node -e 'require("fs").readFileSync(0,'"'"'utf8'"'"')'`,
    "fs.readFileSync(0, 'utf8' as BufferEncoding);",
    "fs.readFileSync(process.stdin.fd!, 'utf8');",
    "fs.readFileSync('/dev/fd/0', 'utf8');",
    "fs.readFileSync(process.stdin.fd ?? 0, 'utf8');",
  ]) {
    test(`refused with an encoding: ${JSON.stringify(refused)}`, () => {
      assert.equal(encodedStdinLines(refused).length, 1);
    });
  }

  for (const accepted of [
    'JSON.parse(require("fs").readFileSync(0).toString("utf8"))',
    'fs.readFileSync(process.stdin.fd);',
    'fs.readFileSync(0, { flag: "r" });',
    'fs.readFileSync(0, { encoding: null });',
    "fs.readFileSync('plan.md', 'utf8');",
    "fs.readFileSync(path.join(root, '0'), 'utf8');",
    "const fd = fs.openSync(file, 'r'); fs.readFileSync(fd, 'utf8');",
    'A call of readFileSync(0, …) is safe.',
    `node -e 'require("fs").readFileSync(0)'`,
    `node -e "require('fs').readFileSync(0)"`,
    String.raw`node -e "require(\"fs\").readFileSync(0)"`,
    String.raw`node -e 'require('\''fs'\'').readFileSync(0)'`,
    "fs.readFileSync(planPath as string, 'utf8');",
    'raw = catalog.readFile((entry as CatalogResourceEntryInternal).absPath);',
    'raw = catalog.readFile((entry as CatalogPromptEntryInternal).absPath);',
  ]) {
    test(`accepted with or without an encoding: ${JSON.stringify(accepted)}`, () => {
      assert.deepEqual(encodedStdinLines(accepted), []);
    });
  }

  test('a finding names the line', () => {
    assert.deepEqual(encodedStdinLines("a\nfs.readFileSync(0, 'utf8')\n"), [2]);
    assert.deepEqual(deviceOpenLines("a\nb\nfs.readFileSync('/dev/stdin')\n"), [3]);
  });
});

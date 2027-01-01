'use strict';

/**
 * `local/no-raw-fs-write` (#7875). `gsd_run` runs without a permission prompt, so each write that it
 * reaches goes through the seam of src/shell-command-projection.cts, which refuses a link that leads
 * out of the project, or stands in eslint-rules/no-raw-fs-write.allowlist.json with a reason.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Linter } = require('eslint');

const rule = require('../eslint-rules/no-raw-fs-write.cjs');

function lint(code, allow = []) {
  return new Linter({ configType: 'flat' }).verify(code, [{
    files: ['**/*.cjs'],
    plugins: { local: { rules: { 'no-raw-fs-write': rule } } },
    rules: { 'local/no-raw-fs-write': ['error', { allow }] },
    languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' },
  }], { filename: 'src/a.cjs' }).map((message) => message.messageId);
}

const entry = (call, count, reason = 'a temp folder of this process') => ({ file: 'src/a.cjs', call, count, reason });

describe('#7875 local/no-raw-fs-write', () => {
  test('each raw write, rename, delete, link and mkdir call is reported', () => {
    for (const code of [
      "const fs = require('node:fs'); fs.writeFileSync('a', '');",
      "const fs = require('node:fs'); fs.promises.writeFile('a', '');",
      "const nodeFs = require('fs'); nodeFs.renameSync('a', 'b');",
      "const { rmSync } = require('node:fs'); rmSync('a');",
      "const { mkdirSync: make } = require('node:fs'); make('a');",
      "require('node:fs').unlinkSync('a');",
      "const disk = require('node:fs'); disk.copyFileSync('a', 'b');",
      "const fs = require('node:fs'); fs.openSync('a', 'wx');",
      "const fs = require('node:fs'); fs.openSync('a', fs.constants.O_WRONLY);",
      "const fs = opts.fs; fs.appendFileSync('a', '');",
      "const fs = require('node:fs'); fs['writeFileSync']('a', '');",
      "const fs = require('node:fs'); fs[`writeFileSync`]('a', '');",
    ]) assert.deepEqual(lint(code), ['raw'], code);
  });

  test('a read, and a method of another object with the same name, is not reported', () => {
    for (const code of [
      "const fs = require('node:fs'); fs.readFileSync('a'); fs.openSync('a', 'r'); fs.existsSync('a');",
      "const table = {}; table.rename('a'); store.link('b');",
      "platformWriteSync('a', ''); retryRenameSync('a', 'b');",
    ]) assert.deepEqual(lint(code), [], code);
  });

  test('the list takes exactly its count of calls, and each entry states a reason', () => {
    const two = "const fs = require('node:fs'); fs.rmSync('a'); fs.rmSync('b');";
    assert.deepEqual(lint(two, [entry('rmSync', 2)]), []);
    assert.deepEqual(lint(two, [entry('rmSync', 1)]), ['raw', 'raw']);
    assert.deepEqual(lint(two, [entry('rmSync', 3)]), ['stale']);
    assert.deepEqual(lint(two, [entry('rmSync', 2, ' ')]), ['reason']);
  });

  test('a second name of fs is fs', () => {
    for (const code of [
      "const fs = require('node:fs'); const io = fs; io.rmSync('a');",
      "const fs = require('node:fs'); const io = deps.fs ?? fs; io.writeFileSync('a', '');",
      "const fs = require('node:fs'); const io = deps.fs || fs; io.renameSync('a', 'b');",
      "const fs = require('node:fs'); const io = deps ? deps.fs : fs; io.mkdirSync('a');",
      "const fs = require('node:fs'); function f(io = fs) { io.unlinkSync('a'); }",
      "const fs = require('node:fs'); const io = fs; const again = io; again.copyFileSync('a', 'b');",
    ]) assert.deepEqual(lint(code), ['raw'], code);
    assert.deepEqual(lint("const io = deps.store ?? table; io.rename('a');"), []);
  });
});

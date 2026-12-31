'use strict';

// #7878: no shipped block of these workflows reads a variable of another block or a positional parameter, and each one
// makes at most one GSD call.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const FILES = [
  'code-review.md', 'code-review-fix.md', 'sync-skills.md', 'code-review/steps/structural-pre-pass.md',
  'code-review/steps/reviewer-rules.md', 'code-review/steps/dispatch-fix.md',
];
const NAMES = { run: 'code-review-0123456789abcdef', random: 'q7x2', arguments: '2 --fix' };
// Records each call in a file; an answer on standard output is empty.
const RECORDER = 'gsd_run() { printf \'call\\n\' >>"$CALLS"; }\ngsd_exec() { gsd_run "$@"; }\nset -u\n';
const bodyOf = (block) => block.replace(/<<'([^']+)'\n[\s\S]*?\n\1$/m, '');

for (const [shell, skip] of h.SHELLS) {
  describe(`#7878: the shipped blocks in a new ${shell} (row 31)`, { skip }, () => {
    for (const file of FILES) {
      test(file, (t) => {
        const dir = createTempDir('gsd-7878-blocks-');
        t.after(() => cleanup(dir));
        for (const raw of h.blocksOf(file)) {
          const block = h.fill(raw, NAMES);
          assert.doesNotMatch(bodyOf(block), /\$\{?[0-9@*#]/, block);
          h.write(dir, 'calls', '');
          const res = h.shell(block, dir, { interpreter: shell, preamble: RECORDER, env: { CALLS: `${dir}/calls` } });
          assert.equal(res.exitCode, 0, `${block}\n${res.stderr}`);
          assert.doesNotMatch(res.stderr, /unbound variable|parameter not set/, block);
          assert.ok(h.read(dir, 'calls').split('\n').filter(Boolean).length <= 1, block);
        }
      });
    }
  });
}

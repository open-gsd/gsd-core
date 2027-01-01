'use strict';

// #7878: no shipped block of these workflows reads a variable of another block or a positional parameter, and each one
// makes at most one GSD call.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { skipIfNoShell } = require('./helpers/bash-probe.cjs');

const FILES = ['code-review.md', 'code-review-fix.md', 'sync-skills.md', 'code-review/steps/structural-pre-pass.md'];
// These step files are prose: a shell block in one of them must join `FILES`.
const PROSE_FILES = ['code-review/steps/reviewer-rules.md', 'code-review/steps/dispatch-fix.md'];
const NAMES = { run: 'code-review-0123456789abcdef', random: 'q7x2', arguments: '2 --fix' };
// Records each call in a file; an answer on standard output is empty.
const RECORDER = 'gsd_run() { printf \'call\\n\' >>"$CALLS"; }\ngsd_exec() { gsd_run "$@"; }\nset -u\n';
const bodyOf = (block) => block.replace(/<<'([^']+)'\n[\s\S]*?\n\1$/m, '');

test('the prose step files of code-review hold no shell block', () => {
  for (const file of PROSE_FILES) assert.deepEqual(h.blocksOf(file), [], file);
});

for (const [shell, skip] of h.SHELLS) {
  // zsh is an optional shell: its cases skip one by one where it is absent. The literal `zsh` admits the file to the
  // macOS tier, whose CI lane has that shell.
  describe(`#7878: the shipped blocks in a new ${shell} (row 31)`, () => {
    test('the blocks that start the review and clear its evidence run with the run id only', { skip }, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const { root } = h.project(t);
      const { run } = h.start(root, '2');
      for (const [file, call] of [['code-review.md', 'review.start'], ['code-review-fix.md', 'lane-evidence-clear']]) {
        const res = h.shell(h.block(file, [call, '--run'], { run }), root, { interpreter: shell });
        assert.equal(res.exitCode, 0, `${file} ${call}: ${res.stderr}`);
      }
    });

    for (const file of FILES) {
      test(file, { skip }, (t) => {
        if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
        const dir = createTempDir('gsd-7878-blocks-');
        t.after(() => cleanup(dir));
        const blocks = h.blocksOf(file);
        assert.ok(blocks.length > 0, `${file} has no bash block to check`);
        for (const raw of blocks) {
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

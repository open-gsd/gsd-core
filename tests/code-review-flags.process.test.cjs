'use strict';

// #6237 (#7878): a parse of the flags that failed once turned every flag off and the run reported success. The
// workflow no longer captures the flags in shell: `run start` parses them in one process. The cases of the empty
// capture, of JSON printed before a non-zero exit and of a warning on stderr go away with that capture. These cases
// need a real process: the shipped start block runs in a new bash and calls the built CLI.

// #6053: the block run below guards GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const h = require('./helpers/code-review-run-cli.cjs');
const { skipIfNoShell } = require('./helpers/bash-probe.cjs');

const startBlock = (args) => h.block('code-review.md', ['run start code-review'], { random: 'q7x2', arguments: args });

// zsh is the default shell of macOS, so the block runs there also.
for (const [shell, skip] of h.SHELLS) {
  describe(`code-review workflow: a failed parse of the arguments stops the start block in ${shell} (#6237)`, () => {
    test('#6237: arguments that cannot be parsed refuse with a visible error and start no run', { skip }, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const { root } = h.project(t);
      // The block is one call, so its own exit and error are what the workflow sees: `run start` gives no run id.
      const result = h.shell(startBlock('2 --depth'), root, { interpreter: shell });
      assert.notStrictEqual(result.exitCode, 0, result.stdout);
      assert.strictEqual(result.stdout, '');
      assert.match(result.stderr, /--depth/);
      assert.strictEqual(h.exists(root, '.planning/runs'), false);
    });

    test('#6237: a working parse continues and keeps the values', { skip }, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const { root } = h.project(t);
      const result = h.shell(startBlock('2 --fix --all --files=a.ts'), root, { interpreter: shell });
      assert.strictEqual(result.exitCode, 0, result.stderr);
      const { values } = JSON.parse(result.stdout);
      assert.deepStrictEqual(
        { fix: values.fix, all: values.all, auto: values.auto === true, depth: values.depth || '', files: values.files },
        { fix: true, all: true, auto: false, depth: '', files: 'a.ts' },
      );
    });
  });
}

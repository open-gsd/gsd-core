'use strict';

/**
 * #7297: the validation that `workflow.quick_validate` adds reaches the later steps of both quick
 * workflows only through one instruction, which replaces the flags with init's `modes`.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');

describe('#7297: the quick workflows take their modes from init', () => {
  for (const [workflow, variables] of [
    ['quick.md', ['DISCUSS_MODE', 'RESEARCH_MODE', 'VALIDATE_MODE']],
    ['quick-batch.md', ['RESEARCH_MODE', 'VALIDATE_MODE']],
  ]) {
    test(`${workflow} sets its mode variables from init`, () => {
      // allow-test-rule: source-text-is-the-product see #7297
      const text = fs.readFileSync(path.join(WORKFLOWS, workflow), 'utf8');
      const afterInit = text.slice(text.indexOf('INIT=$(gsd_run query init.quick'));
      const rule = /it replaces the flags\. [^.]{0,60}set ([^.]{0,200}) to `true` when it holds the mode, else `false`/.exec(afterInit);
      assert.ok(rule, 'the instruction that sets the modes from init stands after the init call');
      assert.deepEqual(rule[1].match(/\w+_MODE/g).sort(), variables);
    });
  }
});

// allow-test-rule: structural-regression-guard [#7148]
/**
 * `local/spawn-timeout-below-backstop` (#7148) has no exemption surface except
 * its baseline file (a file may not exceed its entry; headroom stays until the
 * generator's --write lowers it). An inline `eslint-disable` naming the rule, or a
 * blanket `eslint-disable` with no rule list, would be a second exemption, so no
 * test file may carry one. Same contract as tests/no-unbounded-spawn-allowlist.test.cjs.
 *
 * Reading test-file contents and matching text is what `local/no-source-grep`
 * bans; the annotation on line 1 is the documented exemption for a guard whose
 * contract is the absence of that text.
 */

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const TESTS_DIR = __dirname;
const REPO_ROOT = path.join(__dirname, '..');

// Built by concatenation so this file does not itself contain the directive
// text it scans every test file for.
const GUARDED_RULE = 'local' + '/' + 'spawn-timeout-below-backstop';

function listTestFiles() {
  const out = [];
  for (const entry of fs.readdirSync(TESTS_DIR, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.cjs')) continue;
    const dir = entry.parentPath || entry.path || TESTS_DIR;
    if (dir.split(path.sep).includes('node_modules')) continue;
    out.push(path.join(dir, entry.name));
  }
  return out;
}

// A block directive with no rule list, or a bare line directive (an optional `-- description`
// may follow): both silence every rule.
// This comment must not contain the directive text itself, or the scan would flag this file.
const BLANKET_DISABLE_RE = /\/\*\s*eslint-disable(?:-next-line|-line)?(?:\s+--[^\n*]*)?\s*\*\/|eslint-disable(?:-next-line|-line)?(?:[ \t]+--[^\n]*)?[ \t]*(?:\r?\n|$)/m;

function containsDisableDirective(contents, ruleName) {
  if (new RegExp(`eslint-disable[^\\n]*${ruleName}`).test(contents)) return true;
  return BLANKET_DISABLE_RE.test(contents);
}

describe('spawn-timeout-below-backstop: no inline disable of this rule', () => {
  test('no test file inline-disables the rule', () => {
    const offenders = [];
    for (const filePath of listTestFiles()) {
      if (containsDisableDirective(fs.readFileSync(filePath, 'utf8'), GUARDED_RULE)) {
        offenders.push(path.relative(REPO_ROOT, filePath));
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `test files inline-disabling spawn-timeout-below-backstop (forbidden; raise the bound to at least the seam backstop or omit timeoutMs): ${JSON.stringify(offenders)}`,
    );
  });

  test('detection flags a synthetic inline-disable directive and passes plain code', () => {
    const synthetic = ["'use strict';", `// eslint-disable-next-line ${GUARDED_RULE}`, 'run(p, { timeoutMs: 5000 });'].join('\n');
    assert.equal(containsDisableDirective(synthetic, GUARDED_RULE), true);
    assert.equal(containsDisableDirective("'use strict';\nrun(p, { timeoutMs: 5000 });", GUARDED_RULE), false);
  });

  test('detection flags a blanket disable and passes a disable naming another rule', () => {
    const blockDisable = ['/* eslint-' + 'disable */', 'run(p);'].join('\n');
    const lineDisable = ['// eslint-' + 'disable-next-line', 'run(p);'].join('\n');
    const otherRule = ['// eslint-' + 'disable-next-line local/other-rule', 'run(p);'].join('\n');
    assert.equal(containsDisableDirective(blockDisable, GUARDED_RULE), true);
    assert.equal(containsDisableDirective(lineDisable, GUARDED_RULE), true);
    assert.equal(containsDisableDirective(otherRule, GUARDED_RULE), false);
    const blockWithReason = ['/* eslint-' + 'disable -- legacy fixture */', 'run(p);'].join('\n');
    const lineWithReason = ['// eslint-' + 'disable-next-line -- why', 'run(p);'].join('\n');
    const otherWithReason = ['// eslint-' + 'disable-next-line local/other-rule -- why', 'run(p);'].join('\n');
    const blockNextLine = ['/* eslint-' + 'disable-next-line */', 'run(p);'].join('\n');
    const blockLine = ['/* eslint-' + 'disable-line */', 'run(p);'].join('\n');
    const blockNextLineOther = ['/* eslint-' + 'disable-next-line local/other-rule */', 'run(p);'].join('\n');
    assert.equal(containsDisableDirective(blockNextLine, GUARDED_RULE), true);
    assert.equal(containsDisableDirective(blockLine, GUARDED_RULE), true);
    assert.equal(containsDisableDirective(blockNextLineOther, GUARDED_RULE), false);
    assert.equal(containsDisableDirective(blockWithReason, GUARDED_RULE), true);
    assert.equal(containsDisableDirective(lineWithReason, GUARDED_RULE), true);
    assert.equal(containsDisableDirective(otherWithReason, GUARDED_RULE), false);
  });

  test('the guard does not match its own file', () => {
    const self = fs.readFileSync(__filename, 'utf8');
    assert.equal(containsDisableDirective(self, GUARDED_RULE), false);
    assert.equal(BLANKET_DISABLE_RE.test(self), false);
  });

  test('the scan reaches files in subdirectories of tests/', () => {
    const files = listTestFiles();
    assert.ok(files.includes(path.join(TESTS_DIR, 'helpers', 'process-seam.cjs')));
  });
});

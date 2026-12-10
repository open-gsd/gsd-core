// allow-test-rule: structural-regression-guard [#7148]
/**
 * `local/spawn-timeout-below-backstop` (#7148) has no exemption surface except
 * its baseline file, which only ratchets down. An inline `eslint-disable`
 * naming the rule would be a second one, so no test file may carry one. Same
 * contract and same scan as tests/no-unbounded-spawn-allowlist.test.cjs.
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

function containsDisableDirective(contents, ruleName) {
  return new RegExp(`eslint-disable[^\\n]*${ruleName}`).test(contents);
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
      `test files inline-disabling spawn-timeout-below-backstop (forbidden; lower the bound or omit timeoutMs): ${JSON.stringify(offenders)}`,
    );
  });

  test('detection flags a synthetic inline-disable directive and passes plain code', () => {
    const synthetic = ["'use strict';", `// eslint-disable-next-line ${GUARDED_RULE}`, 'run(p, { timeoutMs: 5000 });'].join('\n');
    assert.equal(containsDisableDirective(synthetic, GUARDED_RULE), true);
    assert.equal(containsDisableDirective("'use strict';\nrun(p, { timeoutMs: 5000 });", GUARDED_RULE), false);
  });

  test('the scan reaches files in subdirectories of tests/', () => {
    const files = listTestFiles();
    assert.ok(files.includes(path.join(TESTS_DIR, 'helpers', 'process-seam.cjs')));
  });
});

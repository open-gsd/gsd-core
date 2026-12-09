'use strict';

// allow-test-rule: source-text-is-the-product — the contract is how many install-driving calls one codex-config-agents test file carries and that each file has linux and win32 timing entries; the file text is the only place that is recorded (#5807)

/**
 * #5807: tests/codex-config-agents.test.cjs drove about 85 in-process installs. On a Windows runner one install takes
 * seconds, and the run-tests chunk that held the file as its only member was killed at its 600 s timeout with output
 * still flowing (next push run 47982973533, shard 2/6). The file is split into parts that run as separate files. This
 * pins what keeps it split: no part carries more than MAX_INSTALLS_PER_PART install-driving calls, and the packer has a
 * linux and a win32 timing entry for every part, each under its budget.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const fs = require('node:fs');
const path = require('node:path');

const TESTS_DIR = __dirname;
const MAX_INSTALLS_PER_PART = 32;
const MAX_WIN32_PART_WEIGHT_MS = 120000;

const partFiles = fs
  .readdirSync(TESTS_DIR)
  .filter((n) => /^codex-config-agents(?:-part-\d+)?\.test\.cjs$/.test(n))
  .sort();
const linuxTimings = JSON.parse(fs.readFileSync(path.join(TESTS_DIR, 'test-timings.json'), 'utf8')).timings;
const win32Timings = JSON.parse(fs.readFileSync(path.join(TESTS_DIR, 'test-timings.win32.json'), 'utf8')).timings;

const INSTALL_CALL_RE = /\b(?:runCodexInstall|install|runNode|installCodexConfig)\(/g;

function countInstallCalls(text) {
  return (text.match(INSTALL_CALL_RE) || []).length;
}

// The limit is checked at limit-1, limit and limit+1 on synthetic counts so the comparison itself is pinned.
function withinLimit(count) {
  return count <= MAX_INSTALLS_PER_PART;
}

describe('codex-config-agents is split into parts that fit a run-tests chunk (#5807)', () => {
  test('there are several parts, not one file', () => {
    assert.ok(partFiles.length >= 3, `found ${partFiles.join(', ')}`);
  });

  for (const file of partFiles) {
    test(`${file} carries at most ${MAX_INSTALLS_PER_PART} install-driving calls`, () => {
      const count = countInstallCalls(fs.readFileSync(path.join(TESTS_DIR, file), 'utf8'));
      assert.ok(withinLimit(count), `${file}: ${count}`);
    });

    test(`${file} has linux and win32 timing entries, the win32 one under ${MAX_WIN32_PART_WEIGHT_MS} ms`, () => {
      assert.equal(typeof linuxTimings[file], 'number', `tests/test-timings.json has no entry for ${file}`);
      const weight = win32Timings[file];
      assert.equal(typeof weight, 'number', `tests/test-timings.win32.json has no entry for ${file}`);
      assert.ok(weight <= MAX_WIN32_PART_WEIGHT_MS, `${file}: ${weight}`);
    });
  }

  test('boundary: limit-1 and limit pass, limit+1 fails', () => {
    assert.equal(withinLimit(MAX_INSTALLS_PER_PART - 1), true);
    assert.equal(withinLimit(MAX_INSTALLS_PER_PART), true);
    assert.equal(withinLimit(MAX_INSTALLS_PER_PART + 1), false);
  });

  test('property: the counter sees exactly the install-driving calls, whatever else surrounds them', () => {
    const noise = fc.constantFrom('// nothing', "assert.ok(true);", 'const installed = 1;', 'reinstall;', '');
    fc.assert(
      fc.property(fc.array(fc.boolean(), { maxLength: 40 }), fc.array(noise, { maxLength: 40 }), (flags, junk) => {
        const lines = [];
        let expected = 0;
        flags.forEach((isCall, i) => {
          if (isCall) {
            lines.push(i % 2 ? 'runCodexInstall(codexHome);' : 'install(true, "codex");');
            expected++;
          }
          if (junk[i] !== undefined) lines.push(junk[i]);
        });
        assert.equal(countInstallCalls(lines.join('\n')), expected);
      }),
      { numRuns: 200 },
    );
  });
});

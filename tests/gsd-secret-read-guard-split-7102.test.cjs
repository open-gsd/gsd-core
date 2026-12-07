'use strict';

// allow-test-rule: source-text-is-the-product — the contract is how many top-level describe blocks one secret-read-guard test file carries and that each file has a timing entry; the file text is the only place that is recorded (#7102)

/**
 * #7102: tests/gsd-secret-read-guard.test.cjs ran 305-735 s as one file against a 600 s run-tests chunk timeout,
 * so merge-queue groups were ejected when its chunk (shard 3/3, chunk 8) ran slow. The file is split into parts that
 * run as separate files inside a chunk. This pins the two things that keep it split: no part carries more than
 * MAX_DESCRIBES_PER_PART top-level describe blocks, and the packer has a timing entry for every part.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const fs = require('node:fs');
const path = require('node:path');

const TESTS_DIR = __dirname;
const MAX_DESCRIBES_PER_PART = 12;
const MAX_PART_WEIGHT_MS = 300000;

const partFiles = fs
  .readdirSync(TESTS_DIR)
  .filter((n) => /^gsd-secret-read-guard(?:-part-\d+)?\.test\.cjs$/.test(n))
  .sort();
const timings = JSON.parse(fs.readFileSync(path.join(TESTS_DIR, 'test-timings.json'), 'utf8')).timings;

function countTopLevelDescribes(text) {
  return text.split(/\r?\n/).filter((l) => l.startsWith('describe(')).length;
}

function topLevelDescribes(file) {
  return countTopLevelDescribes(fs.readFileSync(path.join(TESTS_DIR, file), 'utf8'));
}

// The limit is checked at limit-1, limit and limit+1 on synthetic counts so the comparison itself is pinned.
function withinLimit(count) {
  return count <= MAX_DESCRIBES_PER_PART;
}

describe('gsd-secret-read-guard is split into parts that fit a run-tests chunk (#7102)', () => {
  test('there are several parts, not one file', () => {
    assert.ok(partFiles.length >= 2, `found ${partFiles.join(', ')}`);
  });

  for (const file of partFiles) {
    test(`${file} carries at most ${MAX_DESCRIBES_PER_PART} top-level describe blocks`, () => {
      assert.ok(withinLimit(topLevelDescribes(file)), `${file}: ${topLevelDescribes(file)}`);
    });

    test(`${file} has a timing entry the chunk packer can weigh, under ${MAX_PART_WEIGHT_MS} ms`, () => {
      const weight = timings[file];
      assert.equal(typeof weight, 'number', `tests/test-timings.json has no entry for ${file}`);
      assert.ok(weight <= MAX_PART_WEIGHT_MS, `${file}: ${weight}`);
    });
  }

  test('boundary: limit-1 and limit pass, limit+1 fails', () => {
    assert.equal(withinLimit(MAX_DESCRIBES_PER_PART - 1), true);
    assert.equal(withinLimit(MAX_DESCRIBES_PER_PART), true);
    assert.equal(withinLimit(MAX_DESCRIBES_PER_PART + 1), false);
  });

  test('property: the counter sees exactly the column-0 describe lines, whatever else surrounds them (LF or CRLF)', () => {
    const noise = fc.constantFrom('  describe(\'nested\', () => {', '// describe(', 'test(\'x\', () => {});', '', '});');
    fc.assert(
      fc.property(fc.array(fc.boolean(), { maxLength: 40 }), fc.array(noise, { maxLength: 40 }), fc.boolean(), (flags, junk, crlf) => {
        const lines = [];
        let expected = 0;
        flags.forEach((isTop, i) => {
          if (isTop) {
            lines.push(`describe('d${i}', () => {`);
            expected++;
          }
          if (junk[i] !== undefined) lines.push(junk[i]);
        });
        assert.equal(countTopLevelDescribes(lines.join(crlf ? '\r\n' : '\n')), expected);
      }),
      { numRuns: 200 },
    );
  });
});

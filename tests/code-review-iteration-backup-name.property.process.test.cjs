'use strict';

/**
 * Property test for the backup-name grammar of review.fix-finish (#5506, #7878): a backup is exactly
 * `<stem>.iter<digits>.md`, one or more digits and nothing else.
 *
 * A converged `--fix --auto` run removes its backups. The oracle is the grammar, written as a regex on
 * the basename.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const h = require('./helpers/code-review-run-cli.cjs');
const { canonicalizePath } = require('./helpers.cjs');

const BACKUP = /^02-REVIEW(-FIX)?\.iter[0-9]+\.md$/;

/** The `names` that review.fix-finish removes from the phase directory as backups, sorted. */
function removed(t, names) {
  const made = h.project(t, { config: { commit_docs: false } });
  // The canonical path: the temporary folder of macOS is a link.
  const [root, phase] = [canonicalizePath(made.root), made.phase];
  h.write(root, `${phase}/02-REVIEW.md`, '---\nstatus: clean\n---\n');
  const { run } = h.start(root, '2 --fix --auto');
  for (const name of names) h.write(root, `${phase}/${name}`, 'x');
  h.setState(root, run, { loop: { iteration: 1, waiting: 'done', files: [] }, owed: { stopped: null, report: false } });
  h.verb(root, 'review.fix-finish', run);
  return names.filter((name) => !fs.existsSync(path.join(root, phase, name))).sort();
}

const oracle = (names) => names.filter((n) => BACKUP.test(n)).sort();

describe('#5506 backup name grammar through the built CLI in a child process', () => {
  test('review.fix-finish removes exactly the .iter<digits>.md names', (t) => {
    // Digit strings of length 0, 1, 2: below, at and above the "at least one digit" limit.
    const digits = fc.array(fc.constantFrom('0', '1', '2', '7', '9'), { maxLength: 2 })
      .map((a) => a.join(''));
    const suffix = fc.constantFrom('', '-notes', '.bak', 'x', '.md', '.iter3', 'x.iter3');
    const name = fc.tuple(fc.constantFrom('02-REVIEW', '02-REVIEW-FIX'), digits, suffix)
      .map(([stem, d, s]) => stem + '.iter' + d + s + '.md');
    fc.assert(
      fc.property(fc.uniqueArray(name, { minLength: 1, maxLength: 8 }), (names) => {
        assert.deepStrictEqual(removed(t, names), oracle(names));
      }),
      { numRuns: 8 },
    );
  });

  test('explicit boundary names', (t) => {
    assert.deepStrictEqual(removed(t, ['02-REVIEW.iter.md']), []);
    assert.deepStrictEqual(removed(t, ['02-REVIEW.iter1.md']), ['02-REVIEW.iter1.md']);
    assert.deepStrictEqual(removed(t, ['02-REVIEW-FIX.iter12.md']), ['02-REVIEW-FIX.iter12.md']);
  });
});

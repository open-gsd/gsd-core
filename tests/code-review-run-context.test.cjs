'use strict';

// #7878 (#7696): the closed grammars of code-review and sync-skills.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const { parseArguments } = require('../gsd-core/bin/lib/run-context.cjs');
const { parseCodeReviewFlags } = require('../gsd-core/bin/lib/code-review-flags.cjs');

const parse = (text, workflow = 'code-review') => parseArguments(workflow, text);
const parsed = (text, workflow) => {
  const result = parse(text, workflow);
  assert.equal(result.ok, true, `${text}: ${result.message}`);
  return result.value.values;
};
const refused = (text, workflow) => {
  const result = parse(text, workflow);
  assert.equal(result.ok, false, `${text} is accepted`);
  return result;
};
const flagsOf = (v) => ({ fix: v.fix === true, all: v.all === true, auto: v.auto === true });

describe('#7878: the code-review grammar', () => {
  test('--all and --auto imply --fix, in any position and alone or together (rows 1 and 2)', () => {
    for (const [text, expected] of [
      ['2 --fix --all --auto', { fix: true, all: true, auto: true }],
      ['2 --all', { fix: true, all: true, auto: false }],
      ['--auto 2', { fix: true, all: false, auto: true }],
      ['--all --auto 2', { fix: true, all: true, auto: true }],
      ['2', { fix: false, all: false, auto: false }],
      ['2 --fix', { fix: true, all: false, auto: false }],
    ]) {
      const v = parsed(text);
      assert.equal(v.phase, '2', text);
      assert.deepEqual(flagsOf(v), expected, text);
    }
  });

  test('--depth and --files take a value in both forms (rows 3 and 4)', () => {
    for (const depth of ['quick', 'standard', 'deep', 'x']) {
      assert.equal(parsed(`2 --depth ${depth}`).depth, depth);
      assert.equal(parsed(`2 --depth=${depth}`).depth, depth);
    }
    assert.equal(parsed('2 --files a.js').files, 'a.js');
    assert.equal(parsed('2 --files=a.js,b.js').files, 'a.js,b.js');
    assert.equal(parsed('2 --files="my dir/a.js,b.js"').files, 'my dir/a.js,b.js');
    assert.equal(parsed('2 --files "my dir/a.js"').files, 'my dir/a.js');
    assert.ok(!parsed('2').depth && !parsed('2').files, 'a flag that is not given has no value');
  });

  test('--depth or --files without a value is refused (row 4)', () => {
    for (const text of ['2 --depth', '2 --files', '2 --depth=', '2 --files= --fix']) {
      assert.match(refused(text).message, /needs a value/, text);
    }
  });

  test('the phase: one, not two, with a dot or a letter (row 7)', () => {
    assert.equal(parsed('2.1').phase, '2.1');
    assert.equal(parsed('3A').phase, '3A');
    refused('');
    refused('--fix');
    refused('2 3');
  });

  test('the module parser and the grammar agree on the known flags (row 32)', () => {
    const word = fc.constantFrom('--fix', '--all', '--auto', '--depth=quick', '--depth=deep', '--files=a.js', '--files=a.js,b.js');
    fc.assert(fc.property(fc.uniqueArray(word, { maxLength: 7, selector: (w) => w.split('=')[0] }), fc.nat(7), (words, at) => {
      const argv = [...words.slice(0, at), '2', ...words.slice(at)];
      const module = parseCodeReviewFlags(argv);
      const v = parsed(argv.join(' '));
      assert.deepEqual(flagsOf(v), { fix: module.fix, all: module.all, auto: module.auto }, argv.join(' '));
      assert.equal(v.depth || '', module.depth || '', argv.join(' '));
      assert.equal(v.files || '', module.files || '', argv.join(' '));
    }));
  });
});

describe('#7878: the sync-skills grammar (rows 27 and 29)', () => {
  test('--from and --to are kept, and --apply and --dry-run are one each', () => {
    const v = parsed('--from claude --to claude --apply', 'sync-skills');
    assert.equal(v.from, 'claude');
    assert.equal(v.to, 'claude');
    assert.equal(v.apply, true);
    assert.equal(v.dry_run, false);
    assert.equal(parsed('--from=claude --to=all --dry-run', 'sync-skills').dry_run, true);
  });

  test('a missing --from or --to, both modes, a missing value and a bad id are refused', () => {
    for (const text of [
      '--to claude', '--from claude', '', '--from --to claude', '--from claude --to',
      '--from claude --to claude --dry-run --apply',
      '--from Claude --to claude', '--from claude --to ../x', '--from claude --to claude extra',
    ]) refused(text, 'sync-skills');
  });
});

// #5519: Git for Windows reports the root as C:/R and a shell path as /c/R. Both name the same folder.
describe('#7878: the containment of a --files entry', () => {
  const inside = (entry, root, pathImpl) => require('../gsd-core/bin/lib/review-run.cjs').isInsideRepository(entry, root, pathImpl);

  test('the path forms of Git Bash are inside the repository they name (row 8)', () => {
    for (const entry of ['src/a.js', '/c/R/src/a.js', 'C:/R/src/a.js']) {
      assert.equal(inside(entry, 'C:/R', path.win32), true, entry);
    }
  });

  test('a path outside is refused in each form, also a sibling that shares the name prefix (row 8)', () => {
    for (const entry of ['../../etc/passwd', '/etc/passwd', '../R-other/x', 'C:/R-other/x', '/c/R-other/x', 'C:/R/../../etc/hosts']) {
      assert.equal(inside(entry, 'C:/R', path.win32), false, entry);
    }
    for (const entry of ['../x', '/etc/hosts', '/r/repo-other/x', '/r/repo/../../etc/hosts']) {
      assert.equal(inside(entry, '/r/repo', path.posix), false, entry);
    }
    assert.equal(inside('/r/repo/src/a.js', '/r/repo', path.posix), true);
  });

  test('without a root nothing is inside (row 8)', () => {
    for (const entry of ['/etc/hosts', 'src/a.js']) assert.equal(inside(entry, '', path.posix), false, entry);
  });
});

// Each of these verbs stops without `--run`, so the check of the shipped calls must know it.
describe('#7878: the declared need of a verb of a run', () => {
  test('each verb that stops without --run declares that it needs it', () => {
    const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');
    for (const verb of [
      'review.scope', 'review.start', 'review.structural-findings', 'review.accept', 'review.fix-start', 'review.fix-loop', 'review.fix-finish',
      'skills-sync', 'run.get', 'run.set', 'run.resume-command', 'run.end',
    ]) {
      assert.ok((CLI_SURFACE[verb].needs ?? []).some((group) => group.length === 1 && group[0] === 'run'), verb);
    }
  });

  test('run set declares each input that it stops without', () => {
    const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');
    assert.deepEqual(CLI_SURFACE['run.set'].needs, [['run'], ['key'], ['value', 'stdin']]);
  });
});

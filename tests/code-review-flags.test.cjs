/**
 * Characterization tests for code-review-flags module (and the #3727 regression: /gsd-code-review N --fix must
 * dispatch the fixer workflow, not silently no-op).
 *
 * These assertions lock the flag-parsing and workflow-dispatch behaviour used by the /gsd:code-review command.
 * Covers both exports and every quirk documented in the hand-written .cjs (ADR-457 build-at-publish migration).
 * Pure-function assertions on parseCodeReviewFlags / resolveCodeReviewWorkflow are IR-level (not raw-text-match)
 * per CONTRIBUTING.md L554. The structural assertions on the workflow text (the initialize step, the gated
 * dispatch-fix section and its step file) are the `code-review-flags` text contract in
 * scripts/static-checks/text-contracts/.
 */
'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseCodeReviewFlags,
  resolveCodeReviewWorkflow,
} = require('../gsd-core/bin/lib/code-review-flags.cjs');

const DEFAULTS = { fix: false, all: false, auto: false, depth: '', files: '' };

describe('parseCodeReviewFlags', () => {
  test('no flags → all defaults', () => {
    assert.deepStrictEqual(parseCodeReviewFlags([]), DEFAULTS);
  });

  test('--fix sets fix:true and dispatches the fixer (#3727)', () => {
    const flags = parseCodeReviewFlags(['--fix']);
    assert.strictEqual(flags.fix, true);
    assert.strictEqual(flags.all, false);
    assert.strictEqual(flags.auto, false);
    assert.strictEqual(resolveCodeReviewWorkflow(flags), 'code-review-fix.md', '--fix must dispatch to code-review-fix.md');
  });

  test('--all sets all:true and implies fix:true, so it dispatches the fixer', () => {
    const flags = parseCodeReviewFlags(['--all']);
    assert.strictEqual(flags.all, true);
    assert.strictEqual(flags.fix, true);
    assert.strictEqual(flags.auto, false);
    assert.strictEqual(resolveCodeReviewWorkflow(flags), 'code-review-fix.md', '--all must dispatch to code-review-fix.md');
  });

  test('--auto sets auto:true and implies fix:true, so it dispatches the fixer', () => {
    const flags = parseCodeReviewFlags(['--auto']);
    assert.strictEqual(flags.auto, true);
    assert.strictEqual(flags.fix, true);
    assert.strictEqual(flags.all, false);
    assert.strictEqual(resolveCodeReviewWorkflow(flags), 'code-review-fix.md', '--auto must dispatch to code-review-fix.md');
  });

  test('--fix --all --auto all set simultaneously', () => {
    const flags = parseCodeReviewFlags(['1', '--fix', '--all', '--auto']);
    assert.strictEqual(flags.fix, true);
    assert.strictEqual(flags.all, true);
    assert.strictEqual(flags.auto, true);
    assert.strictEqual(resolveCodeReviewWorkflow(flags), 'code-review-fix.md');
  });

  test('--depth=high sets depth', () => {
    const flags = parseCodeReviewFlags(['--depth=high']);
    assert.strictEqual(flags.depth, 'high');
  });

  test('--files=src/foo sets files', () => {
    const flags = parseCodeReviewFlags(['--files=src/foo']);
    assert.strictEqual(flags.files, 'src/foo');
  });

  test('--depth= (empty value) leaves depth as empty string', () => {
    const flags = parseCodeReviewFlags(['--depth=']);
    assert.strictEqual(flags.depth, '');
  });

  test('first positional argument (phase number) is ignored', () => {
    const flags = parseCodeReviewFlags(['2', '--fix']);
    assert.strictEqual(flags.fix, true);
    assert.strictEqual(flags.all, false);
    assert.strictEqual(flags.auto, false);
    assert.strictEqual(flags.depth, '');
    assert.strictEqual(flags.files, '');
    assert.strictEqual(resolveCodeReviewWorkflow(flags), 'code-review-fix.md');
  });

  test('a phase number alone stays review-only: no --fix, no fixer dispatch (#3727 counter-test)', () => {
    const flags = parseCodeReviewFlags(['2']);
    assert.strictEqual(flags.fix, false, 'without --fix, flags.fix must be false');
    assert.strictEqual(resolveCodeReviewWorkflow(flags), 'code-review.md', 'without --fix, dispatch must stay on code-review.md');
  });

  test('unknown flags are silently ignored', () => {
    assert.deepStrictEqual(parseCodeReviewFlags(['--unknown']), DEFAULTS);
  });

  test('--depth is still parsed alongside --fix (no regression)', () => {
    const flags = parseCodeReviewFlags(['2', '--depth=deep', '--fix']);
    assert.strictEqual(flags.fix, true);
    assert.strictEqual(flags.depth, 'deep');
    assert.strictEqual(resolveCodeReviewWorkflow(flags), 'code-review-fix.md');
  });

  test('--files with several paths is still parsed alongside --fix (no regression)', () => {
    const flags = parseCodeReviewFlags(['2', '--files=src/foo.ts,src/bar.ts', '--fix']);
    assert.strictEqual(flags.fix, true);
    assert.strictEqual(flags.files, 'src/foo.ts,src/bar.ts');
  });

  test('combined: positional + --all + --depth + --files', () => {
    const flags = parseCodeReviewFlags(['3', '--all', '--depth=deep', '--files=a.ts']);
    assert.deepStrictEqual(flags, {
      fix: true,
      all: true,
      auto: false,
      depth: 'deep',
      files: 'a.ts',
    });
  });
});

// #6237 (#7878): a parse of the flags that failed once turned every flag off and the run reported success. The
// workflow no longer captures the flags in shell: `run start` parses them in one process. The cases of the empty
// capture, of JSON printed before a non-zero exit and of a warning on stderr go away with that capture.
describe('code-review workflow: a failed parse of the arguments stops the start block (#6237)', () => {
  const h = require('./helpers/code-review-run-cli.cjs');

  const startBlock = (args) => h.block('code-review.md', ['run start code-review'], { random: 'q7x2', arguments: args });

  test('#6237: arguments that cannot be parsed refuse with a visible error and start no run', { skip: h.BASH_SKIP }, (t) => {
    const { root } = h.project(t);
    const result = h.shell(`${startBlock('2 --depth')}\necho REACHED`, root);
    assert.notStrictEqual(result.exitCode, 0, result.stdout);
    assert.ok(!result.stdout.includes('REACHED'), 'nothing after the start may run');
    assert.match(result.stderr, /--depth/);
    assert.strictEqual(h.exists(root, '.planning/runs'), false);
  });

  test('#6237: a working parse continues and keeps the values', { skip: h.BASH_SKIP }, (t) => {
    const { root } = h.project(t);
    const result = h.shell(startBlock('2 --fix --all --files=a.ts'), root);
    assert.strictEqual(result.exitCode, 0, result.stderr);
    const { values } = JSON.parse(result.stdout);
    assert.deepStrictEqual(
      { fix: values.fix, all: values.all, auto: values.auto === true, depth: values.depth || '', files: values.files },
      { fix: true, all: true, auto: false, depth: '', files: 'a.ts' },
    );
  });
});

// #6235 / #6240: the command and the skill document `--files <list>` and
// `--depth <level>` with a space; the parser read only the `=` spellings and
// dropped the bare flag and its value silently, so a narrowed review ran at the
// fallback scope.
describe('parseCodeReviewFlags: the documented space-separated forms (#6235, #6240)', () => {
  const fc = require('fast-check');

  test('#6235: --files accepts a space before its value', () => {
    assert.strictEqual(parseCodeReviewFlags(['184', '--files', 'a.py,b.py']).files, 'a.py,b.py');
  });

  test('#6240: --depth accepts a space before its value', () => {
    assert.strictEqual(parseCodeReviewFlags(['184', '--depth', 'deep']).depth, 'deep');
  });

  test('#6235: the space and = spellings yield one IR', () => {
    assert.deepStrictEqual(
      parseCodeReviewFlags(['3', '--fix', '--depth', 'quick', '--files', 'a.ts,b.ts']),
      parseCodeReviewFlags(['3', '--fix', '--depth=quick', '--files=a.ts,b.ts']),
    );
  });

  test('#6235: a valueless --files at the end yields an empty scope', () => {
    assert.deepStrictEqual(parseCodeReviewFlags(['3', '--files']), DEFAULTS);
  });

  test('#6235: a flag-shaped next token is not consumed as the value', () => {
    const flags = parseCodeReviewFlags(['3', '--files', '--fix']);
    assert.strictEqual(flags.files, '');
    assert.strictEqual(flags.fix, true);
    const depth = parseCodeReviewFlags(['3', '--depth', '--all']);
    assert.strictEqual(depth.depth, '');
    assert.strictEqual(depth.all, true);
    assert.strictEqual(depth.fix, true);
  });

  test('#6235: the last --files wins across spellings', () => {
    assert.strictEqual(parseCodeReviewFlags(['--files=a', '--files', 'b']).files, 'b');
    assert.strictEqual(parseCodeReviewFlags(['--files', 'a', '--files=b']).files, 'b');
  });

  test('#6235: --fix --all --auto handling is unchanged around a space-form value', () => {
    assert.deepStrictEqual(
      parseCodeReviewFlags(['2', '--fix', '--files', 'a.py', '--all']),
      { fix: true, all: true, auto: false, depth: '', files: 'a.py' },
    );
  });

  test('#6235: a value token is consumed once and never read as a flag', () => {
    assert.deepStrictEqual(
      parseCodeReviewFlags(['--files', 'x', 'y']),
      { fix: false, all: false, auto: false, depth: '', files: 'x' },
    );
  });

  test('#6235: property: the space form equals the = form for any value not led by --', () => {
    fc.assert(
      fc.property(
        fc.string().filter((value) => value.length > 0 && !value.startsWith('--') && !value.includes('\0')),
        fc.constantFrom('--files', '--depth'),
        (value, flag) => {
          assert.deepStrictEqual(
            parseCodeReviewFlags(['7', flag, value]),
            parseCodeReviewFlags(['7', `${flag}=${value}`]),
          );
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe('resolveCodeReviewWorkflow', () => {
  test('fix:true → code-review-fix.md', () => {
    assert.strictEqual(
      resolveCodeReviewWorkflow({ fix: true, all: false, auto: false, depth: '', files: '' }),
      'code-review-fix.md',
    );
  });

  test('fix:false → code-review.md', () => {
    assert.strictEqual(
      resolveCodeReviewWorkflow({ fix: false, all: false, auto: false, depth: '', files: '' }),
      'code-review.md',
    );
  });
});

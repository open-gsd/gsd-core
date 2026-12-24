'use strict';

/**
 * #6533 (ADR-6178 D2, D5): the logical `quick` host. `gsd:quick-cell` markers at the quick call sites declare the
 * cells; scripts/gen-loop-host-contract.cjs checks each marker's region and exports QUICK_HOST_CONTRACT; the
 * hand-authored version table (gsd-core/bin/lib/quick-cell-versions.cjs) holds each cell's first version and gating
 * mode, and must name exactly the generated cells. The generator is driven on the shipped tree and on small
 * synthetic host trees, so each rule is shown to hold and to fail.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { copyScriptWithDeps } = require('./helpers/copy-script-fixture.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const generator = require('../scripts/gen-loop-host-contract.cjs');
const { QUICK_CELL_VERSIONS } = require('../gsd-core/bin/lib/quick-cell-versions.cjs');
const { QUICK_HOST_CONTRACT } = require('../gsd-core/bin/lib/loop-host-contract.cjs');

const ROOT = path.join(__dirname, '..');
const WORKFLOWS = path.join(ROOT, 'gsd-core', 'workflows');
const REFERENCE = path.join(ROOT, 'gsd-core', 'references', 'loop-hook-dispatch.md');
const cellKey = (c) => [c.host, c.point, c.kind, c.into || '', c.mode].join(' ');

const EXECUTE_POST_CELLS = [
  { host: 'quick', point: 'execute:post', kind: 'step', into: null, mode: 'always', since: '1.26.0' },
  { host: 'quick', point: 'execute:post', kind: 'gate', into: null, mode: 'always', since: '1.26.0' },
];
const MARKER = '<!-- gsd:quick-cell host=quick point=execute:post kinds=step,gate mode=always -->';
const CALL = 'QUICK_EXECUTE_POST_JSON=$(gsd_run loop render-hooks execute:post --context quick --quick "${quick_id}" --quick-modes "$QUICK_MODES" --raw)';
const DISPATCH = 'Dispatch every `kind == "step"` hook and evaluate every `kind == "gate"` hook per @gsd-core/references/loop-hook-dispatch.md.';

/** A quick host tree with one quick.md (and optional step files), for the generator's quick-host scan. */
function hostTree(t, quickMd, steps = {}) {
  const dir = createTempDir('gsd-6533-host-');
  t.after(() => cleanup(dir));
  fs.writeFileSync(path.join(dir, 'quick.md'), quickMd);
  for (const [rel, text] of Object.entries(steps)) {
    fs.mkdirSync(path.dirname(path.join(dir, 'quick', rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, 'quick', rel), text);
  }
  return dir;
}

const build = (dir, versions = EXECUTE_POST_CELLS) => generator.buildQuickHostContract(dir, { versions });
const fenced = (...lines) => ['```bash', ...lines, '```'].join('\n');

describe('#6533 the version table and the generated quick host contract', () => {
  test('every table entry is a quick-host cell with a semver first version and a gating mode', () => {
    assert.ok(QUICK_CELL_VERSIONS.length > 0);
    for (const cell of QUICK_CELL_VERSIONS) {
      assert.match(cell.since, /^\d+\.\d+\.\d+$/, cellKey(cell));
      assert.ok(['always', 'discuss', 'validate'].includes(cell.mode), cellKey(cell));
      assert.equal(cell.into === null, cell.kind !== 'contribution', cellKey(cell));
    }
  });

  test('parity: the table names exactly the cells the committed contract declares', () => {
    const contractCells = QUICK_HOST_CONTRACT.flatMap((h) => h.cells.map((c) => ({ host: h.host, ...c })));
    assert.deepEqual(contractCells.map(cellKey).sort(), QUICK_CELL_VERSIONS.map(cellKey).sort());
  });

  test('increment 1 declares the /gsd-quick plan:pre and execute:post cells', () => {
    const quick = QUICK_HOST_CONTRACT.find((h) => h.host === 'quick');
    assert.deepEqual(quick.cells.map((c) => `${c.point} ${c.kind}${c.into ? ` into ${c.into}` : ''} ${c.mode} ${c.file}`).sort(), [
      'execute:post gate always quick.md',
      'execute:post step always quick.md',
      'plan:pre contribution into planner always quick.md',
      'plan:pre gate always quick.md',
      'plan:pre step always quick.md',
    ]);
  });

  test('the committed contract is what the generator builds from the shipped workflows', () => {
    assert.deepEqual(generator.buildQuickHostContract(), QUICK_HOST_CONTRACT);
  });

  test('the quick matrix region of loop-hook-dispatch.md is the generated one, and a hand edit inside it is caught', () => {
    const text = fs.readFileSync(REFERENCE, 'utf8');
    assert.equal(generator.syncQuickMatrixRegion(text, QUICK_HOST_CONTRACT, QUICK_CELL_VERSIONS), text);
    const start = text.indexOf(generator.QUICK_MATRIX_START);
    assert.ok(start !== -1);
    const edited = text.slice(0, start) + text.slice(start).replace('1.26.0', '1.25.0');
    assert.notEqual(generator.syncQuickMatrixRegion(edited, QUICK_HOST_CONTRACT, QUICK_CELL_VERSIONS), edited);
  });
});

describe('#6533 a gsd:quick-cell region (ADR-6178 D5)', () => {
  test('control: a marker, its --context quick call and dispatch text for each kind yield the cells', (t) => {
    const dir = hostTree(t, [MARKER, fenced(CALL), DISPATCH, ''].join('\n'));
    assert.deepEqual(build(dir), [{ host: 'quick', cells: [
      { point: 'execute:post', kind: 'step', into: null, mode: 'always', file: 'quick.md' },
      { point: 'execute:post', kind: 'gate', into: null, mode: 'always', file: 'quick.md' },
    ] }]);
  });

  test('a # line inside a code fence does not end the region; the same line outside a fence does', (t) => {
    const inFence = hostTree(t, [MARKER, fenced('# a shell comment, not a heading', CALL), DISPATCH, ''].join('\n'));
    assert.equal(build(inFence)[0].cells.length, 2);
    const outside = hostTree(t, [MARKER, '# A heading', fenced(CALL), DISPATCH, ''].join('\n'));
    assert.throws(() => build(outside));
  });

  test('property: a fenced block anywhere in a region never changes its cells, with LF and CRLF', (t) => {
    const parts = [MARKER, fenced(CALL), DISPATCH, 'Prose after it.'];
    const dir = hostTree(t, parts.join('\n'));
    const cells = build(dir);
    // Lines that would end the region, or open another one, if they stood outside the block.
    const hostile = fc.constantFrom('# a heading', '## Step 7: next', '<step name="next">', '</step>', '<!-- gsd:section id="x" -->', '<!-- /gsd:section -->', MARKER, MARKER.replace('host=quick', 'host=fast'), '```', '~~~', '');
    fc.assert(fc.property(
      fc.array(fc.oneof(hostile, fc.string().map((s) => s.replace(/[\r\n]/g, ' ').replace(/[`~]/g, '')).filter((s) => !s.includes('render-hooks'))), { maxLength: 6 }),
      fc.integer({ min: 1, max: parts.length }),
      fc.constantFrom('````', '~~~~'),
      fc.constantFrom('\n', '\r\n'),
      (inner, at, fence, eol) => {
        const text = [...parts.slice(0, at), fence, ...inner, fence, ...parts.slice(at), ''].join('\n');
        fs.writeFileSync(path.join(dir, 'quick.md'), splitLines(text).join(eol));
        assert.deepEqual(build(dir), cells);
      },
    ));
  });

  test('a section end before the dispatch text, or a missing kind, fails', (t) => {
    assert.throws(() => build(hostTree(t, [MARKER, fenced(CALL), '<!-- /gsd:section -->', DISPATCH, ''].join('\n'))));
    assert.throws(() => build(hostTree(t, [MARKER, fenced(CALL), 'Dispatch every `kind == "step"` hook.', ''].join('\n'))));
  });

  test('a legacy call next to the quick call ends the region before the legacy dispatch text', (t) => {
    const legacy = 'LEGACY_JSON=$(gsd_run loop render-hooks execute:post --context quick-legacy --raw)';
    assert.throws(() => build(hostTree(t, [MARKER, fenced(CALL), fenced(legacy), DISPATCH, ''].join('\n'))));
  });

  test('the region needs a --context quick call for its point, matched as a whole token', (t) => {
    const legacyOnly = CALL.replace('--context quick ', '--context quick-legacy ').replace(/ --quick "[^"]*" --quick-modes "[^"]*"/, '');
    assert.throws(() => build(hostTree(t, [MARKER, fenced(legacyOnly), DISPATCH, ''].join('\n'))));
    assert.throws(() => build(hostTree(t, [MARKER, fenced(CALL.replace('execute:post', 'plan:pre')), DISPATCH, ''].join('\n'))));
  });

  test('a quick dispatch call outside every region fails', (t) => {
    assert.throws(() => build(hostTree(t, [MARKER, fenced(CALL), DISPATCH, '', fenced(CALL.replace('QUICK_EXECUTE_POST_JSON', 'AGAIN')), DISPATCH, ''].join('\n'))));
  });

  test('every --context in a quick host file is a literal quick, quick-legacy or quick-batch-legacy', (t) => {
    const body = [MARKER, fenced(CALL), DISPATCH, ''].join('\n');
    for (const call of [
      'X=$(gsd_run loop render-hooks plan:pre --raw)',
      'X=$(gsd_run loop render-hooks plan:pre --context "$LEGACY_CONTEXT" --raw)',
      'X=$(gsd_run loop render-hooks plan:pre --context phase --raw)',
    ]) {
      assert.throws(() => build(hostTree(t, `${body}\n---\n\n${fenced(call)}\n`)), call);
    }
    assert.equal(build(hostTree(t, `${body}\n---\n\n${fenced('X=$(gsd_run loop render-hooks plan:pre --context quick-legacy --raw)')}\n`))[0].cells.length, 2);
  });

  test('a malformed marker fails: unknown host, point, kind or target, contribution beside another kind, into on a step marker, none on a contribution marker', (t) => {
    const markers = [
      MARKER.replace('host=quick', 'host=fast'),
      MARKER.replace('point=execute:post', 'point=execute:later'),
      MARKER.replace('kinds=step,gate', 'kinds=step,hook'),
      MARKER.replace('kinds=step,gate', 'kinds=step,contribution into=planner'),
      MARKER.replace('kinds=step,gate', 'kinds=step,gate into=planner'),
      MARKER.replace('kinds=step,gate', 'kinds=contribution'),
      MARKER.replace('kinds=step,gate', 'kinds=contribution into=nobody'),
      MARKER.replace(' mode=always', ''),
    ];
    for (const marker of markers) assert.throws(() => build(hostTree(t, [marker, fenced(CALL), DISPATCH, ''].join('\n'))), marker);
  });

  test('the marker mode must match the table, and the marker must sit in the file its mode names', (t) => {
    assert.throws(() => build(hostTree(t, [MARKER.replace('mode=always', 'mode=validate'), fenced(CALL), DISPATCH, ''].join('\n'))));
    const validateCells = EXECUTE_POST_CELLS.map((c) => ({ ...c, mode: 'validate' }));
    const marker = MARKER.replace('mode=always', 'mode=validate');
    assert.throws(() => build(hostTree(t, [marker, fenced(CALL), DISPATCH, ''].join('\n')), validateCells));
    const placed = hostTree(t, '# Quick\n', { 'steps/quick-verification.md': [marker, fenced(CALL), DISPATCH, ''].join('\n') });
    assert.deepEqual(build(placed, validateCells)[0].cells.map((c) => c.file), ['quick/steps/quick-verification.md', 'quick/steps/quick-verification.md']);
  });

  test('a marker for a cell the table lacks fails', (t) => {
    assert.throws(() => build(hostTree(t, [MARKER, fenced(CALL), DISPATCH, ''].join('\n')), EXECUTE_POST_CELLS.slice(0, 1)));
  });
});

describe('#6533 the generator command writes both generated files or neither', () => {
  const SCRIPT = 'scripts/gen-loop-host-contract.cjs';
  const CONTRACT_REL = path.join('gsd-core', 'bin', 'lib', 'loop-host-contract.cjs');
  const REFERENCE_REL = path.join('gsd-core', 'references', 'loop-hook-dispatch.md');
  const QUICK_REL = path.join('gsd-core', 'workflows', 'quick.md');
  const STALE = '// stale\n';

  /** A copy of the generator with its inputs, a stale contract, and `edit` applied to one input. */
  function generatorTree(t, rel, edit) {
    const root = createTempDir('gsd-6533-generator-');
    t.after(() => cleanup(root));
    const script = copyScriptWithDeps(ROOT, root, SCRIPT);
    fs.cpSync(WORKFLOWS, path.join(root, 'gsd-core', 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(root, 'gsd-core', 'references'), { recursive: true });
    fs.copyFileSync(REFERENCE, path.join(root, REFERENCE_REL));
    fs.writeFileSync(path.join(root, CONTRACT_REL), STALE);
    if (rel) {
      const before = fs.readFileSync(path.join(root, rel), 'utf8');
      const after = edit(before);
      assert.notEqual(after, before, `the edit must change ${rel}`);
      fs.writeFileSync(path.join(root, rel), after);
    }
    const run = (...args) => requireExited(runNode([script, ...args], { cwd: root }), `${SCRIPT} ${args.join(' ')}`);
    return { run, read: (file) => fs.readFileSync(path.join(root, file), 'utf8') };
  }
  const reported = (r, label) => {
    assert.equal(r.exitCode, 1, label);
    assert.doesNotMatch(r.stderr, /^\s+at /m, `${label}: a reported failure, not an uncaught stack`);
  };

  test('control: --write replaces a stale contract and a stale matrix, and --check then passes', (t) => {
    const tree = generatorTree(t, REFERENCE_REL, (text) => text.replace('| 1.26.0 |', '| 1.25.0 |'));
    assert.equal(tree.run('--check').exitCode, 1);
    assert.equal(tree.run('--write').exitCode, 0);
    assert.equal(tree.read(REFERENCE_REL), fs.readFileSync(REFERENCE, 'utf8'));
    assert.equal(tree.run('--check').exitCode, 0);
  });

  test('a bad quick-cell marker is a reported failure in every mode, and --write leaves the contract as it was', (t) => {
    const tree = generatorTree(t, QUICK_REL, (text) => text.replace('kinds=step,gate', 'kinds=step,hook'));
    for (const args of [['--check'], ['--write'], []]) reported(tree.run(...args), args.join(' ') || 'print');
    assert.equal(tree.read(CONTRACT_REL), STALE);
  });

  test('a reference without its matrix markers is a reported failure, and --write leaves the contract as it was', (t) => {
    const tree = generatorTree(t, REFERENCE_REL, (text) => text.replace(generator.QUICK_MATRIX_END, ''));
    for (const flag of ['--check', '--write']) reported(tree.run(flag), flag);
    assert.equal(tree.read(CONTRACT_REL), STALE);
  });
});

describe('#6533 the legacy auxiliary host scans only --context quick-legacy calls outside quick-cell regions (ADR-6178 D5)', () => {
  function workflowsCopy(t) {
    const dir = createTempDir('gsd-6533-workflows-');
    t.after(() => cleanup(dir));
    fs.cpSync(WORKFLOWS, dir, { recursive: true });
    return dir;
  }

  test('control: the shipped workflows build', (t) => {
    assert.doesNotThrow(() => generator.buildContract(workflowsCopy(t)));
  });

  test('removing the --context quick-legacy plan:pre dispatch fails while the --context quick one stays', (t) => {
    const dir = workflowsCopy(t);
    const file = path.join(dir, 'quick.md');
    const lines = splitLines(fs.readFileSync(file, 'utf8'));
    const legacy = lines.findIndex((l) => /loop render-hooks plan:pre .*--context quick-legacy/.test(l));
    assert.ok(legacy !== -1, 'the legacy plan:pre call carries --context quick-legacy');
    assert.ok(lines.some((l) => /loop render-hooks plan:pre .*--context quick(?=\s)/.test(l)), 'the annotated plan:pre call stays');
    lines.splice(legacy, 1);
    fs.writeFileSync(file, lines.join('\n'));
    assert.throws(() => generator.buildContract(dir), /quick\.md/);
  });

  test('removing the legacy plan:pre dispatch text fails while the call and the annotated planner line stay', (t) => {
    const dir = workflowsCopy(t);
    const file = path.join(dir, 'quick.md');
    const lines = splitLines(fs.readFileSync(file, 'utf8'));
    const legacyText = (l) => l.startsWith('**Contribution dispatch (#3778):**') || l.startsWith('{For each active entry in `PLAN_PRE_HOOKS_JSON`');
    assert.equal(lines.filter(legacyText).length, 2, 'the legacy dispatch paragraph and planner prompt line');
    assert.ok(lines.some((l) => /^\{If `QUICK_PLAN_PRE_JSON` has an active entry/.test(l)), 'the annotated planner line stays');
    assert.ok(lines.some((l) => /loop render-hooks plan:pre .*--context quick-legacy/.test(l)), 'the legacy call stays');
    fs.writeFileSync(file, lines.filter((l) => !legacyText(l)).join('\n'));
    assert.throws(() => generator.buildContract(dir), /quick\.md/);
  });
});

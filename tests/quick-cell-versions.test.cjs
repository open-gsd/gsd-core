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
const { compareSemverCore } = require('../gsd-core/bin/lib/semver-compare.cjs');
const { git, resolveAttributionBase } = require('./helpers/emitted-runtime.cjs');

const ROOT = path.join(__dirname, '..');
const WORKFLOWS = path.join(ROOT, 'gsd-core', 'workflows');
const REFERENCE = path.join(ROOT, 'gsd-core', 'references', 'loop-hook-dispatch.md');
const cellKey = (c) => [c.host, c.point, c.kind, c.into || '', c.mode].join(' ');

/** The first version of the shipped cells: only the table names it, so a release that passes it by is one edit. */
const SINCE = QUICK_CELL_VERSIONS[0].since;

const EXECUTE_POST_CELLS = [
  { host: 'quick', point: 'execute:post', kind: 'step', into: null, mode: 'always', since: SINCE },
  { host: 'quick', point: 'execute:post', kind: 'gate', into: null, mode: 'always', since: SINCE },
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
/** Asserts that the tree breaks exactly the rules `codes` name, in file order. */
function assertProblems(dir, codes, { versions, label } = {}) {
  let problems = null;
  try {
    build(dir, versions);
  } catch (err) {
    if (!Array.isArray(err.problems)) throw err;
    problems = err.problems.map((p) => p.code);
  }
  assert.deepEqual(problems, codes, label);
}
const PROBLEM = generator.QUICK_HOST_PROBLEM;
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

  test('the /gsd-quick cells are the ADR-6178 D2 matrix: discuss:* with --discuss, verify:* with --validate, the others always', () => {
    const quick = QUICK_HOST_CONTRACT.find((h) => h.host === 'quick');
    assert.deepEqual(quick.cells.map((c) => `${c.point} ${c.kind}${c.into ? ` into ${c.into}` : ''} ${c.mode} ${c.file}`).sort(), [
      'discuss:post gate discuss quick/steps/discussion-phase.md',
      'discuss:post step discuss quick/steps/discussion-phase.md',
      'discuss:pre contribution into orchestrator discuss quick/steps/discussion-phase.md',
      'discuss:pre gate discuss quick/steps/discussion-phase.md',
      'discuss:pre step discuss quick/steps/discussion-phase.md',
      'execute:post gate always quick.md',
      'execute:post step always quick.md',
      'plan:pre contribution into planner always quick.md',
      'plan:pre gate always quick.md',
      'plan:pre step always quick.md',
      'verify:post gate validate quick/steps/quick-verification.md',
      'verify:post step validate quick/steps/quick-verification.md',
      'verify:pre contribution into orchestrator validate quick/steps/quick-verification.md',
      'verify:pre gate validate quick/steps/quick-verification.md',
      'verify:pre step validate quick/steps/quick-verification.md',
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
    const edited = text.slice(0, start) + text.slice(start).replace(SINCE, '0.0.1');
    assert.notEqual(generator.syncQuickMatrixRegion(edited, QUICK_HOST_CONTRACT, QUICK_CELL_VERSIONS), edited);
  });
});

/** The cells of `cells` that `released` lacks and whose first version is not above `releasedVersion`. */
const alreadyReleased = (cells, released, releasedVersion) => cells
  .filter((c) => !released.some((r) => cellKey(r) === cellKey(c)) && compareSemverCore(c.since, releasedVersion) <= 0)
  .map((c) => `${cellKey(c)}: ${c.since}`);

// An older host ignores `executionContexts` and runs a quick-only hook in its phase loop, so a cell that names a
// version already published lets a manifest onto a host without it (ADR-6178 D1).
describe('#6533 a new cell names a version that is not out yet', () => {
  test('control: only a new cell at or below the released version is reported', () => {
    const cell = (point, since) => ({ host: 'quick', point, kind: 'step', into: null, mode: 'always', since });
    const released = [cell('plan:pre', '1.26.0')];
    assert.deepEqual(alreadyReleased([...released, cell('execute:post', '1.28.0')], released, '1.27.0'), []);
    for (const since of ['1.27.0', '1.26.0', '1.9.0']) {
      assert.equal(alreadyReleased([...released, cell('execute:post', since)], released, '1.27.0').length, 1, since);
    }
  });

  test('each cell this branch adds is above the package.json version of its base', (t) => {
    const base = resolveAttributionBase(process.env, { cwd: ROOT });
    if (!base) return t.skip('no base ref resolvable; set GSD_EMITTED_BASE=<ref|sha> to run this check elsewhere');
    const VERSIONS_REL = 'gsd-core/bin/lib/quick-cell-versions.cjs';
    const show = (rel) => git(['show', `${base.sha}:${rel}`], { cwd: ROOT });
    let released = [];
    if (git(['ls-tree', '--name-only', base.sha, '--', VERSIONS_REL], { cwd: ROOT }).trim() !== '') {
      const dir = createTempDir('gsd-6533-base-');
      t.after(() => cleanup(dir));
      const file = path.join(dir, 'versions.cjs');
      fs.writeFileSync(file, show(VERSIONS_REL));
      released = require(file).QUICK_CELL_VERSIONS;
    }
    assert.deepEqual(alreadyReleased(QUICK_CELL_VERSIONS, released, JSON.parse(show('package.json')).version), []);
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
    assertProblems(outside, [PROBLEM.NO_CALL, PROBLEM.OUTSIDE_REGION]);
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
    assertProblems(hostTree(t, [MARKER, fenced(CALL), '<!-- /gsd:section -->', DISPATCH, ''].join('\n')), [PROBLEM.NOT_DISPATCHED, PROBLEM.NOT_DISPATCHED]);
    assertProblems(hostTree(t, [MARKER, fenced(CALL), 'Dispatch every `kind == "step"` hook.', ''].join('\n')), [PROBLEM.NOT_DISPATCHED]);
  });

  test('a legacy call next to the quick call ends the region before the legacy dispatch text', (t) => {
    const legacy = 'LEGACY_JSON=$(gsd_run loop render-hooks execute:post --context quick-legacy --raw)';
    assertProblems(hostTree(t, [MARKER, fenced(CALL), fenced(legacy), DISPATCH, ''].join('\n')), [PROBLEM.NOT_DISPATCHED, PROBLEM.NOT_DISPATCHED]);
  });

  test('the region needs a --context quick call for its point, matched as a whole token', (t) => {
    const legacyOnly = CALL.replace('--context quick ', '--context quick-legacy ').replace(/ --quick "[^"]*" --quick-modes "[^"]*"/, '');
    assertProblems(hostTree(t, [MARKER, fenced(legacyOnly), DISPATCH, ''].join('\n')), [PROBLEM.CALL_CONTEXT]);
    assertProblems(hostTree(t, [MARKER, fenced(CALL.replace('execute:post', 'plan:pre')), DISPATCH, ''].join('\n')), [PROBLEM.CALL_POINT]);
  });

  test('a quick dispatch call outside every region fails', (t) => {
    assertProblems(hostTree(t, [MARKER, fenced(CALL), DISPATCH, '', fenced(CALL.replace('QUICK_EXECUTE_POST_JSON', 'AGAIN')), DISPATCH, ''].join('\n')), [PROBLEM.OUTSIDE_REGION]);
  });

  test('every --context in a quick host file is a literal quick, quick-legacy or quick-batch-legacy', (t) => {
    const body = [MARKER, fenced(CALL), DISPATCH, ''].join('\n');
    for (const call of [
      'X=$(gsd_run loop render-hooks plan:pre --raw)',
      'X=$(gsd_run loop render-hooks plan:pre --context "$LEGACY_CONTEXT" --raw)',
      'X=$(gsd_run loop render-hooks plan:pre --context phase --raw)',
    ]) {
      assertProblems(hostTree(t, `${body}\n---\n\n${fenced(call)}\n`), [PROBLEM.CONTEXT], { label: call });
    }
    assert.equal(build(hostTree(t, `${body}\n---\n\n${fenced('X=$(gsd_run loop render-hooks plan:pre --context quick-legacy --raw)')}\n`))[0].cells.length, 2);
  });

  test('a malformed marker fails: unknown host, point, kind or target, contribution beside another kind, into on a step marker, none on a contribution marker', (t) => {
    const markers = [
      [MARKER.replace('host=quick', 'host=fast'), PROBLEM.HOST],
      [MARKER.replace('point=execute:post', 'point=execute:later'), PROBLEM.POINT],
      [MARKER.replace('kinds=step,gate', 'kinds=step,hook'), PROBLEM.KINDS],
      [MARKER.replace('kinds=step,gate', 'kinds=step,step'), PROBLEM.KINDS],
      [MARKER.replace('kinds=step,gate', 'kinds=step,contribution into=planner'), PROBLEM.CONTRIBUTION_MIXED],
      [MARKER.replace('kinds=step,gate', 'kinds=step,gate into=planner'), PROBLEM.INTO_UNEXPECTED],
      [MARKER.replace('kinds=step,gate', 'kinds=contribution'), PROBLEM.INTO_MISSING],
      [MARKER.replace('kinds=step,gate', 'kinds=contribution into=nobody'), PROBLEM.INTO_MISSING],
      [MARKER.replace(' mode=always', ''), PROBLEM.MODE],
      [MARKER.replace(' mode=always', ' mode'), PROBLEM.ATTRIBUTE],
      [MARKER.replace(' mode=always', ' mode=always when=now'), PROBLEM.ATTRIBUTE],
      [MARKER.replace(' mode=always', ' mode=always mode=always'), PROBLEM.ATTRIBUTE],
    ];
    for (const [marker, code] of markers) assertProblems(hostTree(t, [marker, fenced(CALL), DISPATCH, ''].join('\n')), [code], { label: marker });
  });

  test('the marker mode must match the table, and the marker must sit in the file its mode names', (t) => {
    assertProblems(hostTree(t, [MARKER.replace('mode=always', 'mode=validate'), fenced(CALL), DISPATCH, ''].join('\n')), [PROBLEM.MODE_MISMATCH, PROBLEM.MODE_MISMATCH]);
    const validateCells = EXECUTE_POST_CELLS.map((c) => ({ ...c, mode: 'validate' }));
    const marker = MARKER.replace('mode=always', 'mode=validate');
    assertProblems(hostTree(t, [marker, fenced(CALL), DISPATCH, ''].join('\n')), [PROBLEM.WRONG_FILE, PROBLEM.WRONG_FILE], { versions: validateCells });
    const placed = hostTree(t, '# Quick\n', { 'steps/quick-verification.md': [marker, fenced(CALL), DISPATCH, ''].join('\n') });
    assert.deepEqual(build(placed, validateCells)[0].cells.map((c) => c.file), ['quick/steps/quick-verification.md', 'quick/steps/quick-verification.md']);
  });

  test('a marker for a cell the table lacks fails', (t) => {
    assertProblems(hostTree(t, [MARKER, fenced(CALL), DISPATCH, ''].join('\n')), [PROBLEM.NO_VERSION], { versions: EXECUTE_POST_CELLS.slice(0, 1) });
  });

  test('a cell declared twice, and a host without its file, fail', (t) => {
    const block = [MARKER, fenced(CALL), DISPATCH, ''].join('\n');
    assertProblems(hostTree(t, `${block}\n${block}`), [PROBLEM.DUPLICATE, PROBLEM.DUPLICATE]);
    const empty = createTempDir('gsd-6533-host-');
    t.after(() => cleanup(empty));
    assertProblems(empty, [PROBLEM.UNREADABLE]);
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
    const tree = generatorTree(t, REFERENCE_REL, (text) => text.replace(`| ${SINCE} |`, '| 0.0.1 |'));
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

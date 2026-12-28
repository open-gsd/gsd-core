'use strict';

/**
 * gsd-quick-batch-modes.test.cjs — #6532: a quick-batch stores its modes at
 * `quick-batch create` (`options.modes`) and every `init.quick-batch --resume`
 * uses them (items 1-6 and their acceptance criteria; item 7, the completion
 * condition, is not part of this change and is not covered here).
 *
 * The verbs run in-process through `runGsdTools`, and the mode rules are
 * checked directly as properties. The shipped workflow bash blocks, run by a
 * real bash, are in tests/gsd-quick-batch-modes.process.test.cjs; the step
 * files' mode gates are the `quick-batch-mode-gates` text contract.
 *
 * Named `gsd-quick-batch-*`: the `quick-batch*` production-module buckets of
 * `scripts/lint-test-file-count.cjs` are at their 2-file cap.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const {
  writeTasks,
  batchesDir,
  manifestPath,
  readManifest,
  create,
  createOk,
} = require('./helpers/quick-batch-modes.cjs');
const quickBatch = require('../gsd-core/bin/lib/quick-batch.cjs');
const { parseMarkdownTable } = require('../gsd-core/bin/lib/markdown-table.cjs');
const { stripFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');
const { collectSections, tokenizeHeadings } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

// ─── helpers ──────────────────────────────────────────────────────────────

/** The typed `--json-errors` payload of a failed call. */
function errorPayload(r) {
  assert.equal(r.success, false, 'the call must fail');
  const line = r.error.split('\n').find((l) => l.startsWith('{'));
  assert.ok(line, `no JSON error payload on stderr: ${r.error}`);
  return JSON.parse(line);
}

function initQuickBatch(dir, extra) {
  return runGsdTools(['--json-errors', 'query', 'init.quick-batch', ...extra], dir);
}

function initOk(dir, extra) {
  const r = initQuickBatch(dir, extra);
  assert.ok(r.success, `init.quick-batch failed: ${r.error}`);
  return JSON.parse(r.output);
}

/** Hand-edit `BATCH.json` (a user's edit, not a writer). */
function editManifest(dir, batchId, mutate) {
  const m = readManifest(dir, batchId);
  mutate(m);
  fs.writeFileSync(manifestPath(dir, batchId), JSON.stringify(m, null, 2) + '\n');
}

/** Every path under `.planning/`, with each file's bytes, so a row can show that nothing was written. */
function planningSnapshot(dir) {
  const root = path.join(dir, '.planning');
  const entries = [];
  for (const rel of fs.readdirSync(root, { recursive: true }).map(String).sort()) {
    const abs = path.join(root, rel);
    entries.push([rel, fs.statSync(abs).isFile() ? fs.readFileSync(abs).toString('base64') : 'dir']);
  }
  return entries;
}

// ─── Item 1: create stores options.modes ─────────────────────────────────────

describe('#6532 item 1: quick-batch create stores options.modes', () => {
  for (const modes of [[], ['research'], ['validate'], ['research', 'validate']]) {
    test(`create persists options.modes ${JSON.stringify(modes)}`, (t) => {
      const dir = createTempProject('gsd-6532-create-');
      t.after(() => cleanup(dir));
      const batchId = createOk(dir, JSON.stringify({ modes }));
      assert.deepEqual(readManifest(dir, batchId).options, { modes });
    });
  }

  test('other options keys round-trip verbatim and are not interpreted', (t) => {
    const dir = createTempProject('gsd-6532-other-keys-');
    t.after(() => cleanup(dir));
    const options = { modes: [], validate: true, research: ['x'], note: { nested: 1 } };
    const batchId = createOk(dir, JSON.stringify(options));
    assert.deepEqual(readManifest(dir, batchId).options, options);
    // A mode-like key beside `modes` changes nothing: the stored set is `modes`.
    const init = initOk(dir, ['--resume', batchId]);
    assert.deepEqual(init.modes, []);
    assert.deepEqual(init.section_manifest.included, []);
  });
});

// ─── Item 2: invalid values ──────────────────────────────────────────────────

const INVALID_MODES = [
  ['a string', '"validate"'],
  ['null', 'null'],
  ['an object', '{}'],
  ['a number', '1'],
  ['an unknown string', '["bogus"]'],
  ['a non-string entry', '[1]'],
  ['a nested array', '[["validate"]]'],
  ['a duplicate', '["validate","validate"]'],
  ['the wrong order', '["validate","research"]'],
  ['a padded string', '[" validate"]'],
  ['an empty string', '[""]'],
  ['a different case', '["Validate"]'],
  ['a shell payload', '["$(touch pwned)"]'],
];

describe('#6532 item 2: create refuses an invalid options.modes and creates nothing', () => {
  for (const [label, value] of INVALID_MODES) {
    test(`refuses ${label}`, (t) => {
      const dir = createTempProject('gsd-6532-invalid-');
      t.after(() => cleanup(dir));
      const r = create(dir, `{"modes":${value},"note":"kept"}`);
      const payload = errorPayload(r);
      assert.equal(payload.reason, 'usage');
      assert.equal(payload.field, 'options.modes');
      assert.equal(fs.existsSync(batchesDir(dir)), false, 'no batch may be written');
      assert.equal(fs.existsSync(path.join(dir, 'pwned')), false, 'no value is executed');
    });
  }

  test('a create without --options stores no modes (unknown, today\'s behavior)', (t) => {
    const dir = createTempProject('gsd-6532-no-options-');
    t.after(() => cleanup(dir));
    const batchId = createOk(dir, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(readManifest(dir, batchId).options, 'modes'), false);
  });
});

// ─── A non-object options value ─────────────────────────────────────────────

const NON_OBJECT_OPTIONS = [
  ['an array', '[1]', [1]],
  ['a string', '"x"', 'x'],
  ['a number', '5', 5],
  ['a boolean', 'true', true],
];

describe('create refuses an options value that is not a JSON object and writes nothing', () => {
  for (const [label, raw] of NON_OBJECT_OPTIONS) {
    test(`quick-batch create --options ${raw} (${label}) fails, with no batch and no quick id allocated`, (t) => {
      const dir = createTempProject('gsd-6532-options-shape-');
      t.after(() => cleanup(dir));
      const tasks = writeTasks(dir);
      const before = planningSnapshot(dir);
      // The refusal comes from the router (#6655) or from createBatch: a usage error either way,
      // with a field only from createBatch, so the field is not asserted here.
      const r = runGsdTools(['--json-errors', 'quick-batch', 'create', '--file', tasks, '--options', raw, '--raw'], dir);
      assert.equal(errorPayload(r).reason, 'usage');
      assert.equal(r.exitCode, 1);
      assert.equal(fs.existsSync(batchesDir(dir)), false, 'no batch directory');
      assert.deepEqual(planningSnapshot(dir), before, 'nothing under .planning/ changed');
    });
  }

  test('createBatch itself refuses a non-object batchOptions, naming options, before any write', (t) => {
    const dir = createTempProject('gsd-6532-options-direct-');
    t.after(() => cleanup(dir));
    const before = planningSnapshot(dir);
    // A programmatic caller can also pass a class instance, which does not serialize to the object it holds.
    for (const value of [...NON_OBJECT_OPTIONS.map(([, , v]) => v), new Date(0), new Map([['modes', []]])]) {
      const r = quickBatch.createBatch(stubProjectContext(dir), [{ description: 'a' }], { batchOptions: value });
      assert.equal(r.ok, false, String(value));
      assert.equal(r.field, 'options');
    }
    assert.deepEqual(planningSnapshot(dir), before);
  });

  test('createBatch judges options by what BATCH.json would hold, so a toJSON or an unserializable value cannot slip through', (t) => {
    const dir = createTempProject('gsd-6532-options-tojson-');
    t.after(() => cleanup(dir));
    const before = planningSnapshot(dir);
    for (const [value, field] of [
      [{ toJSON: () => [1] }, 'options'],
      [{ note: 1n }, 'options'],
      [{ modes: Object.assign(['validate'], { toJSON: () => 'x' }) }, 'options.modes'],
    ]) {
      const r = quickBatch.createBatch(stubProjectContext(dir), [{ description: 'a' }], { batchOptions: value });
      assert.equal(r.ok, false);
      assert.equal(r.field, field);
    }
    assert.deepEqual(planningSnapshot(dir), before);

    // What is written is what was judged: a value JSON drops (undefined) is not kept, and the batch loads.
    const r = quickBatch.createBatch(stubProjectContext(dir), [{ description: 'a' }], { batchOptions: { note: 'x', gone: undefined } });
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(r.value.manifest.options, { note: 'x' });
    assert.equal(quickBatch.loadBatch(stubProjectContext(dir), r.value.batchId).ok, true);
  });

  test('createBatch still stores no options (undefined or null) as {}, and a prototype-less object as itself', (t) => {
    const dir = createTempProject('gsd-6532-options-null-');
    t.after(() => cleanup(dir));
    for (const value of [undefined, null]) {
      const r = quickBatch.createBatch(stubProjectContext(dir), [{ description: 'a' }], { batchOptions: value });
      assert.equal(r.ok, true, r.reason);
      assert.deepEqual(readManifest(dir, r.value.batchId).options, {});
    }
    const bare = Object.assign(Object.create(null), { note: 'x' });
    const r = quickBatch.createBatch(stubProjectContext(dir), [{ description: 'a' }], { batchOptions: bare });
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(readManifest(dir, r.value.batchId).options, { note: 'x' });
  });
});

describe('#6532 item 2: a loaded batch with an invalid options.modes fails closed', () => {
  for (const [label, value] of INVALID_MODES) {
    test(`a hand-edited ${label} fails resume, update, complete and init --resume, naming the field, nothing written`, (t) => {
      const dir = createTempProject('gsd-6532-corrupt-');
      t.after(() => cleanup(dir));
      const batchId = createOk(dir, '{"modes":["validate"]}');
      const quickId = readManifest(dir, batchId).items[0].quick_id;
      editManifest(dir, batchId, (m) => { m.options.modes = JSON.parse(value); });
      const before = fs.readFileSync(manifestPath(dir, batchId));
      const planningBefore = planningSnapshot(dir);

      const resume = errorPayload(runGsdTools(['--json-errors', 'quick-batch', 'resume', '--batch', batchId], dir));
      assert.equal(resume.field, 'options.modes');
      const update = errorPayload(runGsdTools(['--json-errors', 'quick-batch', 'update', '--batch', batchId, '--updates', '[]'], dir));
      assert.equal(update.field, 'options.modes');
      const complete = errorPayload(runGsdTools([
        '--json-errors', 'quick-batch', 'complete', '--batch', batchId, '--quick-id', quickId,
        '--description', 'a', '--date', '2026-01-01', '--commit', 'abc1234',
      ], dir));
      assert.equal(complete.field, 'options.modes');
      const init = errorPayload(initQuickBatch(dir, ['--resume', batchId]));
      assert.equal(init.field, 'options.modes');

      assert.deepEqual(fs.readFileSync(manifestPath(dir, batchId)), before, 'core never rewrites or drops the field');
      assert.deepEqual(planningSnapshot(dir), planningBefore, 'no verb wrote anything under .planning/ (no STATE.md row from complete)');
    });
  }
});

// ─── The mode rules as properties ───────────────────────────────────────────

const MODES = ['research', 'validate'];
const VALID_MODE_SETS = [[], ['research'], ['validate'], ['research', 'validate']];
const isValidModeSet = (a) => VALID_MODE_SETS.some((set) => JSON.stringify(set) === JSON.stringify(a));
const sameSet = (a, b) => a.length === b.length && a.every((m) => b.includes(m));
const modeArrays = fc.array(fc.constantFrom('research', 'validate', 'bogus'), { maxLength: 5 });
// The flag sets a caller passes: init normalizes the parsed flags to canonical order (src/init.cts).
const flagSets = fc.subarray(MODES);

describe('#6532: the mode rules hold for arbitrary mode arrays', () => {
  test('validateBatchModes accepts exactly the strictly increasing subsequences of [research, validate]', () => {
    // Every valid set and the near misses run as examples, so a seed cannot leave the accept side unexercised.
    const examples = [...VALID_MODE_SETS, ['validate', 'research'], ['research', 'research'], ['bogus']].map((a) => [a]);
    fc.assert(fc.property(modeArrays, (a) => {
      const r = quickBatch.validateBatchModes(a);
      assert.equal(r.ok, isValidModeSet(a), JSON.stringify(a));
      if (r.ok) assert.deepEqual(r.value, a);
    }), { examples });
  });

  describe('resolveBatchModes accepts a flag set exactly when it is empty or equal to the stored set', () => {
    let dir;
    const batches = [];

    before(() => {
      dir = createTempProject('gsd-6532-property-');
      for (const stored of VALID_MODE_SETS) batches.push({ stored, batchId: createOk(dir, JSON.stringify({ modes: stored })) });
      batches.push({ stored: null, batchId: createOk(dir, '{"note":"no modes"}') });
    });

    after(() => cleanup(dir));

    test('every stored set against every flag set, and a batch without stored modes (exhaustive)', () => {
      // The domain is 5 batches x 4 flag sets, and every pair runs as an example. The flag sets are canonical
      // because init normalizes the parsed flags; the 'flags equal to the stored set' row passes them reversed.
      const examples = batches.flatMap((_, i) => VALID_MODE_SETS.map((flags) => [i, flags]));
      fc.assert(fc.property(fc.integer({ min: 0, max: VALID_MODE_SETS.length }), flagSets, (i, flags) => {
        const { stored, batchId } = batches[i];
        const r = quickBatch.resolveBatchModes(stubProjectContext(dir), batchId, flags);
        if (stored === null) {
          assert.deepEqual(r, { ok: true, value: { modes: flags, stored: false, scope: null } });
          return;
        }
        const accept = flags.length === 0 || sameSet(flags, stored);
        assert.equal(r.ok, accept, `stored ${JSON.stringify(stored)}, flags ${JSON.stringify(flags)}`);
        if (accept) assert.deepEqual(r.value, { modes: stored, stored: true, scope: null });
        else assert.equal(r.field, 'options.modes');
      }), { examples });
    });
  });
});

// ─── Items 3-5: init.quick-batch --resume uses the stored modes ──────────────

describe('#6532 items 3-5: init.quick-batch --resume builds the manifest from the stored modes', () => {
  test('a --validate batch resumed with no mode flags loads verification-wave', (t) => {
    const dir = createTempProject('gsd-6532-resume-validate-');
    t.after(() => cleanup(dir));
    const batchId = createOk(dir, '{"modes":["validate"]}');

    const init = initOk(dir, ['--resume', batchId]);
    assert.deepEqual(init.modes, ['validate']);
    assert.ok(init.section_manifest.included.includes('verification-wave'));
    assert.equal(init.section_manifest.included.includes('research-phase'), false);
  });

  test('flags equal to the stored set are accepted', (t) => {
    const dir = createTempProject('gsd-6532-resume-equal-');
    t.after(() => cleanup(dir));
    const batchId = createOk(dir, '{"modes":["research","validate"]}');
    const init = initOk(dir, ['--resume', batchId, '--validate', '--research']);
    assert.deepEqual(init.modes, ['research', 'validate']);
  });
});

// ─── Item 4: a resume whose flags differ is refused ──────────────────────────

describe('#6532 item 4: a resume whose mode flags differ from the stored set is refused', () => {
  const cases = [
    ['a subset', ['research', 'validate'], ['--validate']],
    ['a superset', ['validate'], ['--validate', '--research']],
    ['a different set', ['validate'], ['--research']],
    ['any flag on an empty stored set', [], ['--validate']],
  ];
  for (const [label, stored, flags] of cases) {
    test(`refuses ${label}, naming the stored set`, (t) => {
      const dir = createTempProject('gsd-6532-mismatch-');
      t.after(() => cleanup(dir));
      const batchId = createOk(dir, JSON.stringify({ modes: stored }));
      const before = fs.readFileSync(manifestPath(dir, batchId));

      const payload = errorPayload(initQuickBatch(dir, ['--resume', batchId, ...flags]));
      assert.equal(payload.reason, 'usage');
      assert.equal(payload.field, 'options.modes');
      assert.deepEqual(payload.stored_modes, stored);
      assert.deepEqual(payload.given_modes, flags.map((f) => f.slice(2)).sort());
      assert.deepEqual(fs.readFileSync(manifestPath(dir, batchId)), before);
    });
  }
});

// ─── Item 8: batches with unknown modes keep today's behavior ───────────────

describe('#6532: a batch without options.modes keeps the flag-derived manifest', () => {
  test('a legacy batch whose options hold other keys is still legacy', (t) => {
    const dir = createTempProject('gsd-6532-legacy-keys-');
    t.after(() => cleanup(dir));
    const batchId = createOk(dir, '{"note":"x"}');
    assert.deepEqual(initOk(dir, ['--resume', batchId, '--research']).modes, ['research']);
  });

  test('writers keep options verbatim: an absent modes key stays absent, a stored one stays', (t) => {
    const dir = createTempProject('gsd-6532-roundtrip-');
    t.after(() => cleanup(dir));
    const legacy = createOk(dir, '{"note":"x"}');
    const stored = createOk(dir, '{"modes":["validate"],"note":"y"}');
    for (const batchId of [legacy, stored]) {
      const before = readManifest(dir, batchId).options;
      assert.ok(runGsdTools(['quick-batch', 'update', '--batch', batchId, '--updates', '[]', '--head-revision', 'abc123'], dir).success);
      assert.ok(runGsdTools(['quick-batch', 'resume', '--batch', batchId], dir).success);
      assert.deepEqual(readManifest(dir, batchId).options, before);
    }
  });
});

// ─── A new batch (no --resume) ───────────────────────────────────────────────

describe('#6532: init.quick-batch without --resume is flag-derived and reports the modes', () => {
  for (const [flags, modes] of [[[], []], [['--validate'], ['validate']], [['--research', '--validate'], ['research', 'validate']]]) {
    test(`flags ${JSON.stringify(flags)} -> modes ${JSON.stringify(modes)}`, (t) => {
      const dir = createTempProject('gsd-6532-new-');
      t.after(() => cleanup(dir));
      assert.deepEqual(initOk(dir, flags).modes, modes);
    });
  }
});

// ─── CLI negative matrix for --resume ───────────────────────────────────────

describe('#6532: init.quick-batch --resume negative inputs', () => {
  const cases = [
    ['no value', ['--resume']],
    ['a flag as value', ['--resume', '--validate']],
    ['an empty value', ['--resume', '']],
    ['a whitespace value', ['--resume', '   ']],
    ['an unknown batch id', ['--resume', '260101-zzz']],
    ['a path traversal', ['--resume', '../../x']],
    ['a shell payload', ['--resume', '$(touch pwned);x']],
    ['an eq form', ['--resume=abc']],
    ['a very long id', ['--resume', 'a'.repeat(5000)]],
    ['a unicode id', ['--resume', 'bätch']],
  ];
  for (const [label, argv] of cases) {
    test(`refuses ${label}`, (t) => {
      const dir = createTempProject('gsd-6532-neg-');
      t.after(() => cleanup(dir));
      const payload = errorPayload(initQuickBatch(dir, argv));
      assert.equal(payload.reason, 'usage');
      assert.equal(fs.existsSync(batchesDir(dir)), false);
      assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
    });
  }

  test('a blank --resume is a missing value, as it is for init.quick', (t) => {
    const dir = createTempProject('gsd-6532-blank-');
    t.after(() => cleanup(dir));
    const refusal = (value, verb = 'init.quick-batch') => errorPayload(runGsdTools(['--json-errors', 'query', verb, '--resume', value], dir));
    for (const blank of ['   ', '\t']) {
      assert.deepEqual(refusal(blank), refusal(''), 'the same refusal as for an empty value');
      assert.deepEqual(refusal(blank), refusal(blank, 'init.quick'));
    }
  });

  test('refuses --resume given twice', (t) => {
    const dir = createTempProject('gsd-6532-dup-');
    t.after(() => cleanup(dir));
    const a = createOk(dir, '{"modes":["validate"]}');
    const b = createOk(dir, '{"modes":[]}');
    const payload = errorPayload(initQuickBatch(dir, ['--resume', a, '--resume', b]));
    assert.equal(payload.reason, 'usage');
  });
});

// ─── Batches of other scopes, and a workstream's STATE.md ───────────────────

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

/** A gsd-tools call in workstream `ws` (null: none), with typed errors. */
function inScope(dir, ws, args, env = {}) {
  return runGsdTools([...(ws === null ? [] : [`--ws=${ws}`]), '--json-errors', ...args, '--raw'], dir, env);
}

function okIn(dir, ws, args, env = {}) {
  const r = inScope(dir, ws, args, env);
  assert.ok(r.success, `${args.join(' ')} failed: ${r.error}`);
  return JSON.parse(r.output);
}

function scopeRoot(dir, ws) {
  return ws === null ? path.join(dir, '.planning') : path.join(dir, '.planning', 'workstreams', ws);
}

function batchFile(dir, ws, batchId) {
  return path.join(scopeRoot(dir, ws), 'quick-batches', batchId, 'BATCH.json');
}

/** A project with the given workstreams, each made by the real `workstream create`. */
function workstreamProject(t, ...names) {
  const dir = createTempProject('gsd-6532-scope-');
  t.after(() => cleanup(dir));
  for (const name of names) okIn(dir, null, ['workstream', 'create', name, '--no-migrate']);
  return dir;
}

/** `quick-batch create` in `ws`. Without `options` the batch has no stored modes, like one created before #6532. */
function createIn(dir, ws, options) {
  return okIn(dir, ws, [
    'quick-batch', 'create', '--file', writeTasks(dir), '--base-revision', HEAD_A,
    ...(options === undefined ? [] : ['--options', JSON.stringify(options)]),
  ]).batchId;
}

function completeArgs(batchId, quickId) {
  return ['quick-batch', 'complete', '--batch', batchId, '--quick-id', quickId, '--description', 'first task', '--date', '2026-12-22', '--commit', 'abc1234'];
}

/** The parsed table of each Quick Tasks Completed section of a STATE.md. */
function quickTaskTables(file) {
  return collectSections(fs.readFileSync(file, 'utf8'), (h) => h.text === 'Quick Tasks Completed').map((section) => {
    const table = parseMarkdownTable(section.body);
    assert.equal(table.ok, true, table.reason);
    return table.value;
  });
}

/** A STATE.md's text after its frontmatter, which a write in the active scope syncs. */
function stateBody(file) {
  return stripFrontmatter(fs.readFileSync(file, 'utf8')).trimStart();
}

/** Rows of the Quick Tasks tables that name `quickId`. */
function rowsFor(file, quickId) {
  return quickTaskTables(file).flatMap((table) => table.rows).filter((row) => row['#'] === quickId);
}

describe('#6532: a batch started with --ws before the steps forwarded it', () => {
  for (const [label, home] of [['the root .planning/', null], ['the workstream that was active then', 'bar']]) {
    test(`every verb with --ws finds it in ${label} and keeps it there`, (t) => {
      const dir = workstreamProject(t, 'foo', 'bar');
      const ws = home ?? undefined;
      // The root has no STATE.md in this fixture; the batch's own scope must have one for a row.
      if (home === null) fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '# Project State\n');
      const batchId = ws === undefined ? createRootBatch(dir) : createIn(dir, ws);
      const file = batchFile(dir, home, batchId);
      const fooState = fs.readFileSync(path.join(scopeRoot(dir, 'foo'), 'STATE.md'));

      const init = okIn(dir, 'foo', ['query', 'init.quick-batch', '--resume', batchId, '--validate']);
      assert.deepEqual(init.modes, ['validate']);
      assert.ok(fs.existsSync(path.join(init.quick_batches_dir, batchId, 'BATCH.json')), 'init names the directory that holds the batch');
      const resumed = okIn(dir, 'foo', ['quick-batch', 'resume', '--batch', batchId, '--current-base-revision', HEAD_A]);
      const [first] = resumed.eligible;
      okIn(dir, 'foo', ['quick-batch', 'update', '--batch', batchId, '--head-revision', HEAD_B]);
      const completed = okIn(dir, 'foo', completeArgs(batchId, first));
      assert.equal(rowsFor(completed.state_path, first).length, 1, 'the final commit stages the file with the row');

      const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(stored.head_revision, HEAD_B);
      assert.equal(stored.items.find((it) => it.quick_id === first).status, 'complete');
      assert.equal(rowsFor(path.join(scopeRoot(dir, home), 'STATE.md'), first).length, 1);
      assert.equal(fs.existsSync(path.join(scopeRoot(dir, 'foo'), 'quick-batches')), false, 'no second copy in foo');
      assert.deepEqual(fs.readFileSync(path.join(scopeRoot(dir, 'foo'), 'STATE.md')), fooState, 'foo has no row');
    });
  }

  for (const [label, home] of [['the root .planning/', null], ['another workstream', 'bar']]) {
    test(`completing it from --ws foo adds only the row to the STATE.md of ${label}`, (t) => {
      const dir = workstreamProject(t, 'foo', 'bar');
      const scopeFiles = (ws, version, name) => {
        fs.writeFileSync(path.join(scopeRoot(dir, ws), 'ROADMAP.md'), `# Roadmap\n\n## Milestone ${version}: ${name}\n\n### Phase 1: A\n`);
        fs.writeFileSync(path.join(scopeRoot(dir, ws), 'STATE.md'),
          `---\ngsd_state_version: 1.0\nmilestone: ${version}\nmilestone_name: ${name}\nstatus: planning\n---\n\n# Project State\n\nStatus: planning\n`);
      };
      scopeFiles(home, 'v1.0', 'Home');
      scopeFiles('foo', 'v9.0', 'Foo');
      const batchId = home === null ? createRootBatch(dir) : createIn(dir, home);
      const { items: [first] } = JSON.parse(fs.readFileSync(batchFile(dir, home, batchId), 'utf8'));
      const state = path.join(scopeRoot(dir, home), 'STATE.md');
      const before = fs.readFileSync(state, 'utf8');

      assert.equal(okIn(dir, 'foo', completeArgs(batchId, first.quick_id)).appended, true);
      const after = fs.readFileSync(state, 'utf8');
      assert.ok(after.startsWith(before.trimEnd()), `the frontmatter and body stay as they were:\n${after}`);
      assert.equal(rowsFor(state, first.quick_id).length, 1);
    });
  }

  /** `workstream create` made a workstream active, so a root batch is made by naming none explicitly. */
  function createRootBatch(dir) {
    okIn(dir, null, ['workstream', 'set', '--clear']);
    return createIn(dir, null);
  }

  for (const [label, second] of [
    ['a second one without modes', (text) => text],
    ['one with stored modes', (text) => JSON.stringify({ ...JSON.parse(text), options: { modes: ['validate'] } })],
    ['one that does not load', () => '{'],
  ]) {
    test(`two batches with its id are refused, naming both places: ${label}`, (t) => {
      const dir = workstreamProject(t, 'foo', 'bar', 'baz');
      const batchId = createIn(dir, 'bar');
      const copy = batchFile(dir, 'baz', batchId);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.writeFileSync(copy, second(fs.readFileSync(batchFile(dir, 'bar', batchId), 'utf8')));
      const before = planningSnapshot(dir);
      for (const args of [['query', 'init.quick-batch', '--resume', batchId], ['quick-batch', 'resume', '--batch', batchId]]) {
        const payload = errorPayload(inScope(dir, 'foo', args));
        assert.equal(payload.reason, 'usage');
        assert.deepEqual(payload.batch_locations, ['bar', 'baz']);
      }
      assert.deepEqual(planningSnapshot(dir), before);
    });
  }
});

describe('#6532: a batch with stored modes belongs to the scope it was created in', () => {
  for (const [label, home, from, locations] of [
    ['a root batch opened with --ws', null, 'foo', [null]],
    ['a batch of another workstream', 'bar', 'foo', ['bar']],
    ['a workstream batch opened without --ws', 'bar', null, ['bar']],
  ]) {
    test(`refuses ${label} and says where it is`, (t) => {
      const dir = workstreamProject(t, 'foo', 'bar');
      okIn(dir, null, ['workstream', 'set', '--clear']);
      const batchId = createIn(dir, home, { modes: ['validate'] });
      const { items } = JSON.parse(fs.readFileSync(batchFile(dir, home, batchId), 'utf8'));
      const before = planningSnapshot(dir);
      for (const args of [
        ['query', 'init.quick-batch', '--resume', batchId],
        ['quick-batch', 'resume', '--batch', batchId],
        ['quick-batch', 'update', '--batch', batchId, '--head-revision', HEAD_B],
        completeArgs(batchId, items[0].quick_id),
      ]) {
        const payload = errorPayload(inScope(dir, from, args));
        assert.equal(payload.reason, 'usage');
        assert.deepEqual(payload.batch_locations, locations);
      }
      assert.deepEqual(planningSnapshot(dir), before);
    });
  }

  test('with GSD_PROJECT it looks through the workstreams of that project', (t) => {
    const dir = createTempProject('gsd-6532-project-');
    t.after(() => cleanup(dir));
    const env = { GSD_PROJECT: 'app' };
    for (const parts of [['app', 'workstreams', 'foo'], ['app', 'workstreams', 'bar'], ['workstreams', 'other']]) {
      fs.mkdirSync(path.join(dir, '.planning', ...parts), { recursive: true });
    }
    const { batchId } = okIn(dir, 'bar', [
      'quick-batch', 'create', '--file', writeTasks(dir), '--base-revision', HEAD_A, '--options', '{"modes":["validate"]}',
    ], env);
    assert.ok(fs.existsSync(path.join(dir, '.planning', 'app', 'workstreams', 'bar', 'quick-batches', batchId, 'BATCH.json')));
    const payload = errorPayload(inScope(dir, 'foo', ['quick-batch', 'resume', '--batch', batchId], env));
    assert.equal(payload.reason, 'usage');
    assert.deepEqual(payload.batch_locations, ['bar']);
  });

  for (const [label, options] of [['with stored modes', { modes: ['validate'] }], ['without stored modes', undefined]]) {
    test(`with GSD_PROJECT a root project's workstream batch ${label} is not found, and stays as it is`, (t) => {
      const dir = workstreamProject(t, 'beta');
      const batchId = createIn(dir, 'beta', options);
      const { items } = JSON.parse(fs.readFileSync(batchFile(dir, 'beta', batchId), 'utf8'));
      const env = { GSD_PROJECT: 'app' };
      // Taking the lock makes the project's scope directory, so only the files are compared.
      const files = () => planningSnapshot(dir).filter(([, content]) => content !== 'dir');
      const before = files();
      for (const args of [
        ['query', 'init.quick-batch', '--resume', batchId],
        ['quick-batch', 'resume', '--batch', batchId],
        ['quick-batch', 'update', '--batch', batchId, '--head-revision', HEAD_B],
        completeArgs(batchId, items[0].quick_id),
      ]) {
        const payload = errorPayload(inScope(dir, 'beta', args, env));
        assert.equal(payload.reason, 'usage');
        assert.equal('batch_locations' in payload, false, 'the batch of another project is not offered as a place to go to');
      }
      assert.deepEqual(files(), before);
      assert.equal(okIn(dir, 'beta', ['quick-batch', 'resume', '--batch', batchId]).manifest.batch_id, batchId, '(control) the root project resumes it');
    });
  }

  test('init refuses a workstream that does not exist, and creates nothing', (t) => {
    const dir = workstreamProject(t, 'foo', 'bar');
    const before = planningSnapshot(dir);
    const payload = errorPayload(inScope(dir, 'support', ['query', 'init.quick-batch', '--validate']));
    assert.equal(payload.reason, 'usage');
    assert.deepEqual(payload.available_workstreams, ['bar', 'foo']);
    assert.deepEqual(payload.searched_directories, ['.planning/workstreams']);
    assert.deepEqual(planningSnapshot(dir), before);
    okIn(dir, 'foo', ['query', 'init.quick-batch', '--validate']);
  });

  test('with GSD_PROJECT init accepts a workstream that `workstream create` made, and create and resume use the directory init names', (t) => {
    const dir = workstreamProject(t);
    const env = { GSD_PROJECT: 'app' };
    okIn(dir, null, ['workstream', 'create', 'beta', '--no-migrate'], env);
    const listed = okIn(dir, null, ['workstream', 'list'], env).workstreams.map((ws) => ws.name);
    assert.deepEqual(listed, ['beta'], 'the product reports it as existing');

    const init = okIn(dir, 'beta', ['query', 'init.quick-batch', '--validate'], env);
    assert.deepEqual(init.quick_batches_dir.split('/').slice(-5), ['.planning', 'app', 'workstreams', 'beta', 'quick-batches']);
    assert.equal(init.roadmap_exists, false, 'no ROADMAP.md in the project scope, so the workflow stops before it creates a batch');
    const { batchId } = okIn(dir, 'beta', [
      'quick-batch', 'create', '--file', writeTasks(dir), '--base-revision', HEAD_A, '--options', '{"modes":["validate"]}',
    ], env);
    assert.ok(fs.existsSync(path.join(init.quick_batches_dir, batchId, 'BATCH.json')), 'create writes where init said');
    assert.deepEqual(okIn(dir, 'beta', ['query', 'init.quick-batch', '--resume', batchId], env).modes, ['validate']);
    assert.equal(okIn(dir, 'beta', ['quick-batch', 'resume', '--batch', batchId], env).manifest.batch_id, batchId);
  });

  test('with GSD_PROJECT init refuses a name that is in neither place, and names both places and what they hold', (t) => {
    const dir = workstreamProject(t);
    const env = { GSD_PROJECT: 'app' };
    okIn(dir, null, ['workstream', 'create', 'beta', '--no-migrate'], env);
    for (const name of ['beta', 'foo']) {
      fs.mkdirSync(path.join(dir, '.planning', 'app', 'workstreams', name), { recursive: true });
    }
    const before = planningSnapshot(dir);
    const payload = errorPayload(inScope(dir, 'support', ['query', 'init.quick-batch', '--validate'], env));
    assert.equal(payload.reason, 'usage');
    assert.deepEqual(payload.available_workstreams, ['beta', 'foo'], 'each name once');
    assert.deepEqual(payload.searched_directories, ['.planning/workstreams', '.planning/app/workstreams']);
    assert.deepEqual(planningSnapshot(dir), before);
    okIn(dir, 'foo', ['query', 'init.quick-batch', '--validate'], env);
  });

  /** Does what a refusal's `root_access` says; returns the environment to run in. */
  function followRootAccess(dir, access, env) {
    const next = { ...env };
    for (const key of access.unset_env) delete next[key];
    if (access.clear_argv) assert.ok(runGsdTools(access.clear_argv, dir, next).success);
    if (access.remove_file) fs.unlinkSync(access.remove_file);
    return next;
  }

  const SESSION = { GSD_SESSION_KEY: 'gsd-6532-root-access' };
  const activate = (env) => (dir) => assert.ok(runGsdTools(['workstream', 'set', 'foo'], dir, env).success);
  for (const [label, ws, env, setUp, steps] of [
    ['--ws alone', 'foo', {}, [], []],
    ['the shared pointer', null, {}, [activate({})], ['clear_argv']],
    ['the session\'s own pointer', null, SESSION, [activate(SESSION)], ['clear_argv']],
    ['the shared pointer, which a session inherits', null, SESSION, [activate({})], ['remove_file']],
    ['the session\'s own pointer over a shared one', null, SESSION, [activate({}), activate(SESSION)], ['clear_argv', 'remove_file']],
    ['GSD_WORKSTREAM', null, { GSD_WORKSTREAM: 'foo' }, [], []],
    ['GSD_WORKSTREAM over the shared pointer', null, { GSD_WORKSTREAM: 'foo' }, [activate({})], ['clear_argv']],
    ['--ws over GSD_WORKSTREAM and both pointers', 'foo', { ...SESSION, GSD_WORKSTREAM: 'bar' }, [activate({}), activate(SESSION)], ['clear_argv', 'remove_file']],
  ]) {
    test(`the steps to a root batch open it when the workstream comes from ${label}`, (t) => {
      const dir = workstreamProject(t, 'foo', 'bar');
      okIn(dir, null, ['workstream', 'set', '--clear']);
      const batchId = createIn(dir, null, { modes: ['validate'] });
      for (const step of setUp) step(dir);

      const resume = ['quick-batch', 'resume', '--batch', batchId];
      const init = ['query', 'init.quick-batch', '--resume', batchId];
      const { batch_locations: locations, root_access: access } = errorPayload(inScope(dir, ws, resume, env));
      assert.deepEqual(locations, [null]);
      assert.ok(access, 'the refusal carries the steps as data');
      assert.deepEqual(errorPayload(inScope(dir, ws, init, env)).root_access, access);
      assert.deepEqual(access.unset_env, ['GSD_WORKSTREAM']);
      assert.deepEqual(Object.keys(access).filter((key) => key !== 'unset_env').sort(), steps, 'only the steps this run needs');

      const next = followRootAccess(dir, access, env);
      assert.deepEqual(okIn(dir, null, init, next).modes, ['validate']);
      assert.equal(okIn(dir, null, resume, next).manifest.batch_id, batchId);
    });
  }

  // --ws and GSD_WORKSTREAM win before the pointer is read, so a run can get this far with a marker that cannot be read.
  function unreadableMarker(t, options) {
    const dir = workstreamProject(t, 'foo');
    okIn(dir, null, ['workstream', 'set', '--clear']);
    const batchId = createIn(dir, null, options);
    fs.mkdirSync(path.join(dir, '.planning', 'active-workstream'));
    return { dir, resume: ['quick-batch', 'resume', '--batch', batchId] };
  }

  test('(control) a marker that cannot be read does not stop --ws from finding an older root batch', (t) => {
    const { dir, resume } = unreadableMarker(t, undefined);
    assert.equal(okIn(dir, 'foo', resume).eligible.length, 2);
  });

  test('a marker that cannot be read is in the way of a run without --ws', (t) => {
    const { dir, resume } = unreadableMarker(t, { modes: [] });
    const { root_access: access } = errorPayload(inScope(dir, 'foo', resume, SESSION));
    assert.ok(access.remove_file, 'the marker is one of the steps');
    fs.rmdirSync(access.remove_file);
    assert.equal(okIn(dir, null, resume, SESSION).eligible.length, 2);
  });

  test('a batch of another workstream needs no step to the root', (t) => {
    const dir = workstreamProject(t, 'foo', 'bar');
    const batchId = createIn(dir, 'bar', { modes: [] });
    assert.equal('root_access' in errorPayload(inScope(dir, 'foo', ['quick-batch', 'resume', '--batch', batchId])), false);
  });

  for (const [label, corrupt, field] of [
    ['not JSON', () => '{', undefined],
    ['an invalid options.modes', (text) => JSON.stringify({ ...JSON.parse(text), options: { modes: ['bogus'] } }), 'options.modes'],
    ['an unknown schema_version', (text) => JSON.stringify({ ...JSON.parse(text), schema_version: 99 }), undefined],
  ]) {
    for (const [from, home] of [['foo', null], ['foo', 'bar'], [null, 'bar']]) {
      test(`a batch that does not load is refused with that failure and its place: ${label}, in ${home ?? 'the root'}, opened from ${from ?? 'the root'}`, (t) => {
        const dir = workstreamProject(t, 'foo', 'bar');
        okIn(dir, null, ['workstream', 'set', '--clear']);
        const batchId = createIn(dir, home, { modes: ['validate'] });
        const file = batchFile(dir, home, batchId);
        fs.writeFileSync(file, corrupt(fs.readFileSync(file, 'utf8')));
        const before = planningSnapshot(dir);
        for (const args of [['query', 'init.quick-batch', '--resume', batchId], ['quick-batch', 'resume', '--batch', batchId]]) {
          const there = errorPayload(inScope(dir, home, args));
          const payload = errorPayload(inScope(dir, from, args));
          assert.equal(payload.load_error, there.message, 'the failure is the one its own scope reports');
          assert.equal(payload.field, field);
          assert.deepEqual(payload.batch_locations, [home]);
        }
        assert.deepEqual(planningSnapshot(dir), before);
      });
    }
  }

  test('an id that is nowhere names no place', (t) => {
    const dir = workstreamProject(t, 'foo');
    const payload = errorPayload(inScope(dir, 'foo', ['quick-batch', 'resume', '--batch', '260101-zzz']));
    assert.equal(payload.reason, 'usage');
    assert.equal('batch_locations' in payload, false);
  });
});

describe('#6532: quick-batch complete in a STATE.md without a Quick Tasks Completed section', () => {
  function completeFirst(dir, ws) {
    const batchId = createIn(dir, ws, { modes: [] });
    const { items } = JSON.parse(fs.readFileSync(batchFile(dir, ws, batchId), 'utf8'));
    const [first] = items;
    assert.equal(okIn(dir, ws, completeArgs(batchId, first.quick_id)).appended, true);
    const after = JSON.parse(fs.readFileSync(batchFile(dir, ws, batchId), 'utf8'));
    assert.equal(after.items[0].status, 'complete');
    return { batchId, items };
  }

  test('the STATE.md that workstream create writes gets the section and the row', (t) => {
    const dir = workstreamProject(t, 'foo');
    const state = path.join(scopeRoot(dir, 'foo'), 'STATE.md');
    const before = stateBody(state);
    const { batchId, items } = completeFirst(dir, 'foo');
    assert.equal(rowsFor(state, items[0].quick_id).length, 1);
    assert.ok(stateBody(state).startsWith(before.trimEnd()), 'the rest of the body is unchanged');

    // The next item, and a repeat of the first, use the section that is there now.
    okIn(dir, 'foo', completeArgs(batchId, items[1].quick_id));
    assert.equal(okIn(dir, 'foo', completeArgs(batchId, items[0].quick_id)).appended, false);
    assert.equal(quickTaskTables(state).length, 1);
    assert.equal(rowsFor(state, items[0].quick_id).length, 1);
    assert.equal(rowsFor(state, items[1].quick_id).length, 1);
  });

  test('the section goes after Blockers/Concerns, and the other lines stay as they were', (t) => {
    const dir = workstreamProject(t, 'foo');
    const state = path.join(scopeRoot(dir, 'foo'), 'STATE.md');
    const head = '# Project State\n\n### Blockers/Concerns\n\n- one\n';
    const tail = '\n## Session Continuity\n\nStopped at: x\n';
    fs.writeFileSync(state, head + tail);
    const { items } = completeFirst(dir, 'foo');
    const text = stateBody(state);
    assert.ok(text.startsWith(head) && text.endsWith(tail));
    assert.deepEqual(tokenizeHeadings(text).map((h) => [h.level, h.text]), [
      [1, 'Project State'], [3, 'Blockers/Concerns'], [3, 'Quick Tasks Completed'], [2, 'Session Continuity'],
    ]);
    const [table] = quickTaskTables(state);
    assert.deepEqual(table.columns, ['#', 'Description', 'Date', 'Commit', 'Directory']);
    assert.deepEqual(table.rows.map((row) => row['#']), [items[0].quick_id]);
  });

  for (const [label, change] of [
    ['no STATE.md', (file) => fs.unlinkSync(file)],
    ['an empty STATE.md', (file) => fs.writeFileSync(file, '')],
    ['a STATE.md whose frontmatter never closes and holds the heading', (file) => fs.writeFileSync(file, '---\n### Quick Tasks Completed\nkey: 1\n\n# S\n')],
  ]) {
    for (const [from, options] of [['foo', { modes: [] }], ['bar', undefined]]) {
      test(`a scope with ${label} is refused from ${from}, and the item stays open`, (t) => {
        const dir = workstreamProject(t, 'foo', 'bar');
        change(path.join(scopeRoot(dir, 'foo'), 'STATE.md'));
        const batchId = createIn(dir, 'foo', options);
        const before = planningSnapshot(dir);
        const { items } = JSON.parse(fs.readFileSync(batchFile(dir, 'foo', batchId), 'utf8'));
        assert.equal(errorPayload(inScope(dir, from, completeArgs(batchId, items[0].quick_id))).reason, 'usage');
        assert.deepEqual(planningSnapshot(dir), before);
      });
    }
  }
});

describe('#6532: text from outside cannot start a second line of an error', () => {
  const FORGED = 'x\nError: forged';
  const errorLines = (r) => {
    assert.equal(r.success, false);
    return splitLines(r.error).filter((line) => line.startsWith('Error: ')).length;
  };
  const plain = (dir, args, env = {}) => runGsdTools(args, dir, env);

  test('the project name init searched below', (t) => {
    const dir = workstreamProject(t, 'foo');
    assert.equal(errorLines(plain(dir, ['--ws=nope', 'query', 'init.quick-batch'], { GSD_PROJECT: FORGED })), 1);
  });

  test('a batch id', (t) => {
    const dir = workstreamProject(t);
    assert.equal(errorLines(plain(dir, ['quick-batch', 'resume', '--batch', FORGED])), 1);
    assert.equal(errorLines(plain(dir, ['query', 'init.quick-batch', '--resume', FORGED])), 1);
  });

  for (const [label, text] of [
    ['is not JSON', () => FORGED],
    ['names a missing worktree', (m) => { m.items[0].worktree = `/nonexistent/${FORGED}`; return JSON.stringify(m); }],
    ['names an unknown dependency', (m) => { m.items[0].depends_on = [FORGED]; return JSON.stringify(m); }],
  ]) {
    test(`a BATCH.json that ${label}`, (t) => {
      const dir = workstreamProject(t, 'foo');
      okIn(dir, null, ['workstream', 'set', '--clear']);
      const batchId = createIn(dir, null, { modes: [] });
      const file = batchFile(dir, null, batchId);
      fs.writeFileSync(file, text(JSON.parse(fs.readFileSync(file, 'utf8'))));
      for (const ws of [[], ['--ws=foo']]) assert.equal(errorLines(plain(dir, [...ws, 'quick-batch', 'resume', '--batch', batchId])), 1);
    });
  }

  /** Whether this file system takes a line break in a name. */
  function takesLineBreaks(dir) {
    try {
      fs.rmdirSync(fs.mkdirSync(path.join(dir, FORGED), { recursive: true }));
      return true;
    } catch {
      return false;
    }
  }

  test('a workstream directory\'s name', (t) => {
    const dir = workstreamProject(t, 'foo');
    if (!takesLineBreaks(dir)) return t.skip('no line break in a file name here');
    const batchId = createIn(dir, 'foo', { modes: [] });
    const older = createIn(dir, 'foo', undefined);
    fs.renameSync(scopeRoot(dir, 'foo'), scopeRoot(dir, FORGED));
    fs.mkdirSync(scopeRoot(dir, 'bar'));
    assert.equal(errorLines(plain(dir, ['--ws=nope', 'query', 'init.quick-batch'])), 1);
    const resume = (id) => ['--ws=bar', 'quick-batch', 'resume', '--batch', id];
    assert.equal(errorLines(plain(dir, resume(batchId))), 1);
    // The older batch is found there, and the refusal prints a command that names the workstream.
    const diverged = [...resume(older), '--current-base-revision', HEAD_B];
    assert.equal(errorPayload(plain(dir, ['--json-errors', ...diverged])).repair_argv[2], `--ws=${FORGED}`);
    assert.equal(errorLines(plain(dir, diverged)), 1);
  });
});

describe('#6532: only a row of the Quick Tasks section counts as the item\'s row', () => {
  const TABLE = '| # | Description | Date | Commit | Directory |\n|---|---|---|---|---|\n';
  const row = (id) => `| ${id} | first task | 2026-12-22 | abc1234 | x |\n`;

  /** A batch in `foo` whose STATE.md is `state(<first quick id>)`. */
  function batchOver(t, state) {
    const dir = workstreamProject(t, 'foo');
    const batchId = createIn(dir, 'foo', { modes: [] });
    const manifest = () => JSON.parse(fs.readFileSync(batchFile(dir, 'foo', batchId), 'utf8'));
    const first = manifest().items[0].quick_id;
    const file = path.join(scopeRoot(dir, 'foo'), 'STATE.md');
    fs.writeFileSync(file, state(first));
    return { dir, batchId, first, file, status: () => manifest().items[0].status };
  }

  for (const [label, body] of [
    ['with a section', `# Project State\n\n### Quick Tasks Completed\n\n${TABLE}`],
    ['without a section', '# Project State\n'],
  ]) {
    test(`a table in the frontmatter does not hold it: a STATE.md ${label}`, (t) => {
      const frontmatter = (id) => `---\n### Quick Tasks Completed\n${TABLE}${row(id)}---\n\n`;
      const b = batchOver(t, (id) => frontmatter(id) + body);
      okIn(b.dir, 'foo', ['quick-batch', 'resume', '--batch', b.batchId]);
      assert.equal(b.status(), 'pending', 'the resume takes nothing from the frontmatter');
      assert.equal(okIn(b.dir, 'foo', completeArgs(b.batchId, b.first)).appended, true);
      assert.equal(b.status(), 'complete');
      const text = fs.readFileSync(b.file, 'utf8');
      assert.ok(text.startsWith(frontmatter(b.first)));
      assert.equal(rowsFor(b.file, b.first).length, 2, 'the frontmatter line and the new row');
      assert.equal(okIn(b.dir, 'foo', completeArgs(b.batchId, b.first)).appended, false);
    });
  }

  test('a table of the section after it does not hold it', (t) => {
    const b = batchOver(t, (id) => `# Project State\n\n### Quick Tasks Completed\n\nNone yet.\n\n## Notes\n\n${TABLE}${row(id)}`);
    const before = planningSnapshot(b.dir);
    okIn(b.dir, 'foo', ['quick-batch', 'resume', '--batch', b.batchId]);
    assert.equal(errorPayload(inScope(b.dir, 'foo', completeArgs(b.batchId, b.first))).reason, 'usage');
    assert.deepEqual(planningSnapshot(b.dir), before, 'a section without a table is refused, not taken as done');
  });

  test('(control) a row in an older milestone\'s section holds it', (t) => {
    const b = batchOver(t, (id) => `# Project State\n\n### Quick Tasks Completed (v2)\n\n${TABLE}\n### Quick Tasks Completed (v1)\n\n${TABLE}${row(id)}`);
    assert.equal(okIn(b.dir, 'foo', completeArgs(b.batchId, b.first)).appended, false);
    assert.equal(b.status(), 'complete');
  });
});

describe('#6532: a diverged resume names the command that repairs its batch', () => {
  for (const [label, home, from] of [
    ['a workstream batch', 'foo', 'foo'],
    ['an older batch that --ws found in another workstream', 'bar', 'foo'],
  ]) {
    test(`the command works from a shell with no active workstream: ${label}`, (t) => {
      const dir = workstreamProject(t, 'foo', 'bar');
      okIn(dir, null, ['workstream', 'set', '--clear']);
      const batchId = createIn(dir, home);
      const resume = ['quick-batch', 'resume', '--batch', batchId, '--current-base-revision', HEAD_B];
      const { repair_argv: argv } = errorPayload(inScope(dir, from, resume));
      assert.ok(Array.isArray(argv), 'the refusal carries the command as data');
      const repaired = runGsdTools(argv, dir);
      assert.ok(repaired.success, repaired.error);
      okIn(dir, from, resume);
    });
  }
});

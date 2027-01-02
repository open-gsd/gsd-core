'use strict';

/**
 * #7888 (#7200, #6532 items 1 to 6 and 8): a quick-batch keeps its modes, a batch is stored in its scope, and
 * `complete` creates the "Quick Tasks Completed" section. The built CLI, one process for each call.
 * Matrix: .gsd/phase/feat-7888-quick-batch-modes/50-test-matrix.md (the row numbers are its "#").
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { STATE, makeProject, gitIn, ok, refused, startRun, snapshot } = require('./helpers/quick-run-cli.cjs');
const quickBatch = require('../gsd-core/bin/lib/quick-batch.cjs');
const runContext = require('../gsd-core/bin/lib/run-context.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { makeFakeClock } = require('./helpers/clock.cjs');
const { cleanup } = require('./helpers.cjs');

const MODE_SETS = [[], ['research'], ['validate'], ['research', 'validate']];
const flagsOf = (modes) => modes.map((mode) => `--${mode}`);
const INVALID_MODES = ['validate', null, { validate: true }, ['x'], ['validate', 'validate'], ['validate', 'research'], [1]];
const TASKS = '- first task\n- second task\n';

const batchDir = (planning, id) => path.join(planning, 'quick-batches', id);
const manifestPath = (planning, id) => path.join(batchDir(planning, id), 'BATCH.json');
const manifest = (planning, id) => JSON.parse(fs.readFileSync(manifestPath(planning, id), 'utf8'));
const writeManifest = (planning, id, value) => fs.writeFileSync(manifestPath(planning, id), `${JSON.stringify(value, null, 2)}\n`);
const batchIds = (planning) => (fs.existsSync(path.join(planning, 'quick-batches'))
  ? fs.readdirSync(path.join(planning, 'quick-batches')) : []);

function taskFile(project, text = TASKS) {
  fs.writeFileSync(path.join(project.planning, 'tasks.md'), text);
  return 'tasks.md';
}

/** A batch made by `create`, with `modes` stored; `ws` names its workstream. */
function createBatch(project, modes = [], { ws } = {}) {
  const args = ['quick-batch', 'create', '--file', path.join(project.planning, taskFile(project)),
    '--options', JSON.stringify({ modes }), ...(ws ? ['--ws', ws] : [])];
  return ok(project, args).batch_id;
}

/** A batch of an older version: its manifest holds no `options.modes`. */
function createOldBatch(project, planning = project.planning, ws) {
  const id = createBatch(project, [], { ws });
  const value = manifest(planning, id);
  delete value.options.modes;
  writeManifest(planning, id, value);
  return id;
}

const completeArgs = (planning, id, index = 0) => {
  const item = manifest(planning, id).items[index];
  return ['quick-batch', 'complete', '--batch', id, '--quick-id', item.quick_id, '--description', item.description,
    '--date', '2026-01-02', '--commit', 'abc1234'];
};

const initResume = (id, more = []) => ['query', 'init.quick-batch', '--resume', id, ...more];

describe('#7888: a resumed batch uses its stored modes (one process for each call of the built CLI)', () => {
  test('row 1: a batch made with validate resumes with validate, and verification is in the manifest', (t) => {
    const project = makeProject(t);
    const run = startRun(project, 'quick-batch', `--validate\n${TASKS}`);
    const id = ok(project, ['quick-batch', 'create', '--run', run]).batch_id;
    const init = ok(project, initResume(id));
    assert.deepEqual(init.modes, ['validate']);
    assert.ok(init.section_manifest.included.includes('verification-wave'), JSON.stringify(init.section_manifest));
    assert.ok(!init.section_manifest.included.includes('research-phase'), JSON.stringify(init.section_manifest));

    const again = startRun(project, 'quick-batch', `--resume ${id}`);
    assert.deepEqual(ok(project, ['query', 'init.quick-batch', '--run', again]).modes, ['validate']);
  });

  test('row 2: create stores each set of modes in the order research, validate', (t) => {
    const project = makeProject(t);
    for (const [typed, stored] of [['', []], ['--research', ['research']], ['--validate', ['validate']],
      ['--research --validate', ['research', 'validate']], ['--validate --research', ['research', 'validate']]]) {
      const run = startRun(project, 'quick-batch', `${typed}\n${TASKS}`);
      const id = ok(project, ['quick-batch', 'create', '--run', run]).batch_id;
      assert.deepEqual(manifest(project.planning, id).options.modes, stored, typed);
    }
  });

  test('row 3: create refuses modes that are not valid, and makes nothing', (t) => {
    const project = makeProject(t);
    const file = path.join(project.planning, taskFile(project));
    for (const modes of INVALID_MODES) {
      const args = ['quick-batch', 'create', '--file', file, '--options', JSON.stringify({ modes })];
      assert.equal(refused(project, args, 'invalid_batch_modes').error.field, 'options.modes', JSON.stringify(modes));
      assert.deepEqual(batchIds(project.planning), [], JSON.stringify(modes));
    }
  });

  test('row 4: a stored manifest with modes that are not valid is corrupt for each read, and is not changed', (t) => {
    const project = makeProject(t);
    const id = createBatch(project, ['validate']);
    const good = manifest(project.planning, id);
    const reads = [
      ['quick-batch', 'update', '--batch', id, '--updates', '[]'],
      completeArgs(project.planning, id),
      ['quick-batch', 'resume', '--batch', id],
      initResume(id),
    ];
    const ctx = resolveProjectContext(project.root);
    for (const modes of INVALID_MODES) {
      writeManifest(project.planning, id, { ...good, options: { modes } });
      const bytes = fs.readFileSync(manifestPath(project.planning, id), 'utf8');
      const state = fs.readFileSync(path.join(project.planning, 'STATE.md'), 'utf8');
      const loaded = quickBatch.loadBatch(ctx, id);
      assert.equal(loaded.ok, false, JSON.stringify(modes));
      assert.deepEqual([loaded.code, loaded.field], ['batch_corrupt', 'options.modes']);
      for (const args of reads) {
        assert.equal(refused(project, args, 'batch_corrupt').error.field, 'options.modes', args.join(' '));
      }
      assert.equal(fs.readFileSync(manifestPath(project.planning, id), 'utf8'), bytes);
      assert.equal(fs.readFileSync(path.join(project.planning, 'STATE.md'), 'utf8'), state);
    }
  });

  test('row 5: another key in options stays through update and complete', (t) => {
    const project = makeProject(t);
    const id = createBatch(project, ['research']);
    const other = { nested: { b: 2, a: [1, 'x'] } };
    const value = manifest(project.planning, id);
    writeManifest(project.planning, id, { ...value, options: { ...value.options, other } });
    ok(project, ['quick-batch', 'update', '--batch', id, '--updates', '[]']);
    ok(project, completeArgs(project.planning, id));
    assert.deepEqual(manifest(project.planning, id).options, { modes: ['research'], other });
  });

  test('row 6: a resume takes no flags or the stored set, and names the stored set otherwise', (t) => {
    const project = makeProject(t);
    for (const stored of MODE_SETS) {
      const id = createBatch(project, stored);
      for (const given of MODE_SETS) {
        const args = initResume(id, flagsOf(given));
        if (given.length === 0 || given.join() === stored.join()) {
          assert.deepEqual(ok(project, args).modes, stored, args.join(' '));
          continue;
        }
        assert.deepEqual(refused(project, args, 'batch_modes_conflict').error.modes, stored, args.join(' '));
        const run = startRun(project, 'quick-batch', `--resume ${id} ${flagsOf(given).join(' ')}`);
        refused(project, ['query', 'init.quick-batch', '--run', run], 'batch_modes_conflict');
      }
    }
  });

  test('row 6, property: resolveBatchModes accepts only no flags or the stored set', () => {
    const set = fc.constantFrom(...MODE_SETS);
    fc.assert(fc.property(set, set, (stored, given) => {
      const result = quickBatch.resolveBatchModes({ options: { modes: stored } }, given);
      const accepted = given.length === 0 || given.join() === stored.join();
      assert.equal(result.ok, accepted, JSON.stringify([stored, given]));
      if (accepted) assert.deepEqual(result.value, stored);
      else assert.deepEqual([result.code, result.modes], ['batch_modes_conflict', stored]);
    }));
    const old = quickBatch.resolveBatchModes({ options: {} }, ['research']);
    assert.deepEqual([old.ok, old.value], [true, ['research']]);
  });

  test('row 7: a batch without stored modes takes the flags of the call, and never gets modes', (t) => {
    const project = makeProject(t);
    const id = createOldBatch(project);
    for (const given of [[], ['validate'], ['research', 'validate']]) {
      assert.deepEqual(ok(project, initResume(id, flagsOf(given))).modes, given);
    }
    ok(project, ['quick-batch', 'update', '--batch', id, '--updates', '[]']);
    ok(project, completeArgs(project.planning, id));
    ok(project, ['quick-batch', 'resume', '--batch', id]);
    assert.ok(!Object.hasOwn(manifest(project.planning, id).options, 'modes'));
  });

  test('row 8: a resume of an unknown, traversing or empty id stops before anything is written', (t) => {
    const project = makeProject(t);
    const before = snapshot(project.root);
    refused(project, initResume('260101-zzz'), 'batch_not_found');
    refused(project, initResume('../260101-zzz'));
    refused(project, initResume(''));
    assert.deepEqual(snapshot(project.root), before);
  });
});

describe('#7888: a batch lives in its scope', () => {
  const scopes = (project) => ({
    root: project.planning,
    a: path.join(project.planning, 'workstreams', 'a'),
    b: path.join(project.planning, 'workstreams', 'b'),
  });
  const twoStreams = (t) => makeProject(t, { workstreams: ['a', 'b'] });

  test('row 9: create with --ws stores the batch and its rows in the workstream', (t) => {
    const project = twoStreams(t);
    const { a } = scopes(project);
    const id = createBatch(project, [], { ws: 'a' });
    assert.ok(fs.existsSync(manifestPath(a, id)));
    assert.deepEqual(batchIds(project.planning), []);
    const item = manifest(a, id).items[0].quick_id;
    ok(project, [...completeArgs(a, id), '--ws', 'a']);
    assert.ok(fs.readFileSync(path.join(a, 'STATE.md'), 'utf8').includes(item));
    assert.equal(fs.readFileSync(path.join(project.planning, 'STATE.md'), 'utf8'), STATE);
  });

  test('row 10: a batch without modes in the root or in another workstream is used where it is', (t) => {
    for (const where of ['root', 'b']) {
      const project = twoStreams(t);
      const dirs = scopes(project);
      const id = createOldBatch(project, dirs[where], where === 'root' ? undefined : 'b');
      const before = snapshot(dirs.a);
      const init = ok(project, initResume(id, ['--ws', 'a']));
      assert.ok(init.quick_batches_dir.endsWith(where === 'root' ? '/.planning/quick-batches' : '/workstreams/b/quick-batches'),
        init.quick_batches_dir);
      const item = manifest(dirs[where], id).items[0].quick_id;
      ok(project, ['quick-batch', 'update', '--batch', id, '--updates', '[]', '--ws', 'a']);
      ok(project, [...completeArgs(dirs[where], id), '--ws', 'a']);
      assert.equal(manifest(dirs[where], id).items[0].status, 'complete');
      assert.ok(fs.readFileSync(path.join(dirs[where], 'STATE.md'), 'utf8').includes(item));
      assert.deepEqual(snapshot(dirs.a), before);
    }
  });

  test('row 11: a batch with modes elsewhere or an id in two other scopes is refused with the places; own scope wins', (t) => {
    const project = twoStreams(t);
    const dirs = scopes(project);
    const stored = createBatch(project, ['validate'], { ws: 'b' });
    const namesB = (place) => place.replaceAll('\\', '/').includes('/workstreams/b');
    const elsewhere = refused(project, initResume(stored, ['--ws', 'a']), 'batch_scope_conflict');
    assert.ok(elsewhere.error.places.some(namesB), elsewhere.output);

    const id = createOldBatch(project);
    fs.cpSync(batchDir(dirs.root, id), batchDir(dirs.b, id), { recursive: true });
    const twice = refused(project, initResume(id, ['--ws', 'a']), 'batch_scope_conflict');
    assert.equal(twice.error.places.length, 2, twice.output);
    assert.ok(twice.error.places.some(namesB), twice.output);

    fs.cpSync(batchDir(dirs.root, id), batchDir(dirs.a, id), { recursive: true });
    const init = ok(project, initResume(id, ['--ws', 'a']));
    assert.ok(init.quick_batches_dir.endsWith('/workstreams/a/quick-batches'), init.quick_batches_dir);
  });

  test('row 12: the search never leaves the project of GSD_PROJECT', (t) => {
    const project = twoStreams(t);
    const id = createOldBatch(project);
    const inner = path.join(project.planning, 'proj');
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(inner, 'ROADMAP.md'), '# Roadmap\n');
    refused(project, initResume(id), 'batch_not_found', { env: { GSD_PROJECT: 'proj' } });
  });

  test('row 13: a workstream that does not exist is refused, and no folder is made', (t) => {
    const project = twoStreams(t);
    refused(project, ['run', 'start', 'quick-batch', '--stdin'], 'invalid_argument', { input: `--ws x\n${TASKS}` });
    refused(project, ['query', 'init.quick-batch', '--ws', 'x'], 'invalid_argument');
    assert.ok(!fs.existsSync(path.join(project.planning, 'workstreams', 'x')));
  });
});

describe('#7888: complete creates the Quick Tasks Completed section', () => {
  const heading = /^## Quick Tasks Completed[ \t]*\r?$/gm;
  const readState = (project) => fs.readFileSync(path.join(project.planning, 'STATE.md'), 'utf8');

  test('row 14: a STATE.md without the section gets one, with the row, and keeps its line ends', (t) => {
    const states = {
      lf: '# State\n\nCurrent Phase: 1\n',
      crlf: '# State\r\n\r\nCurrent Phase: 1\r\n',
      'no final line break': '# State\n\nCurrent Phase: 1',
      blockers: '# State\n\n## Accumulated Context\n\n### Blockers/Concerns\n\n- none\n',
      fenced: '# State\n\n```md\n## Quick Tasks Completed\n```\n',
      commented: '# State\n\n<!--\n## Quick Tasks Completed\n-->\n',
    };
    for (const [name, state] of Object.entries(states)) {
      const project = makeProject(t, { state });
      const id = createBatch(project);
      const item = manifest(project.planning, id).items[0].quick_id;
      ok(project, completeArgs(project.planning, id));
      const after = readState(project);
      const hidden = name === 'fenced' || name === 'commented';
      assert.equal((after.match(heading) ?? []).length, hidden ? 2 : 1, `${name}: ${after}`);
      assert.ok(after.includes(item), `${name}: ${after}`);
      if (hidden) assert.ok(after.includes(state.slice('# State\n\n'.length).trim()), `${name}: ${after}`);
      if (name === 'crlf') assert.doesNotMatch(after, /(^|[^\r])\n/, name);
      else assert.doesNotMatch(after, /\r/, name);
      if (name === 'blockers') assert.ok(after.includes('### Blockers/Concerns\n\n- none'), after);
      assert.equal(manifest(project.planning, id).items[0].status, 'complete', name);
    }
  });

  test('row 15: a second complete adds a row to the same section', (t) => {
    const project = makeProject(t, { state: '# State\n' });
    const id = createBatch(project);
    ok(project, completeArgs(project.planning, id, 0));
    ok(project, completeArgs(project.planning, id, 1));
    const after = readState(project);
    assert.equal((after.match(heading) ?? []).length, 1, after);
    for (const item of manifest(project.planning, id).items) assert.ok(after.includes(item.quick_id), after);
  });

  test('row 16: an absent STATE.md is refused, and quick-tasks-append still needs a section', (t) => {
    const project = makeProject(t, { state: null });
    const id = createBatch(project);
    refused(project, completeArgs(project.planning, id));
    assert.equal(manifest(project.planning, id).items[0].status, 'pending');
    assert.ok(!fs.existsSync(path.join(project.planning, 'STATE.md')));
    fs.writeFileSync(path.join(project.planning, 'STATE.md'), '# State\n');
    refused(project, ['quick-tasks-append', '--task', 'x']);
    assert.equal(readState(project), '# State\n');
  });
});

describe('#7888: the tasks and the run reach the batch', () => {
  test('row 21: create --run of one task is refused, and a list with CRLF gives the tasks of create --file', (t) => {
    const project = makeProject(t);
    const one = startRun(project, 'quick-batch', '- only one');
    refused(project, ['quick-batch', 'create', '--run', one], 'usage');
    assert.deepEqual(batchIds(project.planning), []);
    const text = '- say "a b" $(x)\r\n-\tuse `y`';
    const run = startRun(project, 'quick-batch', text);
    const fromRun = ok(project, ['quick-batch', 'create', '--run', run]).batch_id;
    const fromFile = ok(project, ['quick-batch', 'create', '--file', path.join(project.planning, taskFile(project, text))]).batch_id;
    const descriptions = (id) => manifest(project.planning, id).items.map((item) => item.description);
    assert.deepEqual(descriptions(fromRun), descriptions(fromFile));
  });

  test('row 22, property: the descriptions of the manifest are those of the typed text', (t) => {
    const project = makeProject(t);
    const ctx = resolveProjectContext(project.root);
    const clock = makeFakeClock(Date.parse('2026-03-01T00:00:00.000Z'));
    const word = fc.string({ unit: fc.constantFrom('a', 'Z', '7', '.', '$', '(', ')', '`', '"', "'", '-'), minLength: 1, maxLength: 6 })
      .map((w) => `w${w}`);
    const task = fc.array(word, { minLength: 1, maxLength: 4 }).map((words) => words.join(' '));
    fc.assert(fc.property(fc.array(task, { minLength: 2, maxLength: 5 }), (tasks) => {
      const text = tasks.map((line) => `- ${line}`).join('\n');
      const started = runContext.startRun(ctx, { workflow: 'quick-batch', text, clock });
      assert.equal(started.ok, true, JSON.stringify(started));
      const items = quickBatch.parseTaskList(started.value.values.tasks);
      assert.equal(items.ok, true, JSON.stringify(items));
      const made = quickBatch.createBatch(ctx, items.value);
      assert.equal(made.ok, true, JSON.stringify(made));
      const stored = batchIds(project.planning).map((id) => manifest(project.planning, id));
      const [newest] = stored.filter((m) => m.items[0].quick_id === made.value.manifest.items[0].quick_id);
      assert.deepEqual(newest.items.map((item) => item.description), tasks);
    }), { numRuns: 25 });
  });

  const putList = (file, label) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `- ${label} one\n- ${label} two\n`);
    return file;
  };
  /** The batch that `--file` makes from the typed flags holds the list with `label`. */
  function assertListRead(project, flags, label, { ws } = {}) {
    const extra = ws ? ['--ws', ws] : [];
    const run = startRun(project, 'quick-batch', `${ws ? `--ws ${ws} ` : ''}${flags}`);
    const id = ok(project, ['quick-batch', 'create', '--run', run, ...extra]).batch_id;
    const planning = ws ? path.join(project.planning, 'workstreams', ws) : project.planning;
    assert.equal(manifest(planning, id).items[0].description, `${label} one`, flags);
  }
  /** `--file` is refused as today (a path that leaves .planning, or a file that is not there), and no batch is made. */
  function assertFileRefused(project, typed) {
    const run = startRun(project, 'quick-batch', `--file ${typed}`);
    refused(project, ['quick-batch', 'create', '--run', run], 'usage');
    assert.deepEqual(batchIds(project.planning), [], typed);
  }

  test('row 23: --file is read below .planning first, then below the root, and is never removed (#7474)', (t) => {
    const project = makeProject(t);
    const plain = putList(path.join(project.planning, 'p.md'), 'plain');
    putList(path.join(project.planning, 'both.md'), 'planning');
    putList(path.join(project.root, 'both.md'), 'root');
    const spaced = putList(path.join(project.planning, 'my lists', 'two words.md'), 'spaced');
    // A path from the project root, into .planning/, is the documented form.
    for (const [flags, label] of [
      ['--file p.md', 'plain'],
      ['--file=p.md', 'plain'],
      ['--file="p.md"', 'plain'],
      ['--file .planning/p.md', 'plain'],
      [`--file "${plain}"`, 'plain'],
      ['--file both.md', 'planning'],
      ['--file .planning/both.md', 'planning'],
      ["--file 'my lists/two words.md'", 'spaced'],
      ['--file ".planning/my lists/two words.md"', 'spaced'],
      [`--file "${spaced}"`, 'spaced'],
    ]) assertListRead(project, flags, label);
    for (const file of [plain, spaced]) assert.ok(fs.existsSync(file), file);
  });

  test('row 23: --file in a workstream is read below .planning (#7474)', (t) => {
    const project = makeProject(t, { workstreams: ['foo'] });
    putList(path.join(project.planning, 'workstreams', 'foo', 'scoped.md'), 'scoped');
    putList(path.join(project.planning, 'p.md'), 'plain');
    assertListRead(project, '--file .planning/workstreams/foo/scoped.md', 'scoped', { ws: 'foo' });
    assertListRead(project, '--file .planning/p.md', 'plain', { ws: 'foo' });
    assertListRead(project, '--file p.md', 'plain', { ws: 'foo' });
  });

  test('row 23: --file outside .planning, or not there, is refused and makes no batch (#7474)', (t) => {
    const project = makeProject(t);
    const readme = putList(path.join(project.root, 'README.md'), 'readme');
    for (const typed of ['README.md', `"${readme}"`, '.planning/../README.md', 'nope.md']) assertFileRefused(project, typed);
    assert.ok(fs.existsSync(readme));
  });

  test('row 23: a link in .planning that points outside is refused and makes no batch (#7474)', (t) => {
    const project = makeProject(t);
    const outside = putList(path.join(project.home, 'outside.md'), 'outside');
    try {
      fs.symlinkSync(outside, path.join(project.planning, 'link.md'), 'file');
    } catch (error) {
      t.skip(`this host cannot make a file link: ${error.code}`);
      return;
    }
    for (const typed of ['link.md', '.planning/link.md']) assertFileRefused(project, typed);
    assert.ok(fs.existsSync(outside));
  });

  test('row 26: create --run again gives the same batch and makes no second folder', (t) => {
    const project = makeProject(t);
    const run = startRun(project, 'quick-batch', TASKS);
    const first = ok(project, ['quick-batch', 'create', '--run', run]).batch_id;
    assert.equal(ok(project, ['run', 'get', '--run', run, 'batch_id']), first);
    startRun(project, 'quick-batch', `--run ${run}`);
    assert.equal(ok(project, ['quick-batch', 'create', '--run', run]).batch_id, first);
    assert.deepEqual(batchIds(project.planning), [first]);
  });

  test('the verbs of a run take the batch id from it, and give one item its folder', (t) => {
    const project = makeProject(t);
    const run = startRun(project, 'quick-batch', TASKS);
    const id = ok(project, ['quick-batch', 'create', '--run', run]).batch_id;
    const [first] = manifest(project.planning, id).items;
    const item = ok(project, ['quick-batch', 'item', '--run', run, '--quick-id', first.quick_id]);
    assert.equal(item.quick_id, first.quick_id);
    assert.equal(item.description, 'first task');
    assert.equal(item.slug, 'first-task');
    assert.ok(item.item_dir.endsWith(`/.planning/quick/${first.quick_id}-first-task`), item.item_dir);
    ok(project, ['quick-batch', 'resume', '--run', run]);
    ok(project, ['quick-batch', 'update', '--run', run, '--updates', '[]']);
    ok(project, ['quick-batch', 'complete', '--run', run, '--quick-id', first.quick_id, '--commit', 'abc1234']);
    assert.equal(manifest(project.planning, id).items[0].status, 'complete');
    assert.ok(fs.readFileSync(path.join(project.planning, 'STATE.md'), 'utf8').includes(`${first.quick_id}-first-task`));
  });

  test('effective-concurrency takes --jobs from the run, and merge-manifest takes the batch id', (t) => {
    const project = makeProject(t);
    const run = startRun(project, 'quick-batch', `--jobs 1 ${TASKS}`);
    ok(project, ['quick-batch', 'create', '--run', run]);
    const wave = ['quick-batch', 'effective-concurrency', '--task-count', '4', '--capacity', '8', '--isolation', 'harness-worktree'];
    // With --jobs auto the capacity alone bounds the wave; the run's --jobs 1 lowers it.
    assert.equal(ok(project, [...wave, '--jobs', 'auto']).concurrency, 8);
    assert.equal(ok(project, [...wave, '--run', run]).concurrency, 1);
    const made = ok(project, ['quick-batch', 'merge-manifest', '--run', run, '--eligible', '[]']);
    assert.equal(typeof made.manifest_path, 'string');
    assert.deepEqual(made.missing, []);
    cleanup(path.dirname(made.manifest_path));
  });

  test('row 34: the run of a batch carries --ws only in a workstream', (t) => {
    const project = makeProject(t, { workstreams: ['a'] });
    for (const [typed, args] of [['', ''], ['--ws a', ' --ws a']]) {
      const run = startRun(project, 'quick-batch', `${typed}\n${TASKS}`);
      assert.equal(ok(project, ['run', 'get', '--run', run]).derived.workstream_args, args);
      const line = String(ok(project, ['run', 'resume-command', '--run', run]));
      assert.equal(line.includes('--ws a'), args !== '', line);
    }
  });

  test('row 35: parse-args by hand prints what it printed before', (t) => {
    const project = makeProject(t);
    assert.deepEqual(ok(project, ['quick-batch', 'parse-args', '--stdin'], { input: '--jobs 2 --validate --resume b1\n' }),
      { jobs: 2, validate: true, research: false, resume: 'b1' });
  });

  test('row 40: the grammar, QUICK_BATCH_MODES and the section manifest name the same modes', (t) => {
    const project = makeProject(t);
    const run = startRun(project, 'quick-batch', TASKS);
    const { values } = ok(project, ['run', 'get', '--run', run]);
    const modes = [...quickBatch.QUICK_BATCH_MODES].sort();
    assert.deepEqual(Object.keys(values).filter((key) => typeof values[key] === 'boolean').sort(), modes);
    const sections = require('../gsd-core/workflows/section-manifest.json');
    const entries = (sections.workflows ?? sections)['quick-batch'];
    assert.deepEqual(entries.map((entry) => entry.when.replace(/^flag:--/, '')).sort(), modes);
  });
});

/** A batch of a run in a repository whose HEAD is the base of the batch. */
function batchInRepository(t) {
  const project = makeProject(t, { git: true });
  const run = startRun(project, 'quick-batch', TASKS);
  const id = ok(project, ['quick-batch', 'create', '--run', run]).batch_id;
  return { project, run, id };
}

describe('#7888: a run is checked against the HEAD of the checkout (REQ-QB-12)', () => {
  for (const verb of ['create', 'resume']) {
    test(`${verb} --run of a batch whose base diverged is refused`, (t) => {
      const { project, run } = batchInRepository(t);
      gitIn(project, ['checkout', '-q', '--orphan', 'other']);
      gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'other']);
      const { error } = refused(project, ['quick-batch', verb, '--run', run], 'usage');
      assert.ok(error.message.includes(gitIn(project, ['rev-parse', 'HEAD'])), error.message);
    });
  }

  test('a HEAD that the batch recorded itself is accepted by create and resume', (t) => {
    const { project, run, id } = batchInRepository(t);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'of the batch']);
    ok(project, ['quick-batch', 'update', '--run', run, '--record-head']);
    assert.equal(ok(project, ['quick-batch', 'create', '--run', run]).batch_id, id);
    assert.equal(ok(project, ['quick-batch', 'resume', '--run', run]).manifest.batch_id, id);
  });

  test('a commit that the batch did not record stops neither create nor resume', (t) => {
    const { project, run, id } = batchInRepository(t);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'on top']);
    assert.equal(ok(project, ['quick-batch', 'create', '--run', run]).batch_id, id);
    assert.equal(ok(project, ['quick-batch', 'resume', '--run', run]).manifest.batch_id, id);
  });

  test('a HEAD reset below the recorded head is refused', (t) => {
    const { project, run } = batchInRepository(t);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'of the batch']);
    ok(project, ['quick-batch', 'update', '--run', run, '--record-head']);
    gitIn(project, ['reset', '-q', '--hard', 'HEAD~1']);
    refused(project, ['quick-batch', 'resume', '--run', run], 'usage');
  });

  test('an empty base revision is refused', (t) => {
    const { project, run } = batchInRepository(t);
    refused(project, ['quick-batch', 'resume', '--run', run, '--current-base-revision', ''], 'usage');
  });

  test('the command that the refusal of a workstream batch prints is accepted as printed', (t) => {
    const project = makeProject(t, { git: true, workstreams: ['a'] });
    const run = startRun(project, 'quick-batch', `--ws a\n${TASKS}`);
    ok(project, ['quick-batch', 'create', '--run', run]);
    gitIn(project, ['checkout', '-q', '--orphan', 'other']);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'other']);
    const { error } = refused(project, ['quick-batch', 'resume', '--run', run], 'usage');
    const printed = /`(quick-batch update [^`]+)`/.exec(error.message);
    assert.ok(printed, error.message);
    ok(project, printed[1].split(' '));
    ok(project, ['quick-batch', 'resume', '--run', run]);
  });

  test('update takes --record-head or --head-revision, not both', (t) => {
    const { project, run, id } = batchInRepository(t);
    const before = manifest(project.planning, id);
    gitIn(project, ['commit', '-q', '--allow-empty', '-m', 'of the batch']);
    const head = gitIn(project, ['rev-parse', 'HEAD']);
    refused(project, ['quick-batch', 'update', '--run', run, '--record-head', '--head-revision', head], 'usage');
    assert.deepEqual(manifest(project.planning, id), before);
  });
});

describe('#7888: quick-batch update writes no value that the loader refuses', () => {
  const rawManifest = (project, id) => fs.readFileSync(manifestPath(project.planning, id), 'utf8');
  const updateFirst = (project, id, fields) => ['quick-batch', 'update', '--batch', id, '--updates',
    JSON.stringify([{ quickId: manifest(project.planning, id).items[0].quick_id, ...fields }])];

  for (const [field, value] of [
    ['dispatchedWorktree', 5],
    ['dispatchedBranch', ['qb/first']],
    ['dispatchedBase', { sha: 'aaaa111' }],
    ['dependsOn', [5]],
    ['plannedFiles', [5]],
  ]) {
    test(`${field} of a wrong type is refused, and the batch still loads`, (t) => {
      const project = makeProject(t);
      const id = createBatch(project);
      const before = rawManifest(project, id);
      refused(project, updateFirst(project, id, { [field]: value }), 'usage');
      assert.equal(rawManifest(project, id), before);
      ok(project, ['quick-batch', 'resume', '--batch', id]);
    });
  }

  test('a string is written and null clears it', (t) => {
    const project = makeProject(t);
    const id = createBatch(project);
    for (const value of ['qb/first', null]) {
      ok(project, updateFirst(project, id, { dispatchedWorktree: value, dispatchedBranch: value, dispatchedBase: value }));
      const [item] = manifest(project.planning, id).items;
      assert.deepEqual([item.dispatched_worktree, item.dispatched_branch, item.dispatched_base], [value, value, value]);
    }
  });
});

describe('#7888: quick-batch update takes its updates from a file in .planning', () => {
  const batchWithFile = (t, place) => {
    const project = makeProject(t);
    const run = startRun(project, 'quick-batch', TASKS);
    const id = ok(project, ['quick-batch', 'create', '--run', run]).batch_id;
    const quickId = manifest(project.planning, id).items[0].quick_id;
    const file = path.join(project.root, place, 'updates.json');
    fs.writeFileSync(file, JSON.stringify([{ quickId, dispatchedBranch: 'qb/first' }]));
    return { project, run, file, read: () => manifest(project.planning, id).items[0].dispatched_branch };
  };

  test('a file in .planning changes the items', (t) => {
    const { project, run, file, read } = batchWithFile(t, '.planning');
    ok(project, ['quick-batch', 'update', '--run', run, '--updates-file', file]);
    assert.equal(read(), 'qb/first');
  });

  test('a file outside .planning is refused and changes nothing', (t) => {
    const { project, run, file, read } = batchWithFile(t, '.');
    refused(project, ['quick-batch', 'update', '--run', run, '--updates-file', file], 'usage');
    assert.equal(read(), null);
  });

  test('an empty file is refused', (t) => {
    const { project, run, file } = batchWithFile(t, '.planning');
    fs.writeFileSync(file, '');
    const { error } = refused(project, ['quick-batch', 'update', '--run', run, '--updates-file', file], 'usage');
    assert.ok(error.message.includes('--updates-file is not valid JSON'), error.message);
    assert.ok(error.message.includes('empty or invalid input'), error.message);
  });
});

describe('#7888: a task list has one source', () => {
  test('--file beside a list in the text is refused', (t) => {
    const project = makeProject(t);
    taskFile(project);
    refused(project, ['run', 'start', 'quick-batch', '--stdin'], 'flag_conflict', { input: `--file .planning/tasks.md\n${TASKS}` });
  });
});

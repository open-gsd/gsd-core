'use strict';

/**
 * #7877 (ADR-7874 D1 to D4): the run context module. The argument grammar of each workflow, the run record with
 * its trust rules, and the values that a read computes. Matrix: .gsd/phase/feat-7877-run-context/50-test-matrix.md.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { createTempProject, createTempGitProject, createTempDir, cleanup, toPosixPath } = require('./helpers.cjs');
const { runGit } = require('./helpers/process-seam.cjs');
const { makeFakeClock } = require('./helpers/clock.cjs');

const runContext = require('../gsd-core/bin/lib/run-context.cjs');
const quickBatch = require('../gsd-core/bin/lib/quick-batch.cjs');
const { routeRunCommand } = require('../gsd-core/bin/lib/run-command-router.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { ERROR_REASON, captureStdoutMaybeSync, resolveAtFileOutput } = require('../gsd-core/bin/lib/io.cjs');
const init = require('../gsd-core/bin/lib/init.cjs');

const { parseArguments, startRun, readRun, runValue, setRunValue, listRuns, endRun, resumeCommand, substituteRunRefs } =
  runContext;

const START = Date.parse('2026-03-01T00:00:00.000Z');
const ALL_REASONS = new Set(Object.values(ERROR_REASON));
const WORKFLOWS = ['add-backlog', 'add-phase', 'insert-phase', 'edit-phase', 'remove-phase', 'mvp-phase'];

function value(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
}

function reasonOf(result) {
  assert.equal(result.ok, false, JSON.stringify(result));
  return result.reason;
}

function parsed(workflow, text) {
  return value(parseArguments(workflow, text));
}

function writeRoadmap(root, numbers = ['5', '15']) {
  const body = numbers.map((n) => `### Phase ${n}: Name ${n}\n\n**Goal:** g\n`).join('\n');
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), `# Roadmap\n\n${body}`);
}

function phaseFolder(root, name, planning = '.planning') {
  const dir = path.join(root, planning, 'phases', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const runsDir = (root) => path.join(root, '.planning', 'runs');
const recordPath = (root, id) => path.join(runsDir(root), `${id}.json`);
const readRecord = (root, id) => JSON.parse(fs.readFileSync(recordPath(root, id), 'utf8'));
const writeRecord = (root, id, record) => fs.writeFileSync(recordPath(root, id), JSON.stringify(record));
const recordFiles = (root) => (fs.existsSync(runsDir(root))
  ? fs.readdirSync(runsDir(root)).filter((n) => n.endsWith('.json'))
  : []);

describe('run context: the argument grammar (#7877)', () => {
  test('row 1: a backlog entry without a description is missing_argument', () => {
    for (const text of ['', '   ', '--backlog', '""']) {
      assert.equal(reasonOf(parseArguments('add-backlog', text)), 'missing_argument', JSON.stringify(text));
    }
  });

  test('row 5: the workstream is read in each spelling', () => {
    for (const text of ['--ws foo "new thing"', '"new thing --ws foo"', 'new thing --ws=foo', '"--ws" foo new thing']) {
      const got = parsed('add-phase', text);
      assert.equal(got.ws, 'foo', text);
      assert.equal(got.values.description, 'new thing', text);
    }
  });

  test('a quoted description beside a flag or a phase loses its one pair of quotes', () => {
    for (const [workflow, text, expected] of [
      ['add-phase', '"Support the users\'" --ws foo', "Support the users'"],
      ['add-backlog', '--backlog "GraphQL API layer"', 'GraphQL API layer'],
      ['insert-phase', '--insert 3 "Fix auth race condition"', 'Fix auth race condition'],
      ['add-phase', '--ws foo say "hi"', 'say "hi"'],
      ['add-phase', '"\'x\'"', "'x'"],
    ]) {
      assert.equal(parsed(workflow, text).values.description, expected, text);
    }
  });

  test('row 6 and 7: a value flag without a value, and twice', () => {
    for (const text of ['x --ws', 'x --ws=', 'x --ws --run']) {
      assert.equal(reasonOf(parseArguments('add-phase', text)), 'flag_needs_value', text);
    }
    assert.equal(reasonOf(parseArguments('add-phase', 'x --ws a --ws b')), 'flag_conflict');
    assert.equal(reasonOf(parseArguments('add-phase', 'x --ws ../up')), 'invalid_argument');
  });

  test('row 8 to 10: an unknown --word is text only where the workflow takes text', () => {
    assert.equal(parsed('add-phase', 'Fix --foo handling').values.description, 'Fix --foo handling');
    assert.equal(reasonOf(parseArguments('edit-phase', '5 --froce')), 'unknown_flag');
    assert.equal(reasonOf(parseArguments('edit-phase', '5 and more')), 'unexpected_argument');
  });

  test('row 11: quotes, $(x), backticks, umlauts and an end line stay text', () => {
    const text = 'say "a b" then $(x) and `y` über it\'s\nGSD_ARGS_END\tdone';
    assert.equal(
      parsed('add-phase', text).values.description,
      'say "a b" then $(x) and `y` über it\'s GSD_ARGS_END done',
    );
  });

  test('row 12 and 13: insert-phase takes the sibling flag anywhere and needs a description', () => {
    for (const text of ['15.2 --sibling x', '--sibling 15.2 x', '--insert 15.2 x --sibling', '15.2 "--sibling" x']) {
      const got = parsed('insert-phase', text);
      assert.deepEqual(got.values, { after: '15.2', description: 'x', sibling: true }, text);
    }
    assert.equal(reasonOf(parseArguments('insert-phase', '15')), 'missing_argument');
    assert.equal(reasonOf(parseArguments('insert-phase', '--nope 15 x')), 'unknown_flag');
    assert.equal(parsed('insert-phase', '15 x --nope').values.description, 'x --nope');
    assert.equal(reasonOf(parseArguments('insert-phase', '15 --nope x')), 'invalid_argument');
  });

  test('row 14: the word "phase" before a phase is dropped, and a phase is one plain token', () => {
    assert.equal(parsed('remove-phase', '--remove phase 17').values.phase, '17');
    assert.equal(parsed('remove-phase', 'Phase "17"').values.phase, '17');
    assert.equal(reasonOf(parseArguments('remove-phase', '$(x)')), 'invalid_argument');
    assert.equal(reasonOf(parseArguments('remove-phase', '')), 'missing_argument');
  });

  test('row 23a: a text value that starts with "-" is refused', () => {
    assert.equal(reasonOf(parseArguments('add-phase', '--foo support')), 'invalid_argument');
    assert.equal(reasonOf(parseArguments('add-phase', '-- --ws support')), 'invalid_argument');
  });

  test('a first "--" ends the flags, and the entry flag is dropped only as the first token', () => {
    assert.deepEqual(parsed('add-phase', '-- use --ws here').values, { description: 'use --ws here' });
    assert.equal(parsed('add-backlog', '--backlog keep --backlog').values.description, 'keep --backlog');
  });

  test('flags of mvp-phase, with defaults', () => {
    assert.deepEqual(parsed('mvp-phase', '8').values, { phase: '8' });
    assert.deepEqual(parsed('mvp-phase', '--force 8 --text').values, { phase: '8', force: true, text: true });
    assert.equal(reasonOf(parseArguments('mvp-phase', '8 --force=yes')), 'invalid_argument');
  });

  test('an unknown workflow is unknown_workflow', () => {
    assert.equal(reasonOf(parseArguments('ship', 'x')), 'unknown_workflow');
    assert.equal(reasonOf(parseArguments('__proto__', 'x')), 'unknown_workflow');
  });

  test('64 KiB minus one and exact pass, plus one is refused', () => {
    const max = runContext.MAX_TEXT_BYTES;
    assert.equal(max, 65536);
    for (const size of [max - 1, max]) {
      assert.equal(parsed('add-phase', 'a'.repeat(size)).values.description.length, size);
    }
    assert.equal(reasonOf(parseArguments('add-phase', 'a'.repeat(max + 1))), 'invalid_argument');
  });

  test('property: text without a declared flag comes back with single spaces', () => {
    const word = fc.string({ unit: fc.constantFrom('a', 'Z', '7', '.', '$', '(', ')', '`', 'ü', ';', '|'), minLength: 1, maxLength: 8 });
    const space = fc.constantFrom(' ', '  ', '\n', '\t', ' \n ');
    fc.assert(fc.property(fc.array(fc.tuple(word, space), { minLength: 1, maxLength: 12 }), (pairs) => {
      const text = pairs.map(([w, s]) => w + s).join('');
      assert.equal(parsed('add-phase', text).values.description, pairs.map(([w]) => w).join(' '));
    }));
  });

  test('property: parse never throws, it returns a value or a listed reason', () => {
    const piece = fc.oneof(
      fc.constantFrom('--ws', '--run', '--force', '--sibling', '--text', '--', '"', "'", '=', 'phase', '12A', ' '),
      fc.string({ maxLength: 6 }),
    );
    fc.assert(fc.property(fc.constantFrom(...WORKFLOWS), fc.array(piece, { maxLength: 10 }), (workflow, pieces) => {
      const result = parseArguments(workflow, pieces.join(' '));
      if (!result.ok) assert.ok(ALL_REASONS.has(result.reason), JSON.stringify(result));
    }));
  });
});

describe('run context: the record (#7877)', () => {
  let root;
  let ctx;
  let clock;
  const start = (workflow, text, more = {}) => startRun(ctx, { workflow, text, clock, ...more });

  beforeEach(() => {
    root = createTempProject('gsd-run-');
    writeRoadmap(root);
    ctx = resolveProjectContext(root);
    clock = makeFakeClock(START);
  });
  afterEach(() => cleanup(root));

  test('a new run writes one record, mode 0600, under an ignored folder', () => {
    const run = value(start('edit-phase', '5'));
    assert.match(run.run, /^edit-phase-[0-9a-f]{16}$/);
    assert.equal(run.resumed, false);
    assert.deepEqual(run.values, { phase: '5', force: false });
    const record = readRecord(root, run.run);
    assert.equal(record.schema, 1);
    assert.equal(record.workstream, null);
    assert.equal(record.started, new Date(START).toISOString());
    assert.equal(fs.readFileSync(path.join(runsDir(root), '.gitignore'), 'utf8').trim(), '*');
    if (process.platform !== 'win32') assert.equal(fs.statSync(recordPath(root, run.run)).mode & 0o777, 0o600);
  });

  test('row 23: without .planning nothing is created', () => {
    const bare = createTempDir('gsd-run-bare-');
    try {
      const result = startRun(resolveProjectContext(bare), { workflow: 'add-phase', text: 'x', clock });
      assert.equal(result.ok, false);
      assert.deepEqual(fs.readdirSync(bare), []);
    } finally {
      cleanup(bare);
    }
  });

  test('a wrong argument writes no record', () => {
    assert.equal(reasonOf(start('edit-phase', '5 --froce')), 'unknown_flag');
    assert.deepEqual(recordFiles(root), []);
  });

  test('row 16: --run with the same arguments continues the run', () => {
    const first = value(start('insert-phase', '15 --sibling x'));
    for (const text of [`15 --sibling x --run ${first.run}`, `--run ${first.run}`, `015 --run ${first.run}`]) {
      const again = value(start('insert-phase', text));
      assert.equal(again.run, first.run, text);
      assert.equal(again.resumed, true, text);
      assert.deepEqual(again.values, first.values, text);
    }
    assert.equal(recordFiles(root).length, 1);
  });

  test('row 17: --run with a different value is resume_conflict and changes nothing', () => {
    const first = value(start('edit-phase', '5'));
    const before = fs.readFileSync(recordPath(root, first.run), 'utf8');
    for (const text of [`15 --run ${first.run}`, `5 --force --run ${first.run}`]) {
      assert.equal(reasonOf(start('edit-phase', text)), 'resume_conflict', text);
    }
    assert.equal(reasonOf(start('remove-phase', `5 --run ${first.run}`)), 'resume_conflict');
    assert.equal(fs.readFileSync(recordPath(root, first.run), 'utf8'), before);
  });

  test('--run without a record starts a new run, or names the open run of the same phase', () => {
    const lost = 'edit-phase-0123456789abcdef';
    const fresh = value(start('edit-phase', `5 --run ${lost}`));
    assert.notEqual(fresh.run, lost);
    assert.equal(fresh.resumed, false);
    assert.equal(fresh.notices.length, 1);
    const result = start('edit-phase', `05 --run ${lost}`);
    assert.equal(reasonOf(result), 'run_not_found');
    assert.ok(result.message.includes(fresh.run), result.message);
    const second = value(start('edit-phase', '5'));
    assert.ok(second.notices.join('\n').includes(fresh.run), JSON.stringify(second.notices));
  });

  test('row 19: an id with "../" or an unknown workflow is run_not_found, and no path is built', () => {
    for (const id of ['../x', 'edit-phase-../../../etc', 'ship-0123456789abcdef', 'edit-phase-0123456789ABCDEF',
      'edit-phase-0123456789abcde', 'edit-phase-0123456789abcdef0']) {
      assert.equal(reasonOf(readRun(ctx, id)), 'run_not_found', id);
    }
  });

  test('row 18: a damaged or foreign record is run_unusable', () => {
    const { run } = value(start('mvp-phase', '5'));
    const good = readRecord(root, run);
    const bad = [
      { ...good, schema: 2 },
      { ...good, run: 'mvp-phase-0000000000000000' },
      { ...good, workflow: 'edit-phase' },
      { ...good, workstream: 'other' },
      { ...good, values: { ...good.values, phase: '$(x)' } },
      { ...good, values: { ...good.values, force: 'yes' } },
      { ...good, values: { ...good.values, extra: 1 } },
      { ...good, steps: { user_story: '-x' } },
      { ...good, steps: { other: 'x' } },
      { ...good, phase_folder: '../x' },
      { ...good, changed: 'yesterday' },
    ];
    for (const record of bad) {
      writeRecord(root, run, record);
      assert.equal(reasonOf(readRun(ctx, run)), 'run_unusable', JSON.stringify(record));
    }
    fs.writeFileSync(recordPath(root, run), JSON.stringify(good).slice(0, 20));
    assert.equal(reasonOf(readRun(ctx, run)), 'run_unusable');
    assert.equal(reasonOf(start('mvp-phase', `5 --run ${run}`)), 'run_unusable');
    assert.deepEqual(value(listRuns(ctx)), []);
  });

  test('a link as record or as folder is refused', { skip: process.platform === 'win32' }, () => {
    const { run } = value(start('edit-phase', '5'));
    const outside = path.join(root, 'outside.json');
    fs.renameSync(recordPath(root, run), outside);
    fs.symlinkSync(outside, recordPath(root, run));
    assert.equal(reasonOf(readRun(ctx, run)), 'run_unusable');
    fs.unlinkSync(recordPath(root, run));
    fs.renameSync(outside, recordPath(root, run));
    const moved = path.join(root, 'runs-elsewhere');
    fs.renameSync(runsDir(root), moved);
    fs.symlinkSync(moved, runsDir(root));
    assert.equal(reasonOf(readRun(ctx, run)), 'run_unusable');
    assert.equal(reasonOf(start('edit-phase', '15')), 'run_unusable');
  });

  test('a record that git tracks is refused', () => {
    const repo = createTempGitProject('gsd-run-git-');
    try {
      writeRoadmap(repo);
      const repoCtx = resolveProjectContext(repo);
      const { run } = value(startRun(repoCtx, { workflow: 'edit-phase', text: '5', clock }));
      assert.equal(value(readRun(repoCtx, run)).record.run, run);
      assert.equal(runGit(['add', '-f', `.planning/runs/${run}.json`], { cwd: repo }).exitCode, 0);
      assert.equal(reasonOf(readRun(repoCtx, run)), 'run_unusable');
      assert.deepEqual(value(listRuns(repoCtx)), []);
    } finally {
      cleanup(repo);
    }
  });

  test('a record unchanged for 30 days is removed by the next start', () => {
    const limit = runContext.RETENTION_MS;
    assert.equal(limit, 30 * 24 * 60 * 60 * 1000);
    const old = value(start('edit-phase', '5')).run;
    clock.advance(limit - 1);
    value(start('add-phase', 'x'));
    assert.ok(fs.existsSync(recordPath(root, old)));
    clock.advance(1);
    value(start('add-phase', 'x'));
    assert.ok(fs.existsSync(recordPath(root, old)));
    clock.advance(1);
    value(start('add-phase', 'x'));
    assert.ok(!fs.existsSync(recordPath(root, old)));
  });

  test('run set stores declared keys only, and keeps the rest of the record', () => {
    const { run } = value(start('mvp-phase', '5 --force'));
    assert.deepEqual(value(setRunValue(ctx, run, 'user_story', 'As a user, I want x\n', { clock })),
      { run, key: 'user_story', value: 'As a user, I want x' });
    assert.equal(value(runValue(ctx, run, 'user_story')), 'As a user, I want x');
    assert.equal(value(runValue(ctx, run, 'force')), true);
    assert.equal(reasonOf(setRunValue(ctx, run, 'phase', '6', { clock })), 'unknown_run_key');
    assert.equal(reasonOf(setRunValue(ctx, run, 'user_story', '--x', { clock })), 'invalid_argument');
    assert.equal(reasonOf(setRunValue(ctx, run, 'user_story', '  ', { clock })), 'missing_argument');
    assert.equal(reasonOf(setRunValue(ctx, run, 'user_story', 'a'.repeat(runContext.MAX_TEXT_BYTES + 1), { clock })),
      'invalid_argument');
    assert.equal(reasonOf(runValue(ctx, run, 'nope')), 'unknown_run_key');
  });

  test('run list shows each run, newest change first; run end removes one and then finds none', () => {
    const first = value(start('edit-phase', '5')).run;
    clock.advance(1000);
    const second = value(start('add-phase', 'x')).run;
    const list = value(listRuns(ctx));
    assert.deepEqual(list.map((r) => r.run), [second, first]);
    assert.equal(list[1].phase, '5');
    assert.equal(list[0].phase, null);
    assert.ok(list[1].resume_command.includes(first));
    assert.deepEqual(value(endRun(ctx, first)), { run: first, ended: true });
    assert.equal(reasonOf(endRun(ctx, first)), 'run_not_found');
  });

  test('the resume command gives the arguments, the kept flags and the run id', () => {
    const insert = value(start('insert-phase', '15 --sibling add "x y"'));
    assert.ok(value(resumeCommand(ctx, insert.run)).endsWith(`phase --insert 15 add "x y" --sibling --run ${insert.run}`));
    const edit = value(start('edit-phase', '5'));
    assert.ok(value(resumeCommand(ctx, edit.run)).endsWith(`phase --edit 5 --run ${edit.run}`));
  });

  test('a text that the resume command cannot carry is left out, and the run still continues', () => {
    const run = value(start('add-phase', '-- fix --ws handling'));
    const line = value(resumeCommand(ctx, run.run));
    assert.ok(line.endsWith(`phase --run ${run.run}`), line);
    assert.equal(value(start('add-phase', `--run ${run.run}`)).values.description, 'fix --ws handling');
  });

  test('a run of a workstream is found from the project, and keeps its workstream', () => {
    const wsDir = path.join(root, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(wsDir, { recursive: true });
    const run = value(start('edit-phase', '5 --ws alpha'));
    assert.equal(run.workstream, 'alpha');
    assert.ok(fs.existsSync(path.join(wsDir, 'runs', `${run.run}.json`)));
    assert.equal(value(readRun(ctx, run.run)).record.workstream, 'alpha');
    assert.equal(value(start('edit-phase', `--run ${run.run}`)).workstream, 'alpha');
    assert.equal(reasonOf(start('edit-phase', `--run ${run.run} --ws beta`)), 'resume_conflict');
    assert.equal(reasonOf(start('edit-phase', '5 --ws nowhere')), 'invalid_argument');
    assert.equal(reasonOf(start('edit-phase', '5 --ws alpha', { ws: 'beta' })), 'flag_conflict');
  });

  test('@run: is one pass over each argument', () => {
    const { run } = value(start('add-phase', 'keep @run:workstream_args here'));
    const loaded = value(readRun(ctx, run));
    assert.deepEqual(
      value(substituteRunRefs(ctx, loaded, ['@run:description', 'a @run:description and @run:description'])),
      ['keep @run:workstream_args here', 'a keep @run:workstream_args here and keep @run:workstream_args here'],
    );
    assert.equal(reasonOf(substituteRunRefs(ctx, loaded, ['@run:nope'])), 'unknown_run_key');
  });

  test('run start --stdin refuses a terminal', () => {
    const seen = [];
    const fail = (message, reason) => {
      seen.push(reason);
      throw new Error(message);
    };
    assert.throws(() => routeRunCommand({
      args: ['run', 'start', 'add-phase', '--stdin'], cwd: root, raw: false, error: fail, ctx, _stdin: { isTTY: true },
    }));
    assert.deepEqual(seen, ['missing_argument']);
    assert.deepEqual(recordFiles(root), []);
  });
});

describe('run context: derived values (#7877)', () => {
  let root;
  let ctx;
  let clock;
  const derived = (run) => value(runValue(ctx, run)).derived;
  const begin = (workflow, text) => value(startRun(ctx, { workflow, text, clock }));

  beforeEach(() => {
    root = createTempProject('gsd-run-derived-');
    writeRoadmap(root);
    ctx = resolveProjectContext(root);
    clock = makeFakeClock(START);
  });
  afterEach(() => cleanup(root));

  test('paths of the root run, with one folder', () => {
    phaseFolder(root, '05-name-5');
    const run = begin('edit-phase', '5');
    const planning = toPosixPath(path.join(ctx.projectRoot, '.planning'));
    assert.equal(run.derived.planning_root, planning);
    assert.equal(run.derived.roadmap_path, `${planning}/ROADMAP.md`);
    assert.equal(run.derived.state_path, `${planning}/STATE.md`);
    assert.equal(run.derived.phase_padded, '05');
    assert.equal(run.derived.phase_dir, `${planning}/phases/05-name-5`);
    assert.equal(run.derived.workstream_args, '');
    assert.ok(run.derived.resume_command.includes(run.run));
  });

  test('a folder that appears during the run is found, and a renamed one is phase_moved', () => {
    const run = begin('edit-phase', '5');
    assert.equal(run.derived.phase_dir, '');
    const dir = phaseFolder(root, '05-name-5');
    assert.ok(derived(run.run).phase_dir.endsWith('/05-name-5'));
    fs.renameSync(dir, path.join(path.dirname(dir), '05-other'));
    assert.equal(reasonOf(runValue(ctx, run.run, 'phase_dir')), 'phase_moved');
    assert.equal(value(runValue(ctx, run.run, 'phase')), '5');
  });

  test('phase_moved prints both folder names escaped (#7878)', () => {
    const dir = phaseFolder(root, '05-a\u202e');
    const run = begin('edit-phase', '5');
    fs.renameSync(dir, path.join(path.dirname(dir), '05-b\u2066'));
    const result = runValue(ctx, run.run, 'phase_dir');
    assert.equal(reasonOf(result), 'phase_moved');
    assert.ok(result.message.includes('05-a\\u202e') && result.message.includes('05-b\\u2066'), result.message);
    assert.ok(!/[\u202e\u2066]/.test(result.message), result.message);
  });

  test('@run: of an empty phase_file_prefix is refused, and other empty values are not (#7878)', () => {
    const run = begin('edit-phase', '9');
    assert.equal(run.derived.phase_file_prefix, '');
    const loaded = value(readRun(ctx, run.run));
    const refused = substituteRunRefs(ctx, loaded, ['@run:phase_file_prefix-REVIEW.md']);
    assert.equal(reasonOf(refused), 'unknown_run_key');
    assert.ok(refused.message.includes('has no value "phase_file_prefix"'), refused.message);
    assert.deepEqual(value(substituteRunRefs(ctx, loaded, ['a@run:workstream_args'])), ['a']);
  });

  test('row 21: a folder name with shell text is refused with the name', () => {
    const names = ['05-a$(x)', '05-a`x`', "05-a'x"];
    if (process.platform !== 'win32') names.push('05-a"x', '05-a\nx');
    for (const name of names) {
      const dir = phaseFolder(root, name);
      const result = startRun(ctx, { workflow: 'edit-phase', text: '5', clock });
      assert.equal(reasonOf(result), 'unsafe_phase_folder', name);
      assert.ok(result.message.includes(name.split('\n')[0]), result.message);
      cleanup(dir);
    }
  });

  test('a folder name with a line break and ESC is shown escaped on one line (#7976)', () => {
    const escaped = (result, reason) => {
      assert.equal(reasonOf(result), reason);
      assert.ok(!result.message.includes('\n') && !result.message.includes('\u001b'), JSON.stringify(result.message));
      assert.ok(result.message.includes('\\n') && result.message.includes('\\u001b'), result.message);
    };
    phaseFolder(root, '05-name-5');
    const run = begin('edit-phase', '5');
    writeRecord(root, run.run, { ...readRecord(root, run.run), phase_folder: '05-x\n\u001b[31m' });
    escaped(runValue(ctx, run.run, 'phase_dir'), 'phase_moved');
    // A Windows folder name cannot hold these characters.
    if (process.platform !== 'win32') {
      fs.renameSync(path.join(root, '.planning', 'phases', '05-name-5'), path.join(root, '.planning', 'phases', '05-a\n\u001b[31m'));
      escaped(startRun(ctx, { workflow: 'edit-phase', text: '5', clock }), 'unsafe_phase_folder');
    }
  });

  // The folders that contain the phase folder go into the path too.
  test('an archive folder with such a name stops the run, and the phase folder name is safe (#7976)', () => {
    // A phase that the ROADMAP lists is not taken from an archive, so the list has another phase.
    writeRoadmap(root, ['15']);
    fs.mkdirSync(path.join(root, '.planning', 'milestones', "v1.0'x-phases", '05-name-5'), { recursive: true });
    const result = startRun(ctx, { workflow: 'edit-phase', text: '5', clock });
    assert.equal(reasonOf(result), 'unsafe_phase_folder');
  });

  const assertEscaped = (result, reason) => {
    assert.equal(reasonOf(result), reason);
    assert.ok(!result.message.includes('\n') && !result.message.includes('\u001b'), JSON.stringify(result.message));
    assert.ok(result.message.includes('\\u001b'), result.message);
  };

  test('the text of a record that is not JSON is quoted escaped (#7976)', () => {
    phaseFolder(root, '05-name-5');
    const run = begin('edit-phase', '5');
    fs.writeFileSync(recordPath(root, run.run), '\u001b\n x');
    assertEscaped(runValue(ctx, run.run, 'phase'), 'run_unusable');
  });

  test('the resume command of an open run is shown escaped (#7976)', () => {
    phaseFolder(root, '05-name-5');
    const open = begin('insert-phase', '5 a\u001b[31mb');
    const result = startRun(ctx, { workflow: 'insert-phase', text: '5 x --run insert-phase-0123456789abcdef', clock });
    assertEscaped(result, 'run_not_found');
    assert.ok(result.message.includes(open.run), result.message);
  });

  test('paths of a workstream run', () => {
    fs.mkdirSync(path.join(root, '.planning', 'workstreams', 'alpha'), { recursive: true });
    phaseFolder(root, '05-name-5', path.join('.planning', 'workstreams', 'alpha'));
    const run = begin('edit-phase', '5 --ws alpha');
    assert.ok(run.derived.planning_root.endsWith('/.planning/workstreams/alpha'));
    assert.ok(run.derived.phase_dir.endsWith('/workstreams/alpha/phases/05-name-5'));
    assert.equal(run.derived.workstream_args, ' --ws alpha');
  });

  test('a workflow without a phase has empty phase values', () => {
    const run = begin('add-phase', 'x');
    assert.equal(run.derived.phase_dir, '');
    assert.equal(run.derived.phase_padded, '');
  });
});

describe('run context: the phase values of a run beside the padded_phase of init (#7878)', () => {
  // [typed, the number in the ROADMAP, the folder, the configuration]
  const CASES = [
    ['3', '3', '03-orders'],
    ['03', '3', '03-orders'],
    ['3a', '3A', '03A-orders'],
    ['3A', '3A', '03A-orders'],
    ['03a', '3A', '03A-orders'],
    ['2.1', '2.1', '02.1-orders'],
    ['12a.1.2', '12A.1.2', '12A.1.2-orders'],
    ['CK-05', '05', 'CK-05-orders', { project_code: 'CK' }],
  ];

  for (const [typed, number, folder, config] of CASES) {
    for (const onDisk of [true, false]) {
      test(`phase_padded of ${typed} is that of init, ${onDisk ? 'with' : 'without'} a folder`, (t) => {
        const root = createTempProject('gsd-run-padded-');
        t.after(() => cleanup(root));
        writeRoadmap(root, [number]);
        if (config) fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(config));
        if (onDisk) phaseFolder(root, folder);
        const ctx = resolveProjectContext(root);
        const run = value(startRun(ctx, { workflow: 'edit-phase', text: typed, clock: makeFakeClock(START) }));
        const fields = JSON.parse(resolveAtFileOutput(captureStdoutMaybeSync(() => init.cmdInitCodeReview(ctx, typed, false, {}))));
        assert.equal(typeof fields.padded_phase, 'string', JSON.stringify(fields));
        assert.equal(run.derived.phase_padded, fields.padded_phase);
      });
    }
  }

  // A file name takes its phase part from `init`, for each spelling (#7878).
  const ALL = [
    ...CASES,
    ['AUTH-1', 'AUTH-1', 'AUTH-1-orders', { phase_naming: 'custom' }],
    ['ck-5', '05', 'CK-05-orders', { project_code: 'CK' }],
  ];

  for (const [typed, number, folder, config] of ALL) {
    for (const onDisk of [true, false]) {
      test(`phase_file_prefix of ${typed} is that of init, ${onDisk ? 'with' : 'without'} a folder`, (t) => {
        const root = createTempProject('gsd-run-prefix-');
        t.after(() => cleanup(root));
        writeRoadmap(root, [number]);
        if (config) fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(config));
        if (onDisk) phaseFolder(root, folder);
        const ctx = resolveProjectContext(root);
        const run = value(startRun(ctx, { workflow: 'edit-phase', text: typed, clock: makeFakeClock(START) }));
        const fields = JSON.parse(resolveAtFileOutput(captureStdoutMaybeSync(() => init.cmdInitCodeReview(ctx, typed, false, {}))));
        assert.equal(run.derived.phase_file_prefix, fields.padded_phase ?? '');
        assert.equal(value(runValue(ctx, run.run, 'phase_file_prefix')), run.derived.phase_file_prefix);
      });
    }
  }

  // `init` gives `01` for the custom id and keeps the lower-case prefix. A run does neither: a custom id names a phase of
  // the ROADMAP as it is written, and the configured prefix is no part of the number (#7877).
  for (const [typed, number, folder, config, padded] of [
    ['AUTH-1', 'AUTH-1', 'AUTH-1-orders', { phase_naming: 'custom' }, 'AUTH-1'],
    ['ck-5', '05', 'CK-05-orders', { project_code: 'CK' }, '05'],
  ]) {
    for (const onDisk of [true, false]) {
      test(`${typed} stays ${padded}, ${onDisk ? 'with' : 'without'} a folder`, (t) => {
        const root = createTempProject('gsd-run-padded-');
        t.after(() => cleanup(root));
        writeRoadmap(root, [number]);
        fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(config));
        if (onDisk) phaseFolder(root, folder);
        const run = value(startRun(resolveProjectContext(root), { workflow: 'edit-phase', text: typed, clock: makeFakeClock(START) }));
        assert.equal(run.derived.phase_padded, padded);
      });
    }
  }
});

describe('run context: after the first reviews (#7877)', () => {
  let root;
  let ctx;
  let clock;
  const start = (workflow, text) => startRun(ctx, { workflow, text, clock });
  const config = (content) => fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(content));

  beforeEach(() => {
    root = createTempProject('gsd-run-review-');
    writeRoadmap(root, ['5', '1', 'AUTH-1', 'DB-1']);
    ctx = resolveProjectContext(root);
    clock = makeFakeClock(START);
  });
  afterEach(() => cleanup(root));

  test('a record is read only from a file with exactly its name', () => {
    const first = value(start('edit-phase', '5'));
    const renamed = first.run.toUpperCase();
    fs.renameSync(recordPath(root, first.run), recordPath(root, renamed));
    const again = start('edit-phase', `5 --run ${first.run}`);
    assert.ok(!again.ok || (again.value.resumed === false && again.value.run !== first.run), JSON.stringify(again));
  });

  test('an ignore file with other content is written again', () => {
    fs.mkdirSync(runsDir(root), { recursive: true });
    const ignore = path.join(runsDir(root), '.gitignore');
    fs.writeFileSync(ignore, '!*\n');
    value(start('edit-phase', '5'));
    assert.equal(fs.readFileSync(ignore, 'utf8'), '*\n');
  });

  test('a linked ignore file is replaced, and its target stays as it is', { skip: process.platform === 'win32' }, () => {
    fs.mkdirSync(runsDir(root), { recursive: true });
    const ignore = path.join(runsDir(root), '.gitignore');
    const target = path.join(root, 'target.txt');
    fs.writeFileSync(target, 'orig\n');
    fs.symlinkSync(target, ignore);
    value(start('edit-phase', '5'));
    assert.equal(fs.readFileSync(target, 'utf8'), 'orig\n');
    assert.equal(fs.lstatSync(ignore).isFile(), true);
    assert.equal(fs.readFileSync(ignore, 'utf8'), '*\n');
  });

  test('a custom phase id stays whole in phase_padded', () => {
    config({ phase_naming: 'custom', project_code: 'CK' });
    for (const [typed, padded] of [['AUTH-1', 'AUTH-1'], ['1', '01'], ['CK-05', '05'], ['ck-5', '05']]) {
      assert.equal(value(start('mvp-phase', typed)).derived.phase_padded, padded, typed);
    }
  });

  test('custom phases with the same number are different phases', () => {
    config({ phase_naming: 'custom' });
    const first = value(start('edit-phase', 'AUTH-1'));
    for (const other of ['DB-1', '1']) {
      assert.equal(reasonOf(start('edit-phase', `${other} --run ${first.run}`)), 'resume_conflict', other);
    }
    const lost = start('edit-phase', 'DB-1 --run edit-phase-0123456789abcdef');
    assert.equal(value(lost).resumed, false);
  });

  test('the spellings of one phase continue one run', () => {
    config({ project_code: 'CK' });
    const first = value(start('edit-phase', 'CK-05'));
    for (const typed of ['ck-5', '05', '5', '005']) {
      assert.equal(value(start('edit-phase', `${typed} --run ${first.run}`)).resumed, true, typed);
    }
  });

  test('the resume command of a workstream run continues it in that workstream', () => {
    const planning = path.join(root, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(planning, { recursive: true });
    fs.copyFileSync(path.join(root, '.planning', 'ROADMAP.md'), path.join(planning, 'ROADMAP.md'));
    const first = value(start('edit-phase', '5 --ws alpha'));
    const command = first.derived.resume_command;
    assert.ok(command.includes(' --ws alpha '), command);
    const typed = command.slice(command.indexOf('--edit ') + '--edit '.length);
    const again = value(start('edit-phase', typed));
    assert.deepEqual([again.run, again.resumed, again.workstream], [first.run, true, 'alpha']);
  });

  test('--run in a description is text when no run id follows it', () => {
    for (const workflow of ['add-backlog', 'add-phase', 'insert-phase']) {
      for (const description of ['Add a --run option to the CLI', 'say --run', 'x --run=x y']) {
        const got = parsed(workflow, workflow === 'insert-phase' ? `5 ${description}` : description);
        assert.equal(got.values.description, description, `${workflow}: ${description}`);
      }
    }
  });
});

// ─── #7888: the grammar extension ────────────────────────────────────────────
// Matrix: .gsd/phase/feat-7888-quick-batch-modes/50-test-matrix.md.

/** A project for the #7888 grammars, a fresh one for each test. */
function grammarProject() {
  const state = {};
  beforeEach(() => {
    state.root = createTempProject('gsd-run-7888-');
    writeRoadmap(state.root);
    state.ctx = resolveProjectContext(state.root);
    state.clock = makeFakeClock(START);
  });
  afterEach(() => cleanup(state.root));
  const start = (workflow, text) => startRun(state.ctx, { workflow, text, clock: state.clock });
  return {
    state,
    start,
    /** The stored record of a new run. */
    stored: (workflow, text) => readRecord(state.root, value(start(workflow, text)).run),
    /** A refused start, which leaves no record. */
    refusal(workflow, text) {
      const before = recordFiles(state.root);
      const result = start(workflow, text);
      assert.equal(result.ok, false, `${workflow} ${JSON.stringify(text)}: ${JSON.stringify(result)}`);
      assert.deepEqual(recordFiles(state.root), before, text);
      return result;
    },
  };
}

/** The arguments of a resume command of a `quick` or `quick-batch` run, without the command name. */
function typedAgain(command, workflow) {
  const marker = `${workflow} `;
  const at = command.indexOf(marker);
  assert.notEqual(at, -1, command);
  return command.slice(at + marker.length);
}

describe('run context: the six older grammars are unchanged (#7888 row 36)', () => {
  const run = grammarProject();

  test('record values, resume command and refusals of each older grammar', () => {
    const table = [
      ['add-backlog', '--backlog new thing', { description: 'new thing' }, 'capture --backlog new thing', '--froce', 'invalid_argument'],
      ['add-phase', 'new thing', { description: 'new thing' }, 'phase new thing', '', 'missing_argument'],
      ['insert-phase', '15 --sibling x', { after: '15', description: 'x', sibling: true }, 'phase --insert 15 x --sibling', '15', 'missing_argument'],
      ['edit-phase', '5 --force', { phase: '5', force: true }, 'phase --edit 5 --force', '5 and more', 'unexpected_argument'],
      ['remove-phase', 'phase 5', { phase: '5' }, 'phase --remove 5', '5 --force', 'unknown_flag'],
      ['mvp-phase', '5 --force --text', { phase: '5', force: true, text: true }, 'mvp-phase 5 --force --text', '$(x)', 'invalid_argument'],
    ];
    for (const [workflow, typed, values, command, wrong, reason] of table) {
      const started = value(run.start(workflow, typed));
      assert.deepEqual(readRecord(run.state.root, started.run).values, values, workflow);
      const line = value(resumeCommand(run.state.ctx, started.run));
      assert.ok(line.endsWith(`${command} --run ${started.run}`), line);
      assert.equal(run.refusal(workflow, wrong).reason, reason, `${workflow} ${wrong}`);
    }
  });

  test('a line break in a text of an older grammar is still a space, and flags count in the middle', () => {
    assert.equal(parsed('add-phase', 'one\r\ntwo --ws foo three').values.description, 'one two three');
    assert.equal(parsed('mvp-phase', '8').values.text, undefined);
  });
});

describe('run context: value flags (#7888 rows 37 and 38)', () => {
  const run = grammarProject();

  test('a value flag that is not given is stored as null, and @run: of it is refused', () => {
    const record = run.stored('quick-batch', '- one\n- two');
    assert.equal(record.values.jobs, null);
    assert.equal(record.values.file, null);
    assert.equal(record.values.resume, null);
    const loaded = value(readRun(run.state.ctx, record.run));
    for (const key of ['jobs', 'file', 'resume']) {
      assert.equal(reasonOf(substituteRunRefs(run.state.ctx, loaded, [`@run:${key}`])), 'unknown_run_key', key);
    }
  });

  test('a given value is stored, printed by @run: and kept in the resume command', () => {
    const record = run.stored('quick-batch', '--file tasks.md --jobs 2');
    assert.equal(record.values.file, 'tasks.md');
    assert.equal(record.values.jobs, '2');
    const loaded = value(readRun(run.state.ctx, record.run));
    assert.deepEqual(value(substituteRunRefs(run.state.ctx, loaded, ['@run:file', '@run:jobs'])), ['tasks.md', '2']);
    const line = value(resumeCommand(run.state.ctx, record.run));
    for (const words of ['--file tasks.md', '--jobs 2', `--run ${record.run}`]) assert.ok(line.includes(words), line);
    assert.equal(value(run.start('quick-batch', typedAgain(line, 'quick-batch'))).run, record.run);
  });

  test('a value with a space is quoted in the resume command', () => {
    const record = run.stored('quick-batch', '--file "my tasks.md"');
    assert.equal(record.values.file, 'my tasks.md');
    const line = value(resumeCommand(run.state.ctx, record.run));
    assert.ok(line.includes('--file "my tasks.md"'), line);
    assert.deepEqual(value(run.start('quick-batch', typedAgain(line, 'quick-batch'))).values, record.values);
  });

  test('a value with quotes comes back from the resume command, or the command is the short form', () => {
    const record = run.stored('quick-batch', '--file \'a "b" c.md\'');
    assert.equal(record.values.file, 'a "b" c.md');
    const line = value(resumeCommand(run.state.ctx, record.run));
    const typed = typedAgain(line, 'quick-batch');
    if (typed !== `--run ${record.run}`) assert.equal(parsed('quick-batch', typed).values.file, 'a "b" c.md', line);
    assert.deepEqual(value(run.start('quick-batch', typed)).values, record.values);
  });

  test('a value flag twice, and --resume beside --file, are flag_conflict', () => {
    for (const text of ['--jobs 1 --jobs 2', '--file a.md --file b.md', '--resume b1 --file a.md', '--file a.md --resume b1']) {
      assert.equal(run.refusal('quick-batch', text).reason, 'flag_conflict', text);
    }
  });

  test('--jobs takes "auto" or a positive whole number', () => {
    for (const jobs of ['1', '2', '10', 'auto']) {
      assert.equal(run.stored('quick-batch', `--file a.md --jobs ${jobs}`).values.jobs, jobs);
    }
    for (const jobs of ['0', '-1', '1.5', 'x', 'Auto']) {
      assert.equal(run.refusal('quick-batch', `--file a.md --jobs ${jobs}`).reason, 'invalid_argument', jobs);
    }
    assert.equal(run.refusal('quick-batch', '--file a.md --jobs').reason, 'flag_needs_value');
    assert.equal(run.refusal('quick-batch', '--resume').reason, 'flag_needs_value');
  });

  test('a record with a value flag of a wrong type or outside the list is refused', () => {
    const good = run.stored('quick-batch', '--file a.md --jobs 2');
    for (const [key, bad] of [['jobs', '0'], ['jobs', 'x'], ['jobs', 2], ['jobs', true], ['file', 1], ['resume', ['b']],
      ['validate', null], ['validate', 'true']]) {
      writeRecord(run.state.root, good.run, { ...good, values: { ...good.values, [key]: bad } });
      assert.equal(reasonOf(readRun(run.state.ctx, good.run)), 'run_unusable', `${key} = ${JSON.stringify(bad)}`);
    }
    writeRecord(run.state.root, good.run, { ...good, values: { ...good.values, jobs: null } });
    assert.equal(value(readRun(run.state.ctx, good.run)).record.values.jobs, null);
  });
});

describe('run context: the quick and quick-batch arguments (#7888 rows 17 to 21 and 25)', () => {
  const run = grammarProject();

  test('row 17: --discuss and --full are refused for quick-batch with their own text', () => {
    for (const flag of ['--discuss', '--full']) {
      for (const text of [`${flag} --file a.md`, `--file a.md ${flag}`, `${flag}\n- one\n- two`]) {
        const result = run.refusal('quick-batch', text);
        assert.equal(result.reason, 'invalid_argument', text);
        assert.ok(result.message.includes(`quick-batch does not support ${flag}`), result.message);
      }
    }
  });

  test('row 18: --full implies the three modes, and the three modes are full', () => {
    const modes = ({ discuss, research, validate, full }) => [discuss, research, validate, full];
    for (const text of ['--full do x', '--full --discuss do x', '--discuss --research --validate do x']) {
      assert.deepEqual(modes(run.stored('quick', text).values), [true, true, true, true], text);
    }
    assert.deepEqual(modes(run.stored('quick', '--discuss --research do x').values), [true, true, false, false]);
    assert.deepEqual(modes(run.stored('quick', 'do x').values), [false, false, false, false]);
  });

  test('row 19: a flag of quick counts at each place in the text, and "--" first makes all of it text', () => {
    for (const text of ['--validate fix it', 'fix --validate it', 'fix it --validate', '"fix it --validate"']) {
      const { values } = run.stored('quick', text);
      assert.deepEqual([values.task, values.validate], ['fix it', true], text);
    }
    const literal = run.stored('quick', '-- fix --validate it').values;
    assert.deepEqual([literal.task, literal.validate], ['fix --validate it', false]);
    assert.equal(run.stored('quick', 'say "hi" --text').values.text, true);
    assert.equal(run.stored('quick', 'say "hi" --text').values.task, 'say "hi"');
  });

  test('row 20: a flag of quick-batch counts before the list and at the end, and is text inside it', () => {
    const list = '- add a --validate option\n--research\n- add --full and --discuss to the help';
    const inside = run.stored('quick-batch', list).values;
    assert.deepEqual([inside.validate, inside.research], [false, false]);
    assert.deepEqual(quickBatch.parseTaskList(inside.tasks), quickBatch.parseTaskList(list));
    for (const text of [`--validate --jobs 2\n${list}`, `${list}\n--validate --jobs 2`, `--validate\n${list}\n--jobs 2`]) {
      const { values } = run.stored('quick-batch', text);
      assert.deepEqual([values.validate, values.research, values.jobs], [true, false, '2'], text);
      assert.deepEqual(quickBatch.parseTaskList(values.tasks), quickBatch.parseTaskList(list), text);
    }
    const guarded = run.stored('quick-batch', '-- - one\n- document --research').values;
    assert.equal(guarded.research, false);
    assert.deepEqual(quickBatch.parseTaskList(guarded.tasks), quickBatch.parseTaskList('- one\n- document --research'));
  });

  test('row 21: the task list keeps its lines and its characters', () => {
    for (const list of [
      '- one\n- two', '- one\r\n- two\r\n', '-\tone\n-\ttwo', '- say "a b"\n- it\'s done', '- run $(x)\n- use `y`', '1. one\n2. two',
      '- only one',
    ]) {
      const { values } = run.stored('quick-batch', list);
      assert.deepEqual(quickBatch.parseTaskList(values.tasks), quickBatch.parseTaskList(list), JSON.stringify(list));
    }
  });

  test('row 21, property: a list without flags gives the same tasks after the record', () => {
    const word = fc.string({ unit: fc.constantFrom('a', 'Z', '7', '.', '$', '(', ')', '`', 'ü', '"', "'", '-'), minLength: 1, maxLength: 6 })
      .map((w) => `w${w}`);
    const task = fc.array(word, { minLength: 1, maxLength: 4 }).map((words) => words.join(' '));
    fc.assert(fc.property(fc.array(task, { minLength: 2, maxLength: 6 }), fc.constantFrom('\n', '\r\n'), (tasks, end) => {
      const list = tasks.map((t) => `- ${t}`).join(end);
      const got = parsed('quick-batch', list);
      assert.deepEqual(quickBatch.parseTaskList(got.values.tasks), quickBatch.parseTaskList(list));
    }), { numRuns: 100 });
  });

  test('row 25: "resume <slug>" is a subcommand of quick, with the slug rule', () => {
    for (const slug of ['a', 'fix-login-2', 'a'.repeat(60)]) {
      const { values } = run.stored('quick', `resume ${slug}`);
      assert.deepEqual([values.resume, values.task ?? null], [slug, null], slug);
    }
    const flagged = run.stored('quick', 'resume a --validate').values;
    assert.deepEqual([flagged.resume, flagged.validate], ['a', true]);
    for (const text of [`resume ${'a'.repeat(61)}`, 'resume ../x', 'resume A', 'resume -a']) {
      assert.equal(run.refusal('quick', text).reason, 'invalid_argument', text);
    }
    assert.equal(run.refusal('quick', 'resume').reason, 'missing_argument');
    const text = run.stored('quick', 'fix the resume button').values;
    assert.deepEqual([text.task, text.resume ?? null], ['fix the resume button', null]);
  });
});

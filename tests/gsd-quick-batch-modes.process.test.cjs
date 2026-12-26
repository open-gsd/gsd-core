'use strict';

/**
 * gsd-quick-batch-modes.process.test.cjs — #6532: the shipped quick-batch
 * workflow bash blocks, run by a real bash. These rows spawn bash on purpose:
 * their subject is what the blocks of `quick-batch.md` and
 * `quick-batch/steps/batch-init.md` (source-text-is-the-product) do when a
 * shell runs them against the real `gsd-tools.cjs` through the workflow's own
 * launcher: the variables they set, the `--options` they pass, and the exit
 * status they stop on. The CLI verbs themselves are tested in-process in
 * tests/gsd-quick-batch-modes.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createTempDir,
  createTempProject,
  createTempGitProject,
  cleanup,
  readFileNormalized,
} = require('./helpers.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { writeTasks, manifestPath, readManifest, createOk } = require('./helpers/quick-batch-modes.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const WORKFLOW_PATH = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'quick-batch.md');
const STEPS_DIR = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'quick-batch', 'steps');
const BATCH_INIT_PATH = path.join(STEPS_DIR, 'batch-init.md');
const RESUME_MODE_PATH = path.join(STEPS_DIR, 'resume-mode.md');
// What the blocks run: `node` is gsd-tools, `git` finds the checkout and the base revision.
const SKIP = skipUnless('bash', 'node', 'git');

// ─── helpers ──────────────────────────────────────────────────────────────

/** Finds the first bash fence in `content` whose text contains every string in `mustInclude`. */
function extractBashFence(filePath, mustInclude) {
  const lines = readFileNormalized(filePath).split('\n');
  for (const fenced of scanFencedBlocks(lines)) {
    if (fenced.closeLineIdx === -1) continue;
    if ((fenced.infoString || '').trim() !== 'bash') continue;
    const block = lines.slice(fenced.openLineIdx + 1, fenced.closeLineIdx).join('\n');
    if (mustInclude.every((s) => block.includes(s))) return block;
  }
  throw new Error(`no bash fence containing ${JSON.stringify(mustInclude)} in ${filePath}`);
}

function shellQuote(value) {
  return `'${String(value).split("'").join("'\\''")}'`;
}

/**
 * Run shipped workflow bash blocks in one bash process against the real
 * gsd-tools (RUNTIME_DIR points the workflow's own launcher at this checkout).
 * `vars` are the workflow variables the blocks read; `print` names the ones to
 * report back. Returns the reported values plus the exit code; a child that
 * did not run to completion throws through `requireExited`.
 */
function runBlocks(t, cwd, blocks, vars, print) {
  const scriptDir = createTempDir('gsd-6532-script-');
  const home = createTempDir('gsd-6532-home-');
  t.after(() => cleanup(scriptDir));
  t.after(() => cleanup(home));
  const assignments = Object.entries(vars).map(([k, v]) => `${k}=${shellQuote(v)}`);
  const report = print.map((name) => `printf 'VAR:%s=%s\\n' ${name} "\${${name}-}"`);
  const script = ['#!/usr/bin/env bash', ...assignments, ...blocks, ...report].join('\n');
  const scriptPath = path.join(scriptDir, 'run.sh');
  fs.writeFileSync(scriptPath, script);
  const r = requireExited(
    runHook(scriptPath, [], { interpreter: 'bash', cwd, env: isolatedEnv({ home, override: { RUNTIME_DIR: REPO_ROOT } }) }),
    'quick-batch blocks',
  );
  const values = {};
  for (const line of (r.stdout || '').split('\n')) {
    const m = /^VAR:([A-Z_]+)=(.*)$/.exec(line);
    if (m) values[m[1]] = m[2];
  }
  return { exitCode: r.exitCode, stdout: r.stdout || '', stderr: r.stderr, values };
}

/** The launcher block that defines `gsd_run` (Step 1 of quick-batch.md). */
function launcherBlock() {
  return extractBashFence(WORKFLOW_PATH, ['gsd_run()', 'RESPONSE_LANGUAGE=']);
}

/**
 * quick-batch.md: the block that runs `init.quick-batch` and sets the mode variables from its result. `args` is the
 * invocation's argument text, which the runtime puts in place of `$ARGUMENTS`.
 */
function initModesBlock(args = '') {
  return extractBashFence(WORKFLOW_PATH, ['query init.quick-batch', 'VALIDATE_MODE=']).split('$ARGUMENTS').join(args);
}

/** A `gsd_run` stand-in whose `init.quick-batch` prints `$QB_STUB_INIT` (an init from another gsd-tools build). */
const INIT_STUB = 'gsd_run() { case "$*" in *init.quick-batch*) printf \'%s\' "$QB_STUB_INIT" ;; esac; }';

/**
 * A `gsd_run` stand-in that writes the argv `init.quick-batch` got to `init-argv`, one NUL-terminated token each, and
 * answers with an empty modes array, so the block runs to its end.
 */
const ARGV_STUB = `gsd_run() { case "$2" in init.quick-batch) printf '%s\\0' "$@" > init-argv; printf '%s' '{"modes":[]}' ;; esac; }`;

/**
 * Runs quick-batch.md's init+modes block for a resume (or a new batch when `resumeId` is empty).
 * With `stubInit`, `init.quick-batch` prints that text instead of running the real gsd-tools.
 * `ws` is the workstream of a `--ws <name>` in the invocation's arguments.
 */
function runInitModes(t, dir, { resumeId = '', validate = false, research = false, stubInit, ws }) {
  return runBlocks(
    t,
    dir,
    [stubInit === undefined ? launcherBlock() : INIT_STUB, initModesBlock(ws ? `--ws ${ws}` : ''), 'printf \'VAR:SECTIONS=%s\\n\' "$(printf \'%s\' "$INIT" | node -e \'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).section_manifest.included.join(","))})\')"',
      'printf \'VAR:QUICK_DIR=%s\\n\' "$(printf \'%s\' "$INIT" | node -e \'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).quick_dir))})\')"'],
    {
      RESUME_BATCH_ID: resumeId,
      VALIDATE_PARAM: validate ? '--validate' : '',
      RESEARCH_PARAM: research ? '--research' : '',
      GSD_WS: '',
      // The values parse-args would have set from the invocation's flags.
      VALIDATE_MODE: validate ? 'true' : 'false',
      RESEARCH_MODE: research ? 'true' : 'false',
      QB_STUB_INIT: stubInit ?? '',
    },
    ['VALIDATE_MODE', 'RESEARCH_MODE'],
  );
}

/** Runs the init block of a new batch with the invocation's argument text `args` against `ARGV_STUB`. */
function runArgvInit(t, dir, args) {
  return runBlocks(t, dir, [ARGV_STUB, initModesBlock(args)], { RESUME_BATCH_ID: '', VALIDATE_MODE: 'false', RESEARCH_MODE: 'false' }, ['GSD_WS']);
}

/** The argv that `ARGV_STUB` recorded. */
function initArgv(dir) {
  return fs.readFileSync(path.join(dir, 'init-argv'), 'utf8').split('\0').slice(0, -1);
}

/** What finds batch-init.md's create block for a `--file` task list, and a line that reports the id it made. */
const TASK_FILE_CREATE = ['quick-batch create', 'gsd_run()'];
const PRINT_BATCH = 'printf \'VAR:BATCH=%s\\n\' "$(printf \'%s\' "$QB_CREATE_JSON" | node -e \'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).batchId)})\')"';

// ─── Item 1: batch-init.md passes the modes to create ───────────────────────

describe('#6532 item 1, real bash (the shipped batch-init.md blocks run by a shell): create gets the parsed modes', { skip: SKIP }, () => {
  for (const [label, createFence, listVars] of [
    ['a task file', TASK_FILE_CREATE, (dir) => ({ TASK_FILE: writeTasks(dir) })],
    [
      'an inline list',
      ['quick-batch create', '"$INLINE_TASK_LIST"'],
      (dir) => ({ INLINE_TASK_LIST: '- first task\n- second task', quick_dir: path.join(dir, '.planning', 'quick') }),
    ],
  ]) {
    test(`batch-init.md passes the parsed modes to create for ${label}`, (t) => {
      const dir = createTempGitProject('gsd-6532-batch-init-');
      t.after(() => cleanup(dir));
      for (const [validate, research, expected] of [
        [true, false, ['validate']],
        [false, true, ['research']],
        [true, true, ['research', 'validate']],
        [false, false, []],
      ]) {
        const res = runBlocks(
          t,
          dir,
          [
            launcherBlock(),
            extractBashFence(BATCH_INIT_PATH, ['QB_OPTIONS_JSON=']),
            extractBashFence(BATCH_INIT_PATH, createFence),
            PRINT_BATCH,
          ],
          { ...listVars(dir), VALIDATE_MODE: String(validate), RESEARCH_MODE: String(research), GSD_WS: '' },
          [],
        );
        assert.equal(res.exitCode, 0, res.stderr);
        assert.ok(res.values.BATCH, `no batch id reported: ${res.stderr}`);
        assert.deepEqual(readManifest(dir, res.values.BATCH).options, { modes: expected });
      }
    });
  }
});

// ─── A shell that did not get the variables ─────────────────────────────────

describe('#6532, real bash (the shipped blocks run by a shell that lacks a variable): a missing mode stops the run', { skip: SKIP }, () => {
  const INLINE_CREATE = ['quick-batch create', '"$INLINE_TASK_LIST"'];
  const REACHED = 'printf \'VAR:REACHED=1\\n\'';
  const without = (vars, name) => Object.fromEntries(Object.entries(vars).filter(([key]) => key !== name));
  const BAD_MODES = [
    ['no VALIDATE_MODE', { RESEARCH_MODE: 'false' }],
    ['no RESEARCH_MODE', { VALIDATE_MODE: 'true' }],
    ['neither', {}],
    ['an empty VALIDATE_MODE', { VALIDATE_MODE: '', RESEARCH_MODE: 'false' }],
    ['a VALIDATE_MODE that is no boolean', { VALIDATE_MODE: '$VALIDATE_MODE', RESEARCH_MODE: 'false' }],
  ];

  for (const [label, vars] of BAD_MODES) {
    test(`batch-init.md creates no batch with ${label}`, (t) => {
      const dir = createTempGitProject('gsd-6532-lost-modes-');
      t.after(() => cleanup(dir));
      const res = runBlocks(
        t,
        dir,
        [extractBashFence(BATCH_INIT_PATH, ['QB_OPTIONS_JSON=']), REACHED, extractBashFence(BATCH_INIT_PATH, TASK_FILE_CREATE)],
        { TASK_FILE: writeTasks(dir), GSD_WS: '', ...vars },
        [],
      );
      assert.notEqual(res.exitCode, 0);
      assert.equal(res.values.REACHED, undefined, 'nothing after the block runs');
      assert.notEqual(res.stderr, '', 'the coordinator is told');
      assert.equal(fs.existsSync(path.join(dir, '.planning', 'quick-batches')), false);
    });
  }

  const CREATES = [
    ['a task file', TASK_FILE_CREATE, (dir) => ({ TASK_FILE: writeTasks(dir) })],
    ['an inline list', INLINE_CREATE, (dir) => ({
      INLINE_TASK_LIST: '- first task\n- second task', quick_dir: path.join(dir, '.planning', 'quick'),
    })],
  ];
  for (const [label, fence, listVars] of CREATES) {
    test(`batch-init.md creates no batch from ${label} without GSD_WS, which a root batch sets empty`, (t) => {
      const dir = createTempGitProject('gsd-6532-lost-ws-');
      t.after(() => cleanup(dir));
      const run = (vars) => runBlocks(
        t,
        dir,
        [launcherBlock(), extractBashFence(BATCH_INIT_PATH, ['QB_OPTIONS_JSON=']), REACHED, extractBashFence(BATCH_INIT_PATH, fence)],
        { ...listVars(dir), VALIDATE_MODE: 'true', RESEARCH_MODE: 'false', ...vars },
        ['QB_CREATE_RC'],
      );
      const lost = run({});
      assert.notEqual(lost.exitCode, 0);
      assert.equal(lost.values.REACHED, undefined, 'nothing after the block runs');
      assert.notEqual(lost.stderr, '', 'the coordinator is told');
      assert.equal(fs.existsSync(path.join(dir, '.planning', 'quick-batches')), false);
      assert.equal(run({ GSD_WS: '' }).values.QB_CREATE_RC, '0', 'the same shell with GSD_WS creates it');
    });

    test(`(control) create refuses ${label} when the block that sets QB_OPTIONS_JSON ran in another shell`, (t) => {
      const dir = createTempGitProject('gsd-6532-lost-options-');
      t.after(() => cleanup(dir));
      const res = runBlocks(t, dir, [launcherBlock(), extractBashFence(BATCH_INIT_PATH, fence)], listVars(dir), ['QB_CREATE_RC']);
      assert.match(res.values.QB_CREATE_RC, /^[1-9]\d*$/, res.stderr);
      assert.equal(fs.existsSync(path.join(dir, '.planning', 'quick-batches')), false);
    });
  }

  const ALL = { VALIDATE_MODE: 'true', RESEARCH_MODE: 'false', RESUME_BATCH_ID: '' };
  for (const [label, vars] of [
    ...BAD_MODES.map(([what, modes]) => [what, { RESUME_BATCH_ID: '', ...modes }]),
    ['no RESUME_BATCH_ID, which a new batch sets empty', without(ALL, 'RESUME_BATCH_ID')],
  ]) {
    test(`the init block stops with ${label}`, (t) => {
      const dir = createTempProject('gsd-6532-lost-flags-');
      t.after(() => cleanup(dir));
      const res = runBlocks(t, dir, [ARGV_STUB, initModesBlock(), REACHED], vars, []);
      assert.notEqual(res.exitCode, 0);
      assert.equal(res.values.REACHED, undefined);
      assert.notEqual(res.stderr, '', 'the coordinator is told');
      assert.equal(fs.existsSync(path.join(dir, 'init-argv')), false, 'init did not run with a lost flag');
    });
  }
});

// ─── Items 3-5: the resume block sets the variables from the stored modes ───

describe('#6532 items 3-5, real bash (the shipped quick-batch.md init block run by a shell): a resume sets the mode variables from the stored modes', { skip: SKIP }, () => {
  test('a --validate batch resumed with no mode flags sets VALIDATE_MODE and loads verification-wave', (t) => {
    const dir = createTempProject('gsd-6532-resume-validate-');
    t.after(() => cleanup(dir));
    const batchId = createOk(dir, '{"modes":["validate"]}');
    const res = runInitModes(t, dir, { resumeId: batchId });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.values.VALIDATE_MODE, 'true');
    assert.equal(res.values.RESEARCH_MODE, 'false');
    assert.deepEqual(res.values.SECTIONS.split(','), ['verification-wave']);
  });

  test('a --research --validate batch resumed with no flags restores both', (t) => {
    const dir = createTempProject('gsd-6532-resume-both-');
    t.after(() => cleanup(dir));
    const batchId = createOk(dir, '{"modes":["research","validate"]}');
    const res = runInitModes(t, dir, { resumeId: batchId });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.values.VALIDATE_MODE, 'true');
    assert.equal(res.values.RESEARCH_MODE, 'true');
    assert.deepEqual(res.values.SECTIONS.split(',').sort(), ['research-phase', 'verification-wave']);
  });

  test('a batch created without modes ([]) resumed with no flags runs neither', (t) => {
    const dir = createTempProject('gsd-6532-resume-none-');
    t.after(() => cleanup(dir));
    const batchId = createOk(dir, '{"modes":[]}');
    const res = runInitModes(t, dir, { resumeId: batchId });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.values.VALIDATE_MODE, 'false');
    assert.equal(res.values.RESEARCH_MODE, 'false');
    assert.equal(res.values.SECTIONS, '');
  });
});

describe('#6532 item 4, real bash (the shipped quick-batch.md init block run by a shell): a resume whose mode flags equal the stored set runs', { skip: SKIP }, () => {
  for (const [stored, sections] of [
    [['research', 'validate'], ['research-phase', 'verification-wave']],
    [['validate'], ['verification-wave']],
    [['research'], ['research-phase']],
  ]) {
    test(`stored ${JSON.stringify(stored)} resumed with exactly those flags runs with them`, (t) => {
      const dir = createTempProject('gsd-6532-resume-equal-');
      t.after(() => cleanup(dir));
      const batchId = createOk(dir, JSON.stringify({ modes: stored }));
      const before = fs.readFileSync(manifestPath(dir, batchId));
      const res = runInitModes(t, dir, {
        resumeId: batchId,
        validate: stored.includes('validate'),
        research: stored.includes('research'),
      });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(res.values.VALIDATE_MODE, String(stored.includes('validate')));
      assert.equal(res.values.RESEARCH_MODE, String(stored.includes('research')));
      assert.deepEqual(res.values.SECTIONS.split(',').sort(), sections);
      assert.deepEqual(fs.readFileSync(manifestPath(dir, batchId)), before, 'the resume leaves BATCH.json as it was');
    });
  }
});

// ─── A batch in a workstream (`--ws <name>`) ───────────────────────────────

describe('#6532, real bash (the shipped create, init and resume blocks run by a shell): a batch started with --ws', { skip: SKIP }, () => {
  /** A project with workstream `foo`, and the id of a `--validate` batch that batch-init.md's create block made with `--ws foo`. */
  function workstreamBatch(t) {
    const dir = createTempGitProject('gsd-6532-ws-');
    t.after(() => cleanup(dir));
    const wsDir = path.join(dir, '.planning', 'workstreams', 'foo');
    fs.mkdirSync(wsDir, { recursive: true });
    const created = runBlocks(
      t,
      dir,
      [extractBashFence(BATCH_INIT_PATH, ['QB_OPTIONS_JSON=']), extractBashFence(BATCH_INIT_PATH, TASK_FILE_CREATE), PRINT_BATCH],
      { TASK_FILE: writeTasks(dir), VALIDATE_MODE: 'true', RESEARCH_MODE: 'false', GSD_WS: '--ws foo' },
      [],
    );
    assert.equal(created.exitCode, 0, created.stderr);
    const batchId = created.values.BATCH;
    assert.ok(batchId, `no batch id reported: ${created.stderr}`);
    return { dir, wsDir, batchId };
  }

  function assertValidateInWorkstream(res) {
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.values.VALIDATE_MODE, 'true');
    assert.equal(res.values.RESEARCH_MODE, 'false');
    assert.deepEqual(res.values.SECTIONS.split(','), ['verification-wave']);
    assert.ok(res.values.QUICK_DIR.endsWith('/.planning/workstreams/foo/quick'), res.values.QUICK_DIR);
  }

  test('a resume with --ws uses the stored modes', (t) => {
    const { dir, batchId } = workstreamBatch(t);
    assertValidateInWorkstream(runInitModes(t, dir, { resumeId: batchId, ws: 'foo' }));
  });

  test('a root batch with the same id does not lend its modes to it', (t) => {
    const { dir, wsDir, batchId } = workstreamBatch(t);
    const stored = JSON.parse(fs.readFileSync(path.join(wsDir, 'quick-batches', batchId, 'BATCH.json'), 'utf8'));
    fs.mkdirSync(path.dirname(manifestPath(dir, batchId)), { recursive: true });
    fs.writeFileSync(manifestPath(dir, batchId), JSON.stringify({ ...stored, options: { modes: ['research'] } }));
    assertValidateInWorkstream(runInitModes(t, dir, { resumeId: batchId, ws: 'foo' }));
  });

  test('a resume with --ws of a batch that an older GSD put in the root opens it there', (t) => {
    const dir = createTempGitProject('gsd-6532-ws-old-');
    t.after(() => cleanup(dir));
    fs.mkdirSync(path.join(dir, '.planning', 'workstreams', 'foo'), { recursive: true });
    const batchId = createOk(dir, undefined);
    assertValidateInWorkstream(runInitModes(t, dir, { resumeId: batchId, ws: 'foo', validate: true }));
    const res = runBlocks(
      t,
      dir,
      [extractBashFence(RESUME_MODE_PATH, ['quick-batch resume', 'gsd_run()'])],
      { RESUME_BATCH_ID: batchId, GSD_WS: '--ws foo' },
      ['QB_RESUME_RC'],
    );
    assert.equal(res.values.QB_RESUME_RC, '0', res.stderr);
  });

  test('the resume step opens the same batch', (t) => {
    const { dir, wsDir, batchId } = workstreamBatch(t);
    const res = runBlocks(
      t,
      dir,
      [
        extractBashFence(RESUME_MODE_PATH, ['quick-batch resume', 'gsd_run()']),
        'printf \'VAR:ELIGIBLE=%s\\n\' "$(printf \'%s\' "$QB_RESUME_JSON" | node -e \'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).eligible.join(","))})\')"',
      ],
      { RESUME_BATCH_ID: batchId, GSD_WS: '--ws foo' },
      ['QB_RESUME_RC'],
    );
    assert.equal(res.values.QB_RESUME_RC, '0', res.stderr);
    const { items } = JSON.parse(fs.readFileSync(path.join(wsDir, 'quick-batches', batchId, 'BATCH.json'), 'utf8'));
    assert.deepEqual(res.values.ELIGIBLE.split(','), items.map((item) => item.quick_id));
  });
});

// ─── What the coordinator sees ──────────────────────────────────────────────

describe('#6532, real bash (the output of the shipped init block run by a shell): the coordinator is shown the modes', { skip: SKIP }, () => {
  for (const stored of [[], ['validate'], ['research', 'validate']]) {
    test(`a flagless resume of a ${JSON.stringify(stored)} batch prints both values`, (t) => {
      const dir = createTempProject('gsd-6532-shown-');
      t.after(() => cleanup(dir));
      const batchId = createOk(dir, JSON.stringify({ modes: stored }));
      const { stdout } = runInitModes(t, dir, { resumeId: batchId });
      const shown = stdout.split('\n').filter((l) => /^(VALIDATE|RESEARCH)_MODE=/.test(l)).sort();
      assert.deepEqual(shown, [`RESEARCH_MODE=${stored.includes('research')}`, `VALIDATE_MODE=${stored.includes('validate')}`]);
    });
  }

  for (const [label, args, shownWs] of [['a root run', '', "GSD_WS=''"], ['a run with --ws foo', '--ws foo', "GSD_WS='--ws foo'"]]) {
    test(`${label} prints GSD_WS as an assignment`, (t) => {
      const dir = createTempProject('gsd-6532-shown-ws-');
      t.after(() => cleanup(dir));
      const { exitCode, stdout, stderr } = runArgvInit(t, dir, args);
      assert.equal(exitCode, 0, stderr);
      assert.deepEqual(stdout.split('\n').filter((l) => l.startsWith('GSD_WS=')), [shownWs]);
    });
  }
});

// ─── `--ws` is a flag, not a word of the task text ──────────────────────────

describe('#6532, real bash (the argument parsing of the shipped init block is the subject): --ws comes from the flags only', { skip: SKIP }, () => {
  for (const [label, args, ws] of [
    ['a list item that names --ws', '- add --ws support to the CLI\n- second task', null],
    ['a numbered item that names --ws', '--validate\n1. add --ws support\n2) second task', null],
    ['an item after the flags on their line', '--validate - add --ws support\n- second task', null],
    ['a quoted list', '--jobs 3 --validate "- add --ws support\n- second task"', null],
    ['a wrapped line of an item', '- first task\n  with the --ws support flag\n- second task', null],
    ['a wrapped line of an item that starts with --ws', '- first task\n  --ws support is its flag\n- second task', null],
    ['the flag before a list that names another', '--ws foo --validate\n- add --ws support\n- second task', 'foo'],
    ['the flag before a quoted list', '--ws foo "- add --ws support\n- second task"', 'foo'],
    ['the flag on a line after the list', '- add --ws support\n- second task\n--ws foo', 'foo'],
    ['the flag with a task file', '--file .planning/my-tasks.md --ws foo', 'foo'],
    ['a quoted name', '--ws "foo" --validate\n- first task\n- second task', 'foo'],
  ]) {
    test(label, (t) => {
      const dir = createTempProject('gsd-6532-ws-text-');
      t.after(() => cleanup(dir));
      const res = runArgvInit(t, dir, args);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(res.values.GSD_WS, ws === null ? '' : `--ws ${ws}`);
      assert.deepEqual(initArgv(dir), ['query', 'init.quick-batch', ...(ws === null ? [] : [`--ws=${ws}`])]);
    });
  }

  test('a --ws that names no workstream stops the block', (t) => {
    const dir = createTempProject('gsd-6532-ws-unknown-');
    t.after(() => cleanup(dir));
    const res = runInitModes(t, dir, { ws: 'support' });
    assert.equal(res.exitCode, 1);
    assert.equal(res.values.SECTIONS, undefined, 'nothing after the refusal runs');
    assert.equal(fs.existsSync(path.join(dir, '.planning', 'workstreams')), false);
  });
});

// ─── A failed create reports its status ─────────────────────────────────────

describe('#6532, real bash (the shipped batch-init.md create blocks run by a shell): QB_CREATE_RC is the status of create', { skip: SKIP }, () => {
  for (const [label, fence, listVars] of [
    ['a task file', TASK_FILE_CREATE, (dir, text) => {
      const file = path.join(dir, '.planning', 'tasks.md');
      fs.writeFileSync(file, text);
      return { TASK_FILE: file };
    }],
    ['an inline list', ['quick-batch create', '"$INLINE_TASK_LIST"'], (dir, text) => ({
      INLINE_TASK_LIST: text, quick_dir: path.join(dir, '.planning', 'quick'),
    })],
  ]) {
    for (const [what, text, ok] of [['a refused list', '- only one task', false], ['a valid list', '- first task\n- second task', true]]) {
      test(`${label}: ${what}`, (t) => {
        const dir = createTempGitProject('gsd-6532-create-rc-');
        t.after(() => cleanup(dir));
        const res = runBlocks(
          t,
          dir,
          [launcherBlock(), extractBashFence(BATCH_INIT_PATH, fence)],
          { ...listVars(dir, text), QB_OPTIONS_JSON: '{"modes":[]}', GSD_WS: '' },
          ['QB_CREATE_RC'],
        );
        assert.match(res.values.QB_CREATE_RC, /^\d+$/, `no status reported: ${res.stderr}`);
        assert.equal(res.values.QB_CREATE_RC === '0', ok);
        assert.equal(fs.existsSync(path.join(dir, '.planning', '.quick-batch-task-list.tmp')), false, 'the scratch file is gone');
      });
    }
  }
});

// ─── Item 4: the block stops on a refused resume ────────────────────────────

describe('#6532 item 4, real bash (the exit status of the shipped init block run by a shell): a resume whose flags differ stops the block', { skip: SKIP }, () => {
  const cases = [
    ['a subset', ['research', 'validate'], ['--validate']],
    ['a superset', ['validate'], ['--validate', '--research']],
    ['a different set', ['validate'], ['--research']],
    ['any flag on an empty stored set', [], ['--validate']],
  ];
  for (const [label, stored, flags] of cases) {
    test(`stops on ${label}, running nothing after the refusal`, (t) => {
      const dir = createTempProject('gsd-6532-mismatch-');
      t.after(() => cleanup(dir));
      const batchId = createOk(dir, JSON.stringify({ modes: stored }));
      const before = fs.readFileSync(manifestPath(dir, batchId));
      const res = runInitModes(t, dir, {
        resumeId: batchId,
        validate: flags.includes('--validate'),
        research: flags.includes('--research'),
      });
      assert.equal(res.exitCode, 1, 'the workflow block stops on the refusal');
      assert.equal(res.values.SECTIONS, undefined, 'nothing after the refusal runs');
      assert.deepEqual(fs.readFileSync(manifestPath(dir, batchId)), before);
    });
  }
});

// ─── Item 8: batches without stored modes keep the flag-derived variables ──

describe('#6532, real bash (the shipped init block run by a shell): a batch without options.modes keeps the flag-derived variables', { skip: SKIP }, () => {
  test('no flags: nothing loaded; --validate: verification loaded', (t) => {
    const dir = createTempProject('gsd-6532-legacy-');
    t.after(() => cleanup(dir));
    const batchId = createOk(dir, undefined);

    const plain = runInitModes(t, dir, { resumeId: batchId });
    assert.equal(plain.exitCode, 0, plain.stderr);
    assert.equal(plain.values.VALIDATE_MODE, 'false');
    assert.equal(plain.values.SECTIONS, '');

    const validate = runInitModes(t, dir, { resumeId: batchId, validate: true });
    assert.equal(validate.exitCode, 0, validate.stderr);
    assert.equal(validate.values.VALIDATE_MODE, 'true');
    assert.deepEqual(validate.values.SECTIONS.split(','), ['verification-wave']);
  });
});

// ─── A new batch (no --resume) ───────────────────────────────────────────────

describe('#6532, real bash (the shipped init block run by a shell): a new batch sets the variables from its flags', { skip: SKIP }, () => {
  for (const [flags, modes] of [[[], []], [['--validate'], ['validate']], [['--research', '--validate'], ['research', 'validate']]]) {
    test(`flags ${JSON.stringify(flags)} -> modes ${JSON.stringify(modes)}`, (t) => {
      const dir = createTempProject('gsd-6532-new-');
      t.after(() => cleanup(dir));
      const res = runInitModes(t, dir, { validate: flags.includes('--validate'), research: flags.includes('--research') });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(res.values.VALIDATE_MODE, String(modes.includes('validate')));
      assert.equal(res.values.RESEARCH_MODE, String(modes.includes('research')));
    });
  }
});

// ─── An init without a modes array stops the block ──────────────────────────

describe('#6532, real bash (the exit status of the shipped init block run by a shell): an init result without a modes array stops the block', { skip: SKIP }, () => {
  for (const [label, stubInit] of [
    ['a JSON init that omits modes', '{"section_manifest":{"included":[]},"quick_dir":".planning/quick"}'],
    ['init output that is not JSON', 'not json\n{"modes":["validate"]}'],
  ]) {
    test(`stops on ${label} instead of dropping --validate`, (t) => {
      const dir = createTempProject('gsd-6532-no-modes-');
      t.after(() => cleanup(dir));
      const res = runInitModes(t, dir, { validate: true, stubInit });
      assert.equal(res.exitCode, 1, 'the workflow block stops when init carries no modes array');
      assert.equal(res.values.VALIDATE_MODE, undefined, 'no mode variable is reported after the stop');
    });
  }
});

describe('#6532, real bash (the shipped init block run by a shell): init\'s modes replace the flag variables', { skip: SKIP }, () => {
  test('flags that init does not return as modes are off', (t) => {
    const dir = createTempProject('gsd-6532-replace-');
    t.after(() => cleanup(dir));
    const res = runInitModes(t, dir, { validate: true, research: true, stubInit: '{"modes":[],"section_manifest":{"included":[]}}' });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.values.VALIDATE_MODE, 'false');
    assert.equal(res.values.RESEARCH_MODE, 'false');
  });
});

// ─── A hostile resume id ─────────────────────────────────────────────────────

const HOSTILE_RESUME_ID = 'x $(touch pwned) ; touch pwned2';

describe('#6532, real bash (shell quoting of the shipped init block is the subject): a hostile resume id', { skip: SKIP }, () => {
  test('the workflow block passes a hostile resume id to init.quick-batch as one argument', (t) => {
    const dir = createTempProject('gsd-6532-hostile-argv-');
    t.after(() => cleanup(dir));
    const res = runBlocks(
      t,
      dir,
      [ARGV_STUB, initModesBlock()],
      { RESUME_BATCH_ID: HOSTILE_RESUME_ID, GSD_WS: '', VALIDATE_MODE: 'false', RESEARCH_MODE: 'false' },
      [],
    );
    assert.equal(res.exitCode, 0, res.stderr);
    assert.deepEqual(initArgv(dir), ['query', 'init.quick-batch', '--resume', HOSTILE_RESUME_ID]);
  });

  test('the real init refuses a hostile resume id, and the shell runs no part of it', (t) => {
    const dir = createTempProject('gsd-6532-hostile-');
    t.after(() => cleanup(dir));
    const res = runInitModes(t, dir, { resumeId: HOSTILE_RESUME_ID });
    assert.equal(res.exitCode, 1);
    assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
    assert.equal(fs.existsSync(path.join(dir, 'pwned2')), false);
  });
});

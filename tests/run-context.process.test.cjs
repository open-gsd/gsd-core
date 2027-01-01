'use strict';

/**
 * #7877: the family `run` and the global flag `--run` through the real dispatcher, one process for each call.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, createTempGitProject, createTempDir, cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { runNode, runGit, runSeamAsync } = require('./helpers/process-seam.cjs');

function writeRoadmap(root, title, planning = '.planning') {
  fs.mkdirSync(path.join(root, planning), { recursive: true });
  fs.writeFileSync(path.join(root, planning, 'ROADMAP.md'), `# Roadmap\n\n### Phase 5: ${title}\n\n**Goal:** g\n`);
}

const environment = (env) => ({ ...process.env, GSD_WORKSTREAM: '', GSD_PROJECT: '', ...env });

/** One call of the CLI with `--json-errors`: the parsed stdout of a success, the parsed error of a failure. */
function cli(cwd, args, { input, env = {} } = {}) {
  const result = runNode([TOOLS_PATH, '--json-errors', ...args], { cwd, env: environment(env), input });
  const failed = result.exitCode !== 0;
  const text = (failed ? result.stderr.trim().split('\n').pop() : result.stdout).trim();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch { /* a value as text */ }
  return { exitCode: result.exitCode, text, json };
}

function ok(cwd, args, options) {
  const result = cli(cwd, args, options);
  assert.equal(result.exitCode, 0, `${args.join(' ')}: ${result.text}`);
  return result.json ?? result.text;
}

/** The text of a success, for a verb that prints a plain value: `5` is not read as a number. */
function printed(cwd, args) {
  const result = cli(cwd, args);
  assert.equal(result.exitCode, 0, `${args.join(' ')}: ${result.text}`);
  return result.text;
}

function refused(cwd, args, reason, options) {
  const result = cli(cwd, args, options);
  assert.notEqual(result.exitCode, 0, `${args.join(' ')}: ${result.text}`);
  assert.equal(result.json?.reason, reason, result.text);
  return result.json;
}

describe('run context: the dispatcher (#7877)', () => {
  let root;
  const startText = (workflow, text) => ok(root, ['run', 'start', workflow, '--stdin'], { input: `${text}\n` });

  beforeEach(() => {
    root = createTempProject('gsd-run-cli-');
    writeRoadmap(root, 'Root phase');
    writeRoadmap(root, 'Alpha phase', path.join('.planning', 'workstreams', 'alpha'));
    fs.mkdirSync(path.join(root, '.planning', 'workstreams', 'beta'), { recursive: true });
  });
  afterEach(() => cleanup(root));

  test('each verb of the family', () => {
    const run = startText('mvp-phase', '5 --force').run;
    assert.equal(printed(root, ['run', 'get', '--run', run, 'phase']), '5');
    assert.deepEqual(ok(root, ['run', 'get', '--run', run]).values, { phase: '5', force: true, text: false });
    ok(root, ['run', 'set', '--run', run, '--key', 'user_story', '--stdin'], { input: 'As a user, I want x\n' });
    assert.equal(ok(root, ['run', 'get', '--run', run, 'user_story']), 'As a user, I want x');
    ok(root, ['run', 'set', '--run', run, '--key', 'user_story', '--value', 'As a user, I want y']);
    assert.equal(ok(root, ['run', 'get', '--run', run, 'user_story']), 'As a user, I want y');
    assert.ok(ok(root, ['run', 'resume-command', '--run', run]).includes(`--run ${run}`));
    assert.deepEqual(ok(root, ['run', 'list']).runs.map((r) => r.run), [run]);
    assert.deepEqual(ok(root, ['run', 'end', '--run', run]), { run, ended: true });
    refused(root, ['run', 'end', '--run', run], 'run_not_found');
    refused(root, ['run', 'get'], 'missing_argument');
  });

  test('the words after -- are the arguments, a global flag among them included', () => {
    const run = ok(root, ['run', 'start', 'add-phase', '--', 'support', '--json-errors', 'here']);
    assert.equal(run.values.description, 'support --json-errors here');
  });

  test('an empty stdin is missing_argument', () => {
    refused(root, ['run', 'start', 'add-phase', '--stdin'], 'missing_argument', { input: '' });
    refused(root, ['run', 'start', 'add-phase'], 'missing_argument');
    refused(root, ['run', 'start', 'ship', '--', 'x'], 'unknown_workflow');
  });

  test('@run: is replaced once in each argument, and only with --run', () => {
    const run = startText('add-phase', 'keep @run:workstream_args here').run;
    assert.equal(ok(root, ['generate-slug', '--run', run, '@run:description', '--raw']), 'keep-run-workstream-args-here');
    assert.equal(ok(root, ['query', 'generate-slug', `@run:description @run:description`, '--run', run, '--raw']),
      'keep-run-workstream-args-here-keep-run-workstream-args-here');
    assert.equal(ok(root, ['generate-slug', '@run:description', '--raw']), 'run-description');
    refused(root, ['generate-slug', '--run', run, '@run:nope'], 'unknown_run_key');
    refused(root, ['generate-slug', 'x', '--run'], 'flag_needs_value');
    refused(root, ['generate-slug', 'x', '--run', 'add-phase-0123456789abcdef'], 'run_not_found');
  });

  test('a verb with --run acts on the workstream of the run', () => {
    const alpha = startText('edit-phase', '5 --ws alpha').run;
    const plain = startText('edit-phase', '5').run;
    const phaseName = (args, options) => ok(root, ['roadmap', 'get-phase', '@run:phase', ...args], options).phase_name;
    assert.equal(phaseName(['--run', alpha]), 'Alpha phase');
    assert.equal(phaseName(['--run', alpha, '--ws', 'alpha']), 'Alpha phase');
    assert.equal(phaseName(['--run', plain], { env: { GSD_WORKSTREAM: 'alpha' } }), 'Root phase');
    refused(root, ['roadmap', 'get-phase', '5', '--run', alpha, '--ws', 'beta'], 'flag_conflict');
    refused(root, ['roadmap', 'get-phase', '5', '--run', plain, '--ws', 'beta'], 'flag_conflict');
    refused(root, ['run', 'get', '--run', alpha, '--ws', 'beta'], 'flag_conflict');
  });

  test('a run of the main checkout is found from a linked worktree with its own .planning', () => {
    const repo = createTempGitProject('gsd-run-wt-');
    const holder = createTempDir('gsd-run-wt-linked-');
    try {
      writeRoadmap(repo, 'Committed');
      assert.equal(runGit(['add', '.planning/ROADMAP.md'], { cwd: repo }).exitCode, 0);
      assert.equal(runGit(['commit', '-m', 'roadmap'], { cwd: repo }).exitCode, 0);
      const linked = path.join(holder, 'wt');
      assert.equal(runGit(['worktree', 'add', linked, '-b', 'side'], { cwd: repo }).exitCode, 0);
      const run = ok(repo, ['run', 'start', 'edit-phase', '--', '5']).run;
      assert.equal(printed(linked, ['run', 'get', '--run', run, 'phase']), '5');
      const planning = ok(linked, ['run', 'get', '--run', run, 'planning_root']);
      assert.ok(planning.endsWith('/wt/.planning'), planning);
    } finally {
      cleanup(holder);
      cleanup(repo);
    }
  });

  test('without .planning, run start names new-project and creates nothing', () => {
    const bare = createTempDir('gsd-run-none-');
    try {
      const result = cli(bare, ['run', 'start', 'add-phase', '--', 'x']);
      assert.notEqual(result.exitCode, 0);
      assert.ok(result.json.message.includes('new-project'), result.text);
      assert.deepEqual(fs.readdirSync(bare), []);
    } finally {
      cleanup(bare);
    }
  });

  test('a folder name that is unsafe in a command is refused, and nothing is written', () => {
    const roadmap = () => fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8');
    const folders = () => fs.readdirSync(path.join(root, '.planning', 'phases'));
    const config = path.join(root, '.planning', 'config.json');
    const before = [roadmap(), folders()];
    // The older rule for paths refuses the last three, and its message names the setting too.
    for (const character of ['`', "'", '"', '$', '\t', '\x7f', '\\', '/', '/../']) {
      fs.writeFileSync(config, JSON.stringify({ project_code: `A${character}B` }));
      for (const args of [['scaffold', 'phase-dir', '--phase', '5', '--name', 'x'], ['query', 'phase.add', 'new'],
        ['query', 'phase.insert', '5', 'new']]) {
        const result = cli(root, args);
        assert.notEqual(result.exitCode, 0, `${JSON.stringify(character)} ${args.join(' ')}`);
        assert.ok(result.json.message.includes('project_code'), result.text);
        assert.deepEqual([roadmap(), folders()], before, args.join(' '));
      }
    }
    for (const code of ['A B', 'A.b']) {
      fs.writeFileSync(config, JSON.stringify({ project_code: code }));
      ok(root, ['query', 'phase.add', `with ${code}`]);
      assert.ok(folders().some((name) => name.startsWith(`${code}-`)), folders().join(' '));
    }
  });

  test('a custom phase id that is unsafe in a command is refused', () => {
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ phase_naming: 'custom' }));
    refused(root, ['query', 'phase.add', 'new', '--id', 'A"B'], 'usage');
  });

  test('a closed pipe on standard output ends without an error', () => {
    const shim = path.join(root, 'closed-pipe.cjs');
    fs.writeFileSync(shim, [
      "const fs = require('node:fs');",
      'const real = fs.writeSync;',
      'fs.writeSync = (fd, ...rest) => {',
      "  if (fd === 1) throw Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' });",
      '  return real(fd, ...rest);',
      '};',
      '',
    ].join('\n'));
    for (const args of [['run', 'list'], ['run', 'list', '--pick', 'runs']]) {
      const result = runNode(['--require', shim, TOOLS_PATH, ...args], { cwd: root, env: environment({}) });
      assert.deepEqual([result.exitCode, result.stderr], [0, ''], args.join(' '));
    }
  });

  test('run start and run list refuse the global --run, and write no record', () => {
    const runs = () => (fs.existsSync(path.join(root, '.planning', 'runs')) ? fs.readdirSync(path.join(root, '.planning', 'runs')) : []);
    const id = 'edit-phase-0123456789abcdef';
    for (const args of [['run', 'start', 'edit-phase', '--run', id, '--', '5'], ['run', 'list', '--run', id]]) {
      const error = refused(root, args, 'invalid_argument');
      assert.match(error.message, /text of the arguments/, args.join(' '));
    }
    assert.deepEqual(runs(), []);
  });

  test('each init verb that names a new phase folder refuses an unsafe name', () => {
    const config = path.join(root, '.planning', 'config.json');
    for (const verb of ['phase-op', 'plan-phase']) {
      fs.writeFileSync(config, JSON.stringify({ project_code: 'A$B' }));
      const error = refused(root, ['init', verb, '5'], 'usage');
      assert.ok(error.message.includes('project_code'), `${verb}: ${error.message}`);
      fs.writeFileSync(config, JSON.stringify({ project_code: 'A B' }));
      assert.match(ok(root, ['init', verb, '5']).expected_phase_dir, /\/phases\/A B-05-root-phase$/, verb);
    }
    // A folder that exists resolves as before.
    fs.mkdirSync(path.join(root, '.planning', 'phases', '05-root-phase'), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ project_code: 'A$B' }));
    for (const verb of ['phase-op', 'plan-phase']) {
      assert.match(ok(root, ['init', verb, '5']).phase_dir, /05-root-phase$/, verb);
    }
  });

  test('a folder in the place of the ignore file is named, and kept', () => {
    const ignore = path.join(root, '.planning', 'runs', '.gitignore');
    fs.mkdirSync(path.join(ignore, 'inside'), { recursive: true });
    const error = refused(root, ['run', 'start', 'edit-phase', '--', '5'], 'run_unusable');
    assert.ok(error.message.includes(ignore), error.message);
    assert.doesNotMatch(error.message, /EISDIR/);
    assert.ok(fs.existsSync(path.join(ignore, 'inside')));
  });

  test('writers of one record at one time leave one of their values', async () => {
    const run = startText('mvp-phase', '5').run;
    const values = ['one', 'two', 'three', 'four'];
    const results = await Promise.all(values.map((value) => runSeamAsync(
      process.execPath, [TOOLS_PATH, 'run', 'set', '--run', run, '--key', 'user_story', '--value', value],
      { cwd: root, env: environment({}) },
    )));
    assert.deepEqual(results.map((r) => r.exitCode), [0, 0, 0, 0]);
    assert.ok(values.includes(ok(root, ['run', 'get', '--run', run, 'user_story'])));
  });
});

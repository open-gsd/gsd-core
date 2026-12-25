'use strict';

/**
 * #6090: a refused call of a verb that writes or deletes does nothing. Every row has something to
 * destroy, and a control then runs the accepted call and sees it change the project.
 *
 * `intel update` is not here: accepted, it writes nothing. The refusals of the verbs that only read,
 * and of every verb's undeclared flag, are in cli-surface-parity.test.cjs.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { withHome } = require('./helpers/isolated-env.cjs');

const SENTINEL = '--zz-undeclared-6090';
const USAGE = ERROR_REASON.USAGE;
const BRANCH = 'agent-a1';

function lastJsonLine(text) {
  const line = text.split('\n').filter((l) => l.trim().startsWith('{')).pop();
  return line ? JSON.parse(line) : null;
}

/** Every file under `dir` but git's own, by relative path. */
function filesOf(dir, sub = '') {
  const found = {};
  for (const entry of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
    const rel = sub ? `${sub}/${entry.name}` : entry.name;
    if (entry.name === '.git') continue;
    if (entry.isDirectory()) Object.assign(found, { [`${rel}/`]: '' }, filesOf(dir, rel));
    else found[rel] = fs.readFileSync(path.join(dir, rel), 'utf8');
  }
  return found;
}

/** A committed project with a home directory inside it; calls through `run` see that home. */
function project(prepare = () => {}) {
  let root;
  let restoreHome;
  const git = (argv) => gitOrThrow(argv, { cwd: root });
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const run = (argv) => runTools(['--json-errors', ...argv], root);
  // The file walk skips `.git`, so the worktrees and branches are read from it, without a process.
  const gitDir = (name) => {
    const dir = path.join(root, '.git', name);
    return fs.existsSync(dir) ? filesOf(dir) : {};
  };
  const state = () => ({ files: filesOf(root), worktrees: gitDir('worktrees'), branches: gitDir('refs/heads') });
  before(() => {
    root = fs.realpathSync.native(createTempProject());
    withHome({ after: (restore) => { restoreHome = restore; } }, path.join(root, 'home'));
    put('home/.keep', '');
    put('.planning/config.json', '{}');
    put('.planning/PROJECT.md', '# Project\nkept\n');
    git(['init']);
    git(['config', 'maintenance.auto', 'false']);
    git(['config', 'gc.auto', '0']);
    git(['config', 'user.email', 't@t.t']);
    git(['config', 'user.name', 't']);
    git(['config', 'commit.gpgsign', 'false']);
    git(['add', '-A']);
    git(['commit', '-m', 'initial']);
    prepare({ root: () => root, git, put, run });
  });
  after(() => {
    restoreHome();
    cleanup(root);
  });
  /** `argv` is refused, the message holds `named`, and nothing changes. */
  function refused(argv, named, expected = { exitCode: argv[0] === 'worktree' ? 2 : 1, reason: USAGE }) {
    const start = state();
    const r = run(argv);
    const body = lastJsonLine(r.stderr);
    assert.deepEqual({ exitCode: r.exitCode, reason: body?.reason }, expected, `${argv.join(' ')}: ${r.stderr || r.stdout}`);
    assert.ok(String(body.message).includes(named), `${argv.join(' ')}: ${body.message}`);
    assert.deepEqual(state(), start, `${argv.join(' ')} changed the project`);
  }
  /** The accepted call changes what the refused ones left alone. */
  function changes(argv) {
    const start = state();
    const r = run(argv);
    assert.equal(r.exitCode, 0, `${argv.join(' ')}: ${r.stderr || r.stdout}`);
    assert.notDeepEqual(state(), start, `${argv.join(' ')} changed nothing`);
  }
  /** `argv` with an undeclared flag does nothing, and without it changes the project. */
  function guarded(argv) {
    const windows = argv[0] === 'windows';
    refused([...argv, SENTINEL], SENTINEL, windows ? { exitCode: 1, reason: 'windows_usage' } : undefined);
    changes(argv);
  }
  return { root: () => root, put, refused, changes, guarded };
}

describe('#6090 from-gsd2 refused, with a .gsd/ to import over an existing .planning/', () => {
  const p = project(({ put }) => {
    put('.gsd/PROJECT.md', '# Imported\n');
    put('.gsd/milestones/M001/M001-ROADMAP.md', '# M001: Core\n');
  });

  test('an undeclared flag', () => p.refused(['from-gsd2', '--force', SENTINEL], SENTINEL));
  // `--path $UNSET --force` must not fall back to the current project.
  for (const tail of [['--path'], ['--path', '--force'], ['--path', '', '--force']]) {
    test(`from-gsd2 ${JSON.stringify(tail)}`, () => p.refused(['from-gsd2', ...tail], 'Missing value for --path'));
  }
  test('control: the accepted call overwrites .planning/', () => p.changes(['from-gsd2', '--force']));
});

describe('#6090 worktree cleanup-wave refused, with a manifest naming a real worktree', () => {
  const p = project(({ root, git, put }) => {
    git(['worktree', 'add', 'wt/a1', '-b', BRANCH]);
    const base = git(['rev-parse', 'HEAD']).trim();
    put('wt/a1/new.txt', 'work\n');
    gitOrThrow(['add', 'new.txt'], { cwd: path.join(root(), 'wt/a1') });
    gitOrThrow(['commit', '-m', 'work'], { cwd: path.join(root(), 'wt/a1') });
    put('wave.json', JSON.stringify({
      orchestrator_root: root(),
      worktrees: [{ agent_id: 'a1', worktree_path: path.join(root(), 'wt/a1'), branch: BRANCH, expected_base: base }],
    }));
  });

  test('refused, then merged and removed', () => p.guarded(['worktree', 'cleanup-wave', '--manifest', 'wave.json']));
});

describe('#6090 worktree reap-orphans refused, with a real orphan', () => {
  const p = project(({ root, git, put }) => {
    git(['worktree', 'add', 'wt/orphan', '-b', BRANCH]);
    // A lock whose owner is gone, older than the sweep's age guard.
    put('.git/worktrees/orphan/locked', '2147483646');
    fs.utimesSync(path.join(root(), '.git/worktrees/orphan/locked'), new Date(0), new Date(0));
  });

  test('refused, then removed', () => p.guarded(['worktree', 'reap-orphans']));
});

/** The source of a capability that installs: declarative, with no executable surface. */
const capability = (version) => JSON.stringify({
  id: 'zzcap', role: 'feature', version, title: 'zzcap', description: 'd', tier: 'standard',
  requires: [], runtimeCompat: { supported: ['*'], unsupported: [] },
  skills: [], agents: [], hooks: [], config: {}, steps: [], contributions: [], gates: [],
});

// The rows run in order: each control leaves what the next row works on.
describe('#6090 capability verbs refused, with something installed', () => {
  const p = project(({ put }) => put('capsrc/capability.json', capability('1.0.0')));

  test('install', () => p.guarded(['capability', 'install', './capsrc']));
  // A newer version waits at the source, so an update that ran would change the project.
  for (const tail of [['--all', 'zzcap'], ['zzcap', '--all'], ['--all', ''], ['', '--all']]) {
    test(`update ${JSON.stringify(tail)}`, () => {
      p.put('capsrc/capability.json', capability('1.1.0'));
      p.refused(['capability', 'update', ...tail], 'pass either <id> or --all, not both');
    });
  }
  test('update, to a newer version at the source', () => p.guarded(['capability', 'update', 'zzcap']));
  test('disable', () => p.guarded(['capability', 'disable', 'ui']));
  test('enable, with a flag before the id', () => p.guarded(['capability', 'enable', '--scope', 'project', 'ui']));
  test('set', () => p.guarded(['capability', 'set', 'ui', '--gate', 'workflow.ui_safety_gate=false']));
  test('remove, with a flag before the id', () => p.guarded(['capability', 'remove', '--purge-data', 'zzcap']));
  test('trust revoke, with a flag before the id', () => {
    p.changes(['capability', 'install', '--scope', 'project', './capsrc']);
    p.guarded(['capability', 'trust', 'revoke', '--project', '.', 'zzcap']);
  });
});

describe('#6090 the other verbs that write refuse before they write', () => {
  const p = project(({ put }) => {
    put('.planning/config.json', '{"intel":{"enabled":true}}');
    put('.planning/REQUIREMENTS.md', '# Requirements\n\n- [ ] **REQ-01**: one\n');
    put('analysis.json', JSON.stringify({
      profile_version: '1.0', analyzed_at: '2026-01-01T00:00:00Z', data_source: 'questionnaire',
      projects_analyzed: [], message_count: 0, dimensions: {},
    }));
  });

  // `--skills-dir --write` must not write the default manifest; before the control writes it.
  for (const tail of [['--skills-dir'], ['--skills-dir', '--write']]) {
    test(`skill-manifest ${tail.join(' ')}`, () => p.refused(['skill-manifest', ...tail], 'Missing value for --skills-dir'));
  }

  // In order: `windows fixed` closes the window that `windows append` adds.
  for (const argv of [
    ['estimate-calibrate'],
    ['generate-claude-md'],
    ['generate-claude-profile', '--analysis', 'analysis.json'],
    ['generate-dev-preferences', '--analysis', 'analysis.json'],
    ['write-profile', '--input', 'analysis.json'],
    ['skill-manifest', '--write'],
    ['intel', 'snapshot'],
    ['requirements', 'mark-complete', 'REQ-01'],
    ['windows', 'append', '--kind', 'stub', '--phase', '3', '--description', 'd'],
    ['windows', 'fixed', '1'],
  ]) {
    test(argv.join(' '), () => p.guarded(argv));
  }
});

describe('#6090 the worktree verbs that write refuse before they write', () => {
  let base;
  const p = project(({ root, git, put }) => {
    base = git(['rev-parse', 'HEAD']).trim();
    git(['worktree', 'add', 'wt/a2', '-b', 'agent-a2']);
    put('wave.json', JSON.stringify({ orchestrator_root: root(), worktrees: [] }));
  });
  const entry = (id, dir) => ['--manifest', 'wave.json', '--agent-id', id, '--path', dir, '--branch', `agent-${id}`, '--base', base];
  const a2 = () => path.join(p.root(), 'wt/a2');

  test('create', () => p.guarded(['worktree', 'create', ...entry('a1', 'wt/a1'), '--root', 'wt']));
  test('record-agent', () => p.guarded(['worktree', 'record-agent', ...entry('a2', a2())]));
  test('set-baseref', () => p.guarded(['worktree', 'set-baseref']));
  test('worker-record', () => {
    p.guarded(['worktree', 'worker-record', '--path', a2(), '--pid', '1', '--plan', '01', '--summary-path', 's.md']);
  });
  test('worker-complete', () => p.guarded(['worktree', 'worker-complete', '--path', a2(), '--exit-code', '0']));

  // The optional texts take the next token whatever it looks like, and bare they count as not given.
  for (const [code, tail] of [['1', ['--note']], ['2', ['--note', '--left behind']]]) {
    test(`worker-complete ${tail.join(' ')}`, () => {
      p.changes(['worktree', 'worker-complete', '--path', a2(), '--exit-code', code, ...tail]);
    });
  }
  // A record is refused while one is running, so each row completes what it recorded.
  // [tail, the log file and executor runtime the record then holds]
  for (const [tail, logFile, executorRuntime] of [
    [['--log-file'], null, undefined],
    [['--executor-runtime'], null, undefined],
    [['--log-file', '--x.log'], '--x.log', undefined],
    [['--executor-runtime', '--x'], null, '--x'],
  ]) {
    test(`worker-record ${tail.join(' ')}`, () => {
      p.changes(['worktree', 'worker-record', '--path', a2(), '--pid', '2', '--plan', '01', '--summary-path', 's.md', ...tail]);
      const record = JSON.parse(fs.readFileSync(`${a2()}.worker.json`, 'utf8'));
      assert.deepEqual(
        { logFile: record.logFile, executorRuntime: record.executorRuntime },
        { logFile: logFile === null ? '' : path.join(p.root(), logFile), executorRuntime },
      );
      p.changes(['worktree', 'worker-complete', '--path', a2(), '--exit-code', '0']);
    });
  }
});

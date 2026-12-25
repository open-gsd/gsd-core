'use strict';

/**
 * #6090: a refused call of a verb that writes or deletes does nothing. Every destructive row has
 * something to destroy, and its control then runs the accepted call to show that it was there.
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
  const git = (argv) => String(gitOrThrow(argv, { cwd: root }).stdout ?? '');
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
    root = fs.realpathSync(createTempProject());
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
  return {
    run,
    state,
    /** `argv` is refused, the message holds `named`, and nothing changes. */
    refused(argv, named, expected = { exitCode: argv[0] === 'worktree' ? 2 : 1, reason: USAGE }) {
      const start = state();
      const r = run(argv);
      const body = lastJsonLine(r.stderr);
      assert.deepEqual({ exitCode: r.exitCode, reason: body?.reason }, expected, `${argv.join(' ')}: ${r.stderr || r.stdout}`);
      assert.ok(String(body.message).includes(named), `${argv.join(' ')}: ${body.message}`);
      assert.deepEqual(state(), start, `${argv.join(' ')} changed the project`);
    },
    /** The accepted call changes what the refused ones left alone. */
    changes(argv) {
      const start = state();
      const r = run(argv);
      assert.equal(r.exitCode, 0, `${argv.join(' ')}: ${r.stderr || r.stdout}`);
      assert.notDeepEqual(state(), start, `${argv.join(' ')} changed nothing`);
    },
  };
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
  const argv = ['worktree', 'cleanup-wave', '--manifest', 'wave.json'];

  test('an undeclared flag', () => p.refused([...argv, SENTINEL], SENTINEL));
  test('control: the accepted call merges and removes it', () => p.changes(argv));
});

describe('#6090 worktree reap-orphans refused, with a real orphan', () => {
  const p = project(({ root, git, put }) => {
    git(['worktree', 'add', 'wt/orphan', '-b', BRANCH]);
    // A lock whose owner is gone, older than the sweep's age guard.
    put('.git/worktrees/orphan/locked', '2147483646');
    fs.utimesSync(path.join(root(), '.git/worktrees/orphan/locked'), new Date(0), new Date(0));
  });

  test('an undeclared flag', () => p.refused(['worktree', 'reap-orphans', SENTINEL], SENTINEL));
  test('control: the accepted call removes it', () => p.changes(['worktree', 'reap-orphans']));
});

describe('#6090 capability remove and update refused, with one installed', () => {
  const p = project(({ put, run }) => {
    put('capsrc/capability.json', JSON.stringify({
      id: 'zzcap', role: 'feature', version: '1.0.0', title: 'zzcap', description: 'd', tier: 'standard',
      requires: [], runtimeCompat: { supported: ['*'], unsupported: [] },
      skills: [], agents: [], hooks: [], config: {}, steps: [], contributions: [], gates: [],
    }));
    const installed = run(['capability', 'install', './capsrc']);
    assert.equal(installed.exitCode, 0, installed.stderr);
  });

  test('update with an undeclared flag', () => p.refused(['capability', 'update', 'zzcap', SENTINEL], SENTINEL));
  test('remove with an undeclared flag', () => p.refused(['capability', 'remove', 'zzcap', SENTINEL], SENTINEL));
  for (const tail of [['--all', 'zzcap'], ['zzcap', '--all']]) {
    test(`update ${tail.join(' ')}`, () => p.refused(['capability', 'update', ...tail], 'pass either <id> or --all, not both'));
  }
  test('control: the id is read after a flag, and the accepted remove removes it', () => {
    p.changes(['capability', 'remove', '--purge-data', 'zzcap']);
  });
});

describe('#6090 the other verbs that write refuse before they write', () => {
  const p = project(({ put }) => {
    put('analysis.json', '{"dimensions":{}}');
    put('wave.json', '{"orchestrator_root":".","worktrees":[]}');
  });
  const WAVE = ['--manifest', 'wave.json', '--agent-id', 'a1', '--path', 'wt/a1', '--branch', BRANCH, '--base', 'HEAD'];
  for (const argv of [
    ['capability', 'install', './zz-no-such-capability'],
    ['capability', 'set', 'ui', '--gate', 'workflow.ui_safety_gate=false'],
    ['capability', 'enable', 'zz-cap'],
    ['capability', 'disable', 'zz-cap'],
    ['capability', 'trust', 'revoke', 'zz-cap'],
    ['estimate-calibrate'],
    ['generate-claude-md'],
    ['generate-claude-profile', '--analysis', 'analysis.json'],
    ['generate-dev-preferences', '--analysis', 'analysis.json'],
    ['write-profile', '--input', 'analysis.json'],
    ['skill-manifest', '--write'],
    ['intel', 'snapshot'],
    ['intel', 'update'],
    ['requirements', 'mark-complete', 'REQ-01'],
    ['windows', 'append', '--kind', 'stub', '--phase', '3', '--description', 'd'],
    ['windows', 'fixed', '1'],
    ['worktree', 'create', ...WAVE, '--root', 'wt'],
    ['worktree', 'record-agent', ...WAVE],
    ['worktree', 'set-baseref'],
    ['worktree', 'worker-record', '--path', 'wt/a1', '--pid', '1', '--plan', '01', '--summary-path', 's.md'],
    ['worktree', 'worker-complete', '--path', 'wt/a1', '--exit-code', '0'],
  ]) {
    const reason = argv[0] === 'windows' ? 'windows_usage' : USAGE;
    test(argv.join(' '), () => p.refused([...argv, SENTINEL], SENTINEL, { exitCode: argv[0] === 'worktree' ? 2 : 1, reason }));
  }

  // `--skills-dir --write` must not write the default manifest.
  for (const tail of [['--skills-dir'], ['--skills-dir', '--write']]) {
    test(`skill-manifest ${tail.join(' ')}`, () => p.refused(['skill-manifest', ...tail], 'Missing value for --skills-dir'));
  }
  for (const flag of ['config-dir', 'runtime']) {
    test(`capability state --${flag} ""`, () => p.refused(['capability', 'state', `--${flag}`, ''], `Missing value for --${flag}`));
  }
  for (const flag of ['path', 'root']) {
    test(`worker-status --${flag} without a value, beside the other flag`, () => {
      const other = flag === 'path' ? 'root' : 'path';
      p.refused(['worktree', 'worker-status', `--${flag}`, `--${other}`, 'wt'], `Missing value for --${flag}`);
    });
  }
  test('task is-behavior-adding --task-content alone prints the usage', () => {
    p.refused(['task', 'is-behavior-adding', '--task-content'], 'Usage: task.is-behavior-adding');
  });
  test('workstream set <name> --clear says that --clear takes no name', () => {
    p.refused(['workstream', 'set', 'foo', '--clear'], '--clear takes no name');
  });
  test('windows append --zz=1 names --zz', () => {
    p.refused(['windows', 'append', '--zz=1'], 'Unknown flag: --zz', { exitCode: 1, reason: 'windows_usage' });
    assert.doesNotMatch(p.run(['windows', 'append', '--zz=1']).stderr, /--zz=1/);
  });
  test('a control character from argv is shown escaped', () => {
    const r = p.run(['git', 'base-branch', 'a\u001b[2Jb']);
    assert.equal(r.exitCode, 1, r.stderr);
    assert.ok(lastJsonLine(r.stderr).message.includes('a\\u001b[2Jb'), r.stderr);
  });
});

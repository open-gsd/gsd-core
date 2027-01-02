'use strict';

/**
 * #6530 (part 1): `init.quick --resume <slug>` returns the task's own quick id,
 * slug and task directory, never a new one, and writes nothing.
 *
 * Every case drives the real CLI (`gsd-tools init quick ...`) through
 * `runGsdTools`; failures are asserted on the typed `--json-errors` payload,
 * never on prose. The spawned-binary cases live in
 * tests/quick-resume.process.test.cjs.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup, toPosixPath } = require('./helpers.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { hasLegacyQuickTaskRow, resolveQuickResume, splitQuickResumeArgs } = require('../gsd-core/bin/lib/quick-resume.cjs');
const { hasQuickTaskRow, allocateIdsGivenUsed } = require('../gsd-core/bin/lib/quick-batch.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { span } = require('./helpers/doc-bash-span.cjs');
const { skipUnless, skipIfNoShell } = require('./helpers/bash-probe.cjs');
const { GIT_FIXTURE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { runHook, runGit, requireExited } = require('./helpers/process-seam.cjs');
const { quickHookCallLines, fenceLines, fenceShell } = require('./helpers/quick-render-calls.cjs');

const DAY_MS = 24 * 60 * 60 * 1000;
// The `resume` facts of a task directory with no plan, no summary and no STATE.md row.
const NO_FILES = Object.freeze({ has_plan: false, plan_runnable: false, has_summary: false, plan_file: null, summary_file: null, state_row: false, has_task_file: false });
const PINNED_MS = 1_700_000_000_000; // 2023-11-14T22:13:20Z

function quickRoot(dir, ...ws) {
  return ws.length
    ? path.join(dir, '.planning', 'workstreams', ws[0], 'quick')
    : path.join(dir, '.planning', 'quick');
}

function makeTask(dir, name, files = {}, root = quickRoot(dir)) {
  const taskDir = path.join(root, name);
  fs.mkdirSync(taskDir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(taskDir, file), content);
  }
  return taskDir;
}

/** Every path under the fixture with its size and mtime: proof that a call wrote nothing. */
function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const st = fs.lstatSync(p);
      out.push(`${path.relative(dir, p)}|${e.isDirectory() ? 'd' : st.size}|${st.mtimeMs}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

function clockEnv(ms) {
  return { GSD_TEST_MODE: '1', GSD_NOW_MS: String(ms), TZ: 'UTC' };
}

function initQuick(dir, args, env = {}) {
  return runGsdTools(['init', 'quick', ...args], dir, env);
}

function okJson(result) {
  assert.ok(result.success, `command failed: ${result.error}`);
  return JSON.parse(result.output);
}

/** The typed `--json-errors` payload of a failed call. */
function failure(dir, args, env = {}) {
  const result = runGsdTools(['init', 'quick', ...args, '--json-errors'], dir, env);
  assert.equal(result.success, false, `expected a failure, got: ${result.output}`);
  assert.equal(result.exitCode, 1);
  return JSON.parse(result.error.trim().split('\n').pop());
}

describe('#6530 init.quick --resume keeps the task\'s quick id and slug', () => {
  let tmpDir;

  beforeEach(() => {
    // Realpath'd because the CLI anchors on process.cwd(), which the OS reports resolved (macOS: /var -> /private/var).
    tmpDir = fs.realpathSync(createTempProject('gsd-quick-resume-'));
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('returns the existing quick id, slug and task directory and writes nothing', () => {
    const taskDir = makeTask(tmpDir, '260101-abc-fix-login', { '260101-abc-PLAN.md': '# plan\n' });
    const before = snapshot(tmpDir);

    const out = okJson(initQuick(tmpDir, ['--resume', 'fix-login'], clockEnv(PINNED_MS)));

    assert.equal(out.quick_id, '260101-abc');
    assert.equal(out.slug, 'fix-login');
    assert.equal(out.task_dir, toPosixPath(taskDir));
    assert.equal(out.legacy, false);
    assert.equal(out.description, null);
    assert.deepEqual(out.resume, {
      has_plan: true,
      plan_runnable: false,
      has_summary: false,
      plan_file: toPosixPath(path.join(taskDir, '260101-abc-PLAN.md')),
      summary_file: null,
      state_row: false,
      has_task_file: false,
    });
    assert.deepEqual(snapshot(tmpDir), before, 'init.quick --resume must not write anything');
  });

  test('the id does not depend on the clock: calls days apart return the directory\'s id', () => {
    makeTask(tmpDir, '260101-abc-fix-login');
    const first = okJson(initQuick(tmpDir, ['--resume', 'fix-login'], clockEnv(PINNED_MS)));
    const later = okJson(initQuick(tmpDir, ['--resume', 'fix-login'], clockEnv(PINNED_MS + 3 * DAY_MS + 7000)));
    assert.equal(first.quick_id, '260101-abc');
    assert.equal(later.quick_id, '260101-abc');
    // Control: a first run at the same instant mints a clock id, which is not the task's.
    const fresh = okJson(initQuick(tmpDir, ['some', 'task'], clockEnv(PINNED_MS)));
    assert.notEqual(fresh.quick_id, '260101-abc');
  });

  test('--resume=<slug> is the same request as --resume <slug>', () => {
    makeTask(tmpDir, '260101-abc-fix-login');
    const spaced = okJson(initQuick(tmpDir, ['--resume', 'fix-login']));
    const eq = okJson(initQuick(tmpDir, ['--resume=fix-login']));
    assert.equal(spaced.quick_id, '260101-abc');
    assert.equal(eq.quick_id, '260101-abc');
    assert.equal(eq.task_dir, spaced.task_dir);
  });

  test('matches the whole slug: a slug that is a suffix of another task\'s slug finds only its own task', () => {
    const own = makeTask(tmpDir, '260101-abc-fix-login');
    const other = makeTask(tmpDir, '260102-def-other-fix-login');
    const a = okJson(initQuick(tmpDir, ['--resume', 'fix-login']));
    const b = okJson(initQuick(tmpDir, ['--resume', 'other-fix-login']));
    assert.equal(a.task_dir, toPosixPath(own));
    assert.equal(b.task_dir, toPosixPath(other));
    assert.equal(b.quick_id, '260102-def');
  });

  test('a slug that matches two task directories is refused and both are listed', () => {
    makeTask(tmpDir, '260102-def-fix-login');
    makeTask(tmpDir, '260101-abc-fix-login');
    const before = snapshot(tmpDir);
    const err = failure(tmpDir, ['--resume', 'fix-login']);
    assert.equal(err.reason, 'quick_resume_ambiguous');
    assert.deepEqual(err.matches, ['260101-abc-fix-login', '260102-def-fix-login']);
    assert.deepEqual(snapshot(tmpDir), before);
  });

  test('a current and a legacy directory with the same slug are ambiguous too', () => {
    makeTask(tmpDir, '260101-abc-fix-login');
    makeTask(tmpDir, '20250101-fix-login');
    const err = failure(tmpDir, ['--resume', 'fix-login']);
    assert.equal(err.reason, 'quick_resume_ambiguous');
    assert.deepEqual(err.matches, ['20250101-fix-login', '260101-abc-fix-login']);
  });

  test('a legacy YYYYMMDD-<slug> directory matches with quick_id null and legacy true', () => {
    const taskDir = makeTask(tmpDir, '20250101-fix-login', { 'PLAN.md': '# plan\n', 'SUMMARY.md': '---\nstatus: complete\n---\n' });
    const out = okJson(initQuick(tmpDir, ['--resume', 'fix-login'], clockEnv(PINNED_MS)));
    assert.equal(out.quick_id, null);
    assert.equal(out.legacy, true);
    assert.equal(out.slug, 'fix-login');
    assert.equal(out.task_dir, toPosixPath(taskDir));
    assert.deepEqual(out.resume, {
      has_plan: true,
      plan_runnable: false,
      has_summary: true,
      plan_file: toPosixPath(path.join(taskDir, 'PLAN.md')),
      summary_file: toPosixPath(path.join(taskDir, 'SUMMARY.md')),
      state_row: false,
      has_task_file: false,
    });
  });

  // A resumed legacy run writes `<id prefix>-PLAN.md` / `-SUMMARY.md` (the workflow sets quick_id
  // to the id prefix) beside the bare files a legacy directory may hold; the prefixed file wins,
  // and resume names the winner, so the next resume reads the same file the run continued.
  test('a legacy directory holding both a bare and a prefixed plan and summary reports the prefixed files', () => {
    const taskDir = makeTask(tmpDir, '20250101-fix-login', {
      'PLAN.md': '# old plan\n',
      'SUMMARY.md': '---\nstatus: in-progress\n---\n',
      '20250101-PLAN.md': '# plan\n',
      '20250101-SUMMARY.md': '---\nstatus: complete\n---\n',
    });
    const out = okJson(initQuick(tmpDir, ['--resume', 'fix-login']));
    assert.equal(out.quick_id, null);
    assert.equal(out.resume.plan_file, toPosixPath(path.join(taskDir, '20250101-PLAN.md')));
    assert.equal(out.resume.summary_file, toPosixPath(path.join(taskDir, '20250101-SUMMARY.md')));
  });

  // The first quick workflow numbered tasks `NNN-<slug>` (three digits, `printf "%03d"`), with
  // `NNN-PLAN.md` / `NNN-SUMMARY.md` and a STATE.md row whose `#` is that number; the old
  // `*-<slug>` glob resumed them, so the exact lookup must too.
  test('a legacy NNN-<slug> directory matches with quick_id null, legacy true and its numbered STATE.md row', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ quick_branch_template: 'gsd/quick-{quick}-{slug}' }),
    );
    const taskDir = makeTask(tmpDir, '001-fix-login', { '001-PLAN.md': '# plan\n', '001-SUMMARY.md': '---\nstatus: complete\n---\n' });
    makeTask(tmpDir, '002-other');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), [
      '# STATE',
      '',
      '## Quick Tasks Completed',
      '',
      '| # | Description | Date | Commit | Directory |',
      '|---|-------------|------|--------|-----------|',
      '| 001 | Fix login | 2026-02-07 | abc1234 | [001-fix-login](./quick/001-fix-login/) |',
      '',
    ].join('\n'));
    const out = okJson(initQuick(tmpDir, ['--resume', 'fix-login'], clockEnv(PINNED_MS)));
    assert.equal(out.quick_id, null);
    assert.equal(out.legacy, true);
    assert.equal(out.slug, 'fix-login');
    assert.equal(out.task_dir, toPosixPath(taskDir));
    assert.equal(out.branch_name, 'gsd/quick-001-fix-login');
    assert.deepEqual(out.resume, {
      has_plan: true,
      plan_runnable: false,
      has_summary: true,
      plan_file: toPosixPath(path.join(taskDir, '001-PLAN.md')),
      summary_file: toPosixPath(path.join(taskDir, '001-SUMMARY.md')),
      state_row: true,
      has_task_file: false,
    });
    assert.equal(okJson(initQuick(tmpDir, ['--resume', 'other'])).resume.state_row, false);
  });

  test('branch_name is built from the task\'s own id (and a legacy directory\'s date prefix), not the clock', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ quick_branch_template: 'gsd/quick-{quick}-{slug}' }),
    );
    makeTask(tmpDir, '260101-abc-fix-login');
    makeTask(tmpDir, '20250101-old-task');
    const current = okJson(initQuick(tmpDir, ['--resume', 'fix-login'], clockEnv(PINNED_MS)));
    const legacy = okJson(initQuick(tmpDir, ['--resume', 'old-task'], clockEnv(PINNED_MS)));
    assert.equal(current.branch_name, 'gsd/quick-260101-abc-fix-login');
    assert.equal(legacy.branch_name, 'gsd/quick-20250101-old-task');
  });

  test('has_summary and state_row report the task\'s summary file and STATE.md row', () => {
    const doneDir = makeTask(tmpDir, '260101-abc-fix-login', {
      '260101-abc-PLAN.md': '# plan\n',
      '260101-abc-SUMMARY.md': '---\nstatus: complete\n---\n',
    });
    makeTask(tmpDir, '260102-def-other');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), [
      '# STATE',
      '',
      '## Quick Tasks Completed',
      '',
      '| # | Description | Date | Commit | Status | Directory |',
      '| --- | --- | --- | --- | --- | --- |',
      '| 260101-abc | Fix login | 2026-01-01 | abc1234 | complete | [260101-abc-fix-login](./quick/260101-abc-fix-login/) |',
      '',
    ].join('\n'));
    const done = okJson(initQuick(tmpDir, ['--resume', 'fix-login']));
    const open = okJson(initQuick(tmpDir, ['--resume', 'other']));
    assert.deepEqual(done.resume, {
      has_plan: true,
      plan_runnable: false,
      has_summary: true,
      plan_file: toPosixPath(path.join(doneDir, '260101-abc-PLAN.md')),
      summary_file: toPosixPath(path.join(doneDir, '260101-abc-SUMMARY.md')),
      state_row: true,
      has_task_file: false,
    });
    assert.deepEqual(open.resume, NO_FILES);
  });

  test('state_row is false when only a later section holds a pipe row naming the task', () => {
    const dir = '261201-abc-fix-login';
    fs.mkdirSync(path.join(tmpDir, '.planning', 'quick', dir), { recursive: true });
    const row = `| 261201-abc | fix login | 2026-12-01 | x | ${directoryCell('link', dir)} |`;
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    const table = quickTasksTable([['1', '-']], { heading: '### Quick Tasks Completed' });
    fs.writeFileSync(statePath, `# STATE\n\n${table}\n## Notes\n\nTo re-check next week:\n\n${row}\n`);
    assert.equal(okJson(initQuick(tmpDir, ['--resume', 'fix-login'])).resume.state_row, false);
    fs.writeFileSync(statePath, `# STATE\n\n${table}\n${row}\n\n## Notes\n`);
    assert.equal(okJson(initQuick(tmpDir, ['--resume', 'fix-login'])).resume.state_row, true, 'the same row below a gap in the table counts');
  });

  test('has_task_file reports whether the task directory holds the task\'s own <quick_id>-TASK.json (#6533)', () => {
    const rows = [
      ['none', '260101-abc-no-file', {}, false],
      ['its own', '260101-abd-own-file', { '260101-abd-TASK.json': '{}' }, true],
      ['unparsable, never read', '260101-abe-bad-file', { '260101-abe-TASK.json': 'not json' }, true],
      ['another id\'s', '260101-abf-other-file', { '260101-abc-TASK.json': '{}' }, false],
      ['a bare name', '260101-abg-bare-file', { 'TASK.json': '{}' }, false],
      ['a legacy directory', '20260101-legacy-file', { '20260101-TASK.json': '{}' }, false],
    ];
    for (const [name, dir, files, expected] of rows) {
      makeTask(tmpDir, dir, files);
      const slug = dir.replace(/^\d+(?:-[0-9a-z]{3}(?=-))?-/, '');
      assert.equal(okJson(initQuick(tmpDir, ['--resume', slug])).resume.has_task_file, expected, name);
    }
    fs.mkdirSync(path.join(makeTask(tmpDir, '260101-abh-dir-file'), '260101-abh-TASK.json'));
    assert.equal(okJson(initQuick(tmpDir, ['--resume', 'dir-file'])).resume.has_task_file, false, 'a directory of that name');
  });

  test('a legacy directory\'s state_row looks up the STATE.md row keyed by its date prefix and naming its directory', () => {
    const doneDir = makeTask(tmpDir, '20250101-fix-login', { 'PLAN.md': '# plan\n' });
    // Same day, so the same date prefix: only the Directory cell tells the two rows apart.
    makeTask(tmpDir, '20250101-other');
    // A directory whose name is only a prefix of the row's directory is not named by it.
    makeTask(tmpDir, '20250101-fix');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), [
      '# STATE',
      '',
      '## Quick Tasks Completed',
      '',
      '| # | Description | Date | Commit | Status | Directory |',
      '| --- | --- | --- | --- | --- | --- |',
      '| 20250101 | Fix login | 2025-01-01 | abc1234 | complete | [20250101-fix-login](./quick/20250101-fix-login/) |',
      '',
    ].join('\n'));
    const done = okJson(initQuick(tmpDir, ['--resume', 'fix-login']));
    const open = okJson(initQuick(tmpDir, ['--resume', 'other']));
    const shorter = okJson(initQuick(tmpDir, ['--resume', 'fix']));
    assert.equal(done.legacy, true);
    assert.equal(done.quick_id, null);
    assert.deepEqual(done.resume, {
      has_plan: true,
      plan_runnable: false,
      has_summary: false,
      plan_file: toPosixPath(path.join(doneDir, 'PLAN.md')),
      summary_file: null,
      state_row: true,
      has_task_file: false,
    });
    assert.deepEqual(open.resume, NO_FILES);
    assert.deepEqual(shorter.resume, NO_FILES);
  });

  test('mode flags still decide the section manifest, as on a first run', () => {
    makeTask(tmpDir, '260101-abc-fix-login');
    for (const flags of [[], ['--validate'], ['--full'], ['--discuss', '--research']]) {
      const resumed = okJson(initQuick(tmpDir, ['--resume', 'fix-login', ...flags]));
      const first = okJson(initQuick(tmpDir, ['fix', 'login', ...flags]));
      assert.deepEqual(resumed.section_manifest, first.section_manifest, `flags ${flags.join(' ') || '(none)'}`);
    }
  });

  test('looks only in the active workstream\'s quick directory', () => {
    const wsDir = path.join(tmpDir, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(wsDir, { recursive: true });
    const wsTask = makeTask(tmpDir, '260101-abc-ws-task', {}, quickRoot(tmpDir, 'alpha'));
    makeTask(tmpDir, '260101-xyz-root-task');
    const out = okJson(initQuick(tmpDir, ['--resume', 'ws-task'], { GSD_WORKSTREAM: 'alpha' }));
    assert.equal(out.task_dir, toPosixPath(wsTask));
    const err = failure(tmpDir, ['--resume', 'root-task'], { GSD_WORKSTREAM: 'alpha' });
    assert.equal(err.reason, 'quick_resume_not_found');
  });

  describe('no such task', () => {
    test('no directory with that slug', () => {
      makeTask(tmpDir, '260101-abc-fix-login');
      assert.equal(failure(tmpDir, ['--resume', 'fix-logout']).reason, 'quick_resume_not_found');
    });

    test('no quick directory at all', () => {
      assert.equal(failure(tmpDir, ['--resume', 'fix-login']).reason, 'quick_resume_not_found');
      assert.equal(fs.existsSync(quickRoot(tmpDir)), false, 'the lookup must not create .planning/quick');
    });

    test('.planning/quick is a file', () => {
      fs.writeFileSync(quickRoot(tmpDir), 'not a directory');
      assert.equal(failure(tmpDir, ['--resume', 'fix-login']).reason, 'quick_resume_not_found');
    });

    test('a file named like a task directory is not a task', () => {
      fs.mkdirSync(quickRoot(tmpDir), { recursive: true });
      fs.writeFileSync(path.join(quickRoot(tmpDir), '260101-abc-fix-login'), '');
      assert.equal(failure(tmpDir, ['--resume', 'fix-login']).reason, 'quick_resume_not_found');
    });

    test('(control) a symlink to a task directory, named like a task, is not a task', (t) => {
      const real = makeTask(tmpDir, '260101-abc-fix-login', { '260101-abc-PLAN.md': '# plan\n' }, path.join(tmpDir, 'elsewhere'));
      fs.mkdirSync(quickRoot(tmpDir), { recursive: true });
      try {
        fs.symlinkSync(real, path.join(quickRoot(tmpDir), '260101-abc-fix-login'), 'dir');
      } catch (e) {
        if (e.code === 'EPERM') return t.skip('creating a symlink needs privileges on this platform');
        throw e;
      }
      assert.ok(fs.statSync(path.join(quickRoot(tmpDir), '260101-abc-fix-login')).isDirectory(), 'the link resolves to a directory');
      assert.equal(failure(tmpDir, ['--resume', 'fix-login']).reason, 'quick_resume_not_found');
    });

    test('a directory whose prefix is not a quick id, a legacy date or a legacy number does not match', () => {
      makeTask(tmpDir, '2601-abc-fix-login');
      makeTask(tmpDir, '260101-ABC-fix-login');
      makeTask(tmpDir, 'x260101-abc-fix-login');
      // A legacy number is exactly three digits.
      makeTask(tmpDir, '01-fix-login');
      makeTask(tmpDir, '0001-fix-login');
      assert.equal(failure(tmpDir, ['--resume', 'fix-login']).reason, 'quick_resume_not_found');
    });
  });

  test('an unreadable quick directory fails with a typed error, not a crash or an empty answer', (t) => {
    makeTask(tmpDir, '260101-abc-fix-login');
    const quickDir = quickRoot(tmpDir);
    const real = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', function (p, ...rest) {
      if (path.resolve(String(p)) === quickDir) {
        const e = new Error('EACCES: permission denied');
        e.code = 'EACCES';
        throw e;
      }
      return real.call(fs, p, ...rest);
    });
    const err = failure(tmpDir, ['--resume', 'fix-login']);
    assert.equal(err.reason, 'unknown');
    assert.equal(err.code, 'EACCES');
  });

  describe('invalid input is refused before any lookup', () => {
    const hostile = [
      ['empty-ish', ' '],
      ['traversal', '..'],
      ['path separator', 'a/b'],
      ['uppercase', 'Fix-Login'],
      ['unicode', 'fix-lögin'],
      ['command substitution', '$(touch PWNED)'],
      ['backticks', '`touch PWNED`'],
      ['semicolon', 'a;touch PWNED'],
      ['over 60 chars', 'a'.repeat(61)],
    ];
    for (const [name, slug] of hostile) {
      test(`slug: ${name}`, () => {
        makeTask(tmpDir, '260101-abc-fix-login');
        const err = failure(tmpDir, ['--resume', slug]);
        assert.equal(err.reason, 'usage');
        assert.equal(fs.existsSync(path.join(tmpDir, 'PWNED')), false);
      });
    }

    // SLUG_RE is 1-60 characters: 0 (the empty rows below) and 61 are refused;
    // 1, 2, 59 and 60 are accepted.
    for (const length of [1, 2, 59, 60]) {
      test(`a ${length}-character slug is accepted`, () => {
        const slug = 'a'.repeat(length);
        makeTask(tmpDir, `260101-abc-${slug}`);
        assert.equal(okJson(initQuick(tmpDir, ['--resume', slug])).slug, slug);
      });
    }

    test('a slug that starts with "-" is refused: it would reach the CLI as a flag', () => {
      makeTask(tmpDir, '260101-abc--full');
      assert.deepEqual(resolveQuickResume(stubProjectContext(tmpDir), '-full'), { ok: false, reason: 'invalid_slug' });
      assert.equal(failure(tmpDir, ['--resume=-full']).reason, 'usage');
    });

    test('the lookup itself refuses a 0-character slug', () => {
      makeTask(tmpDir, '260101-abc-fix-login');
      assert.deepEqual(resolveQuickResume(stubProjectContext(tmpDir), ''), { ok: false, reason: 'invalid_slug' });
    });

    test('the lookup takes the ProjectContext, not a directory string (#4908)', () => {
      makeTask(tmpDir, '260101-abc-fix-login');
      assert.throws(() => resolveQuickResume(tmpDir, 'fix-login'), { name: 'TypeError' });
    });

    const usage = [
      ['missing value', ['--resume']],
      ['flag-shaped value', ['--resume', '--validate']],
      ['empty = value', ['--resume=']],
      ['empty value', ['--resume', '']],
      ['duplicate', ['--resume', 'fix-login', '--resume', 'fix-login']],
      ['duplicate, mixed forms', ['--resume', 'fix-login', '--resume=other']],
      ['a description as well', ['--resume', 'fix-login', 'more', 'words']],
    ];
    for (const [name, args] of usage) {
      test(`argv: ${name}`, () => {
        makeTask(tmpDir, '260101-abc-fix-login');
        const before = snapshot(tmpDir);
        assert.equal(failure(tmpDir, args).reason, 'usage');
        assert.deepEqual(snapshot(tmpDir), before);
      });
    }
  });

  test('without --resume, a description with unknown flags is unchanged', () => {
    const out = okJson(initQuick(tmpDir, ['add', 'a', '--dry-run', 'option', '--validate']));
    assert.equal(out.description, 'add a --dry-run option');
    assert.equal(out.slug, 'add-a-dry-run-option');
    assert.equal('legacy' in out, false, 'a first run carries no resume fields');
    assert.equal('resume' in out, false);
  });
});

describe('#6530 quick-resume properties', () => {
  // A valid slug: SLUG_RE refuses a leading "-" (a query like "-" is an invalid slug, not a miss).
  const slugArb = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,19}$/);
  const tokenArb = fc.string({ maxLength: 12 }).filter((t) => t !== '--resume' && !t.startsWith('--resume='));

  test('removing one --resume occurrence (either form) gives back exactly the other tokens', () => {
    fc.assert(
      // A value that starts with `--` is flag-shaped and is not consumed (the parser seam's rule), so keep it out here.
      fc.property(fc.array(tokenArb, { maxLength: 8 }), fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,19}$/), fc.nat(), fc.boolean(), (tokens, slug, at, eqForm) => {
        const pos = at % (tokens.length + 1);
        const inserted = eqForm ? [`--resume=${slug}`] : ['--resume', slug];
        const argv = [...tokens.slice(0, pos), ...inserted, ...tokens.slice(pos)];
        const split = splitQuickResumeArgs(argv);
        assert.equal(split.resumeCount, 1);
        assert.deepEqual(split.descriptionTokens, tokens);
        assert.deepEqual(splitQuickResumeArgs(tokens), { resumeCount: 0, descriptionTokens: tokens });
      }),
      { numRuns: 200 },
    );
  });

  // Parity (CLAUDE.md: two surfaces that share a grammar): the id `init.quick` mints at any
  // instant is the id quick-batch's copy of the allocator mints for that instant, and the
  // resume lookup's QUICK_ID_RE accepts it, so the task resumes under that same id.
  test('init.quick\'s allocator, quick-batch\'s copy and the resume grammar agree on every quick id', () => {
    fc.assert(
      fc.property(fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2099, 11, 31, 23, 59, 59) }), (ms) => {
        const dir = fs.realpathSync(createTempProject('gsd-quick-resume-ids-'));
        try {
          const minted = okJson(initQuick(dir, ['fix', 'login'], clockEnv(ms)));
          const d = new Date(ms);
          const dateStr = String(d.getUTCFullYear()).slice(-2)
            + String(d.getUTCMonth() + 1).padStart(2, '0')
            + String(d.getUTCDate()).padStart(2, '0');
          const block = Math.floor((d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds()) / 2);
          assert.deepEqual(allocateIdsGivenUsed(dateStr, block, 1, new Set()), [minted.quick_id]);
          fs.mkdirSync(minted.task_dir, { recursive: true });
          const resumed = okJson(initQuick(dir, ['--resume', minted.slug]));
          assert.equal(resumed.quick_id, minted.quick_id);
          assert.equal(resumed.task_dir, minted.task_dir);
        } finally {
          cleanup(dir);
        }
      }),
      { numRuns: 25 },
    );
  });

  test('a lookup finds a task exactly when its whole slug is a task directory\'s slug', (t) => {
    const root = createTempProject('gsd-quick-resume-prop-');
    t.after(() => cleanup(root));
    fc.assert(
      fc.property(fc.uniqueArray(slugArb, { minLength: 1, maxLength: 5 }), slugArb, (slugs, query) => {
        const dir = fs.mkdtempSync(path.join(root, 'run-'));
        slugs.forEach((slug, i) => makeTask(dir, `260101-a${String(i).padStart(2, '0')}-${slug}`));
        const r = resolveQuickResume(stubProjectContext(dir), query);
        const index = slugs.indexOf(query);
        if (index === -1) {
          assert.deepEqual(r, { ok: false, reason: 'not_found' });
        } else {
          assert.equal(r.ok, true);
          assert.equal(r.quick_id, `260101-a${String(index).padStart(2, '0')}`);
          assert.equal(r.slug, query);
        }
      }),
      { numRuns: 40 },
    );
  });
});

/** A STATE.md "Quick Tasks Completed" section: `rows` are `[#, Directory cell]` pairs. */
function quickTasksTable(rows, { heading = '## Quick Tasks Completed' } = {}) {
  return [
    heading,
    '',
    '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|',
    ...rows.map(([id, dir]) => `| ${id} | Task ${id} | 2025-01-01 | abc1234 | ${dir} |`),
    '',
  ].join('\n');
}

/** The three shapes a STATE.md `Directory` cell takes: a link, a plain path, a bare name. */
function directoryCell(form, dir) {
  if (form === 'link') return `[${dir}](./quick/${dir}/)`;
  if (form === 'path') return `./quick/${dir}/`;
  return dir;
}

// hasLegacyQuickTaskRow's direct rows (a legacy dated directory's STATE.md row). The function body
// is unchanged since the reviewed head, so each row passes there too (control); they pin branches
// the review found untested, and a mutation of each branch fails its row.
describe('#6530 hasLegacyQuickTaskRow', () => {
  const DIR = '20250101-fix-login';
  const doc = (rows, opts) => `# STATE\n\n${quickTasksTable(rows, opts)}`;

  test('(control) a — or empty Directory cell is no answer', () => {
    assert.equal(hasLegacyQuickTaskRow(doc([['20250101', '—']]), '20250101', DIR), false);
    assert.equal(hasLegacyQuickTaskRow(doc([['20250101', '']]), '20250101', DIR), false);
    // The same rows do carry the date, so the cell is what decides.
    assert.equal(hasQuickTaskRow(doc([['20250101', '—']]), '20250101'), true);
  });

  test('(control) a CRLF STATE.md finds the row', () => {
    const crlf = doc([['20250101', directoryCell('link', DIR)]]).replace(/\n/g, '\r\n');
    assert.ok(!/[^\r]\n/.test(crlf), 'every line ends in CRLF');
    assert.equal(hasLegacyQuickTaskRow(crlf, '20250101', DIR), true);
  });

  test('(control) a row naming the directory under another # does not match', () => {
    assert.equal(hasLegacyQuickTaskRow(doc([['20250102', directoryCell('link', DIR)]]), '20250101', DIR), false);
  });

  test('(control) the row may sit in a second Quick Tasks Completed section', () => {
    const state = [
      '# STATE',
      '',
      quickTasksTable([['20240101', directoryCell('link', '20240101-old')]]),
      '## Notes',
      '',
      'Prose between the two tables.',
      '',
      quickTasksTable([['20250101', directoryCell('link', DIR)]], { heading: '### Quick Tasks Completed (archive)' }),
    ].join('\n');
    assert.equal(hasLegacyQuickTaskRow(state, '20250101', DIR), true);
    assert.equal(hasLegacyQuickTaskRow(state, '20250101', '20250101-other'), false);
  });

  test('(control) a plain-path or bare Directory cell names the directory too', () => {
    assert.equal(hasLegacyQuickTaskRow(doc([['20250101', directoryCell('path', DIR)]]), '20250101', DIR), true);
    assert.equal(hasLegacyQuickTaskRow(doc([['20250101', directoryCell('bare', DIR)]]), '20250101', DIR), true);
    assert.equal(hasLegacyQuickTaskRow(doc([['20250101', directoryCell('path', DIR)]]), '20250101', '20250101-fix'), false);
  });

  test('(control) property: a link, path or bare Directory cell for d matches exactly when the directory name is d', () => {
    const dateArb = fc.stringMatching(/^\d{8}$/);
    const slugArb = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
    fc.assert(
      fc.property(
        dateArb,
        slugArb,
        fc.option(slugArb, { nil: null }),
        fc.constantFrom('link', 'path', 'bare'),
        (date, slug, otherSlug, form) => {
          const d = `${date}-${slug}`;
          const dirName = otherSlug === null ? d : `${date}-${otherSlug}`;
          const state = doc([[date, directoryCell(form, d)]]);
          assert.equal(hasLegacyQuickTaskRow(state, date, dirName), dirName === d, `${form} cell ${d} vs ${dirName}`);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// hasLegacyQuickTaskRow and hasQuickTaskRow judge the same rows (`quickTaskRows`). Over generated
// STATE.md files where every row's Directory cell names `<#>-task`, the two must agree for every id.
describe('#6530 hasLegacyQuickTaskRow agrees with hasQuickTaskRow', () => {
  test('(control) property: same answer on any STATE.md when each row names its own directory', () => {
    const dirOf = (id) => `${id}-task`;
    const idArb = fc.oneof(fc.stringMatching(/^\d{8}$/), fc.stringMatching(/^\d{6}-[0-9a-z]{3}$/), fc.stringMatching(/^\d{3}$/));
    const headingArb = fc.constantFrom(
      '## Quick Tasks Completed',
      '### Quick Tasks Completed (v1.2)',
      '## quick tasks completed',
      '# Quick Tasks Completed',
      // Not the Quick Tasks section: neither function may read these tables.
      '## Quick Tasks',
      '## Completed Quick Tasks',
    );
    const sectionArb = fc.oneof(
      fc.record({
        kind: fc.constant('table'),
        heading: headingArb,
        rows: fc.array(fc.tuple(idArb, fc.constantFrom('link', 'path', 'bare')), { maxLength: 4 }),
        // #6389: rows below a blank line (a split table), which both must read.
        below: fc.array(fc.tuple(idArb, fc.constantFrom('link', 'path', 'bare')), { maxLength: 2 }),
      }),
      // A Quick Tasks heading over a table of another schema.
      fc.record({ kind: fc.constant('foreign'), id: idArb }),
      fc.record({ kind: fc.constant('prose') }),
    );
    let agreedTrue = 0;
    fc.assert(
      fc.property(fc.array(sectionArb, { minLength: 1, maxLength: 4 }), fc.boolean(), fc.nat(), idArb, (sections, crlf, pick, stray) => {
        const ids = [];
        const parts = ['# STATE', ''];
        for (const s of sections) {
          if (s.kind === 'table') {
            for (const [id] of [...s.rows, ...s.below]) ids.push(id);
            parts.push(quickTasksTable(s.rows.map(([id, form]) => [id, directoryCell(form, dirOf(id))]), { heading: s.heading }));
            parts.push(...s.below.map(([id, form]) => `| ${id} | Task ${id} | 2025-01-01 | abc1234 | ${directoryCell(form, dirOf(id))} |`), '');
          } else if (s.kind === 'foreign') {
            ids.push(s.id);
            parts.push('## Quick Tasks Completed', '', '| # | Task |', '|---|------|', `| ${s.id} | ${dirOf(s.id)} |`, '');
          } else {
            parts.push('## Notes', '', 'Some prose.', '');
          }
        }
        let state = parts.join('\n');
        if (crlf) state = state.replace(/\n/g, '\r\n');
        for (const id of [...ids, stray, ids[pick % (ids.length || 1)] ?? stray]) {
          const quick = hasQuickTaskRow(state, id);
          assert.equal(hasLegacyQuickTaskRow(state, id, dirOf(id)), quick, `id ${id}`);
          if (quick) agreedTrue++;
        }
      }),
      { numRuns: 300 },
    );
    assert.ok(agreedTrue > 0, 'the generator must produce rows both functions find');
  });
});

// The quick workflow's resume path (gsd-core/workflows/quick.md), run as an agent shell runs it:
// each block's lines are extracted by their first words and run under bash, with `gsd_run`
// stubbed to record its argv and to answer `init.quick` with a chosen JSON.
describe('#6530 the quick workflow\'s resume path (bash, stub gsd_run)', { skip: skipUnless('bash', 'node') }, () => {
  const QUICK = 'gsd-core/workflows/quick.md';
  const step2 = () => span(QUICK, 'DISCUSS_PARAM=""', 'AGENT_SKILLS_RESEARCHER=');
  // Step 7c's append (the first, --validate form) and Step 8's docs commit.
  const step7c = () => span(QUICK, 'TASK_TITLE="${DESCRIPTION}"', 'gsd_run quick-tasks-append');
  const step8 = () => span(QUICK, 'gsd_run query commit "docs(quick-${quick_id}): ${DESCRIPTION}"', 'gsd_run query commit');
  const RS = '\x1e';
  const US = '\x1f';

  let work;
  beforeEach(() => {
    work = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gsd-quick-resume-wf-'));
  });
  afterEach(() => {
    cleanup(work);
  });

  /** Run `lines` in `work`; returns the exit status, stderr, probe output and every gsd_run argv. */
  function run(lines, { env = {}, preamble = [], probe = '' } = {}) {
    const log = path.join(work, 'argv.log');
    fs.writeFileSync(log, ''); // each run starts with an empty argv log
    const script = [
      `gsd_run() { printf '%s${US}' "$@" >> "$ARGV_LOG"; printf '${RS}' >> "$ARGV_LOG"; if [ "$1 $2" = "query init.quick" ]; then printf %s "$STUB_INIT"; fi; }`,
      ...preamble,
      ...lines,
      probe,
      '',
    ].join('\n');
    // Through the process seam (Git Bash on win32), so a slow or killed run shows in the CI log. No timeoutMs:
    // the child's exit decides, the seam's backstop bounds a hang, and a run that did not exit throws (#7148).
    const r = requireExited(runHook('-c', [script], {
      interpreter: 'bash',
      cwd: work,
      env: { ...process.env, GSD_WS: '', ARGV_LOG: log, STUB_INIT: '', ...env },
    }), 'workflow stub');
    const raw = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    const calls = raw.split(RS).filter(Boolean).map((rec) => rec.split(US).slice(0, -1));
    return { status: r.exitCode, stderr: r.stderr, stdout: r.stdout, calls };
  }

  const initCalls = (r) => r.calls.filter((argv) => argv[0] === 'query' && argv[1] === 'init.quick');
  const facts = (resume) => JSON.stringify({
    quick_id: '260101-abc',
    slug: 'fix-login',
    task_dir: '/p/.planning/quick/260101-abc-fix-login',
    ...(resume === undefined ? {} : { resume }),
  });
  const PROBE = 'printf "STAGE=%s\\nDESC=%s\\n" "$RESUME_STAGE" "$DESCRIPTION"';
  const read = (r, key) => new RegExp(`^${key}=(.*)$`, 'm').exec(r.stdout)?.[1];

  test('Step 2 takes the slug from `resume <slug>` in the arguments itself, with no RESUME_SLUG handed over', () => {
    const r = run(step2(), {
      env: { GSD_ARGS: 'resume fix-login --validate', STUB_INIT: facts({ has_plan: true, has_summary: false, state_row: false }) },
      preamble: ['unset RESUME_SLUG'],
      probe: PROBE,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(initCalls(r), [['query', 'init.quick', '--resume', 'fix-login', '--validate']]);
  });

  test('Step 2 refuses a resume slug outside the slug rule before any lookup', () => {
    for (const args of ['resume Fix-Login', 'resume -full', 'resume ../x', 'resume ']) {
      const r = run(step2(), { env: { GSD_ARGS: args, STUB_INIT: facts({ has_plan: true }) }, probe: PROBE });
      assert.notEqual(r.status, 0, `${JSON.stringify(args)} must stop the run`);
      assert.deepEqual(initCalls(r), [], `${JSON.stringify(args)} must not reach init.quick`);
    }
  });

  test('(control) a description that is only the word "resume", or starts with "resumed", is a first run', () => {
    for (const args of ['resume', 'resumed upload']) {
      const r = run(step2(), { env: { GSD_ARGS: args, STUB_INIT: facts() }, preamble: [`DESCRIPTION=${JSON.stringify(args)}`], probe: PROBE });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(initCalls(r), [['query', 'init.quick', args]]);
      assert.equal(read(r, 'STAGE'), '');
    }
  });

  test('Step 2 stops a resume whose init.quick answer carries no resume facts, instead of starting a new task', () => {
    for (const stub of [facts(), '', 'not json']) {
      const r = run(step2(), { env: { GSD_ARGS: 'resume fix-login', STUB_INIT: stub }, probe: PROBE });
      assert.notEqual(r.status, 0, `answer ${JSON.stringify(stub)} must stop the run`);
    }
  });

  test('Step 2 routes a resume by what the task already has; it never re-plans or re-executes', () => {
    const rows = [
      [{ has_plan: false, plan_runnable: false, has_summary: false, state_row: false }, 'unplanned'],
      [{ has_plan: true, plan_runnable: true, has_summary: false, state_row: false }, 'execute'],
      [{ has_plan: true, plan_runnable: true, has_summary: false, state_row: true }, 'execute'],
      [{ has_plan: true, plan_runnable: false, has_summary: false, state_row: false }, 'unrunnable'],
      [{ has_plan: true, has_summary: false, state_row: false }, 'unrunnable'],
      [{ has_plan: true, plan_runnable: true, has_summary: true, state_row: false }, 'record'],
      [{ has_plan: true, plan_runnable: false, has_summary: true, state_row: false }, 'record'],
      [{ has_plan: true, plan_runnable: true, has_summary: true, state_row: true }, 'done'],
    ];
    for (const [resume, stage] of rows) {
      const r = run(step2(), { env: { GSD_ARGS: 'resume fix-login', STUB_INIT: facts(resume) }, probe: PROBE });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(read(r, 'STAGE'), stage, JSON.stringify(resume));
    }
  });

  // Step 7's shell, fenced bash only, from its heading to 7d: what a `record` resume runs first.
  const step7 = () => {
    const lines = span(QUICK, '**Step 7: Update STATE.md**', '**7d. Update');
    const out = [];
    let inBash = false;
    for (const line of lines) {
      if (/^```bash\s*$/.test(line.trim())) { inBash = true; continue; }
      if (inBash && line.trim() === '```') { inBash = false; continue; }
      if (inBash) out.push(line);
    }
    return out;
  };
  const gitIn = (dir, ...args) => {
    const r = runGit(['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, timeoutMs: GIT_FIXTURE_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout.trim();
  };
  const TASK_BRANCH = 'gsd/quick-260101-abc-fix-login';
  const step7Preamble = (quickDir) => [
    `quick_id=260101-abc slug=fix-login DESCRIPTION=fix-login VERIFICATION_STATUS=passed branch_name=${TASK_BRANCH}`,
    quickDir === null ? 'unset QUICK_DIR' : `QUICK_DIR=${JSON.stringify(quickDir)}`,
  ];

  test('Step 7 records nothing from another branch: a record resume must be on the task branch first', () => {
    gitIn(work, 'init', '-q', '-b', 'main');
    gitIn(work, 'commit', '-q', '--allow-empty', '-m', 'base');
    gitIn(work, 'branch', TASK_BRANCH);
    const quickDir = path.join(work, '.planning', 'quick', '260101-abc-fix-login');
    // On another branch: no append, and the run stops.
    const away = run(step7(), { preamble: step7Preamble(quickDir) });
    assert.notEqual(away.status, 0, 'Step 7 must stop on a branch that is not the task branch');
    assert.equal(away.calls.filter((argv) => argv[0] === 'quick-tasks-append').length, 0);
    // On the task branch the append runs.
    gitIn(work, 'switch', '-q', TASK_BRANCH);
    const home = run(step7(), { preamble: step7Preamble(quickDir) });
    assert.equal(home.status, 0, home.stderr);
    assert.ok(home.calls.some((argv) => argv[0] === 'quick-tasks-append'));
  });

  test('Step 7 stops when QUICK_DIR was never set (Step 4 skipped)', () => {
    gitIn(work, 'init', '-q', '-b', TASK_BRANCH);
    gitIn(work, 'commit', '-q', '--allow-empty', '-m', 'base');
    const r = run(step7(), { preamble: step7Preamble(null) });
    assert.notEqual(r.status, 0, 'an unset QUICK_DIR must stop Step 7');
    assert.equal(r.calls.filter((argv) => argv[0] === 'quick-tasks-append').length, 0);
  });

  // The plan an `execute` resume runs is `${QUICK_DIR}/${quick_id}-PLAN.md`, built from validated
  // values, and only when it holds a task. A file name the resolver found never routes to execution.
  describe('which plan an `execute` resume runs', () => {
    const TASKS = '---\ntype: quick\n---\n\n<tasks>\n<task type="auto">\n  <name>Fix it</name>\n  <action>Do it</action>\n</task>\n</tasks>\n';
    const cases = [
      ['its own plan with a task', { '260101-abc-PLAN.md': TASKS }, true, 'execute'],
      ['a zero-byte plan (interrupted write)', { '260101-abc-PLAN.md': '' }, false, 'unrunnable'],
      ['a plan with no task (truncated)', { '260101-abc-PLAN.md': '---\ntype: quick\n---\n\n# Plan\n' }, false, 'unrunnable'],
      ['only a $(...)-named plan', { '$(touch pwned-sub)-PLAN.md': TASKS }, false, 'unrunnable'],
      ['only a backtick-named plan', { '`touch pwned-bt`-PLAN.md': TASKS }, false, 'unrunnable'],
      ['only a quote-named plan', { 'a"; touch pwned-dq; "-PLAN.md': TASKS }, false, 'unrunnable'],
      ['only a space-named plan', { 'a b-PLAN.md': TASKS }, false, 'unrunnable'],
      ['its own plan beside a $(...)-named one', { '260101-abc-PLAN.md': TASKS, '$(touch pwned-sub)-PLAN.md': TASKS }, true, 'execute'],
    ];
    for (const [name, files, runnable, stage] of cases) {
      // Windows refuses `"` in a file name, so that row runs only where the name can exist.
      const skip = process.platform === 'win32' && Object.keys(files).some((f) => f.includes('"')) ? 'win32 forbids " in file names' : false;
      test(`${name}: plan_runnable ${runnable}, stage ${stage}`, { skip }, () => {
        const project = fs.realpathSync(createTempProject('gsd-quick-resume-plan-'));
        try {
          makeTask(project, '260101-abc-fix-login', files);
          const init = initQuick(project, ['--resume', 'fix-login']);
          const out = okJson(init);
          assert.equal(out.resume.has_plan, true);
          assert.equal(out.resume.plan_runnable, runnable);
          const r = run(step2(), { env: { GSD_ARGS: 'resume fix-login', STUB_INIT: init.output }, probe: PROBE });
          assert.equal(r.status, 0, r.stderr);
          assert.equal(read(r, 'STAGE'), stage);
          assert.deepEqual(fs.readdirSync(work).filter((f) => f.startsWith('pwned')), []);
        } finally {
          cleanup(project);
        }
      });
    }

    test('a legacy task whose only plan is a bare PLAN.md is not executed', () => {
      const project = fs.realpathSync(createTempProject('gsd-quick-resume-plan-'));
      try {
        makeTask(project, '20250101-fix-login', { 'PLAN.md': TASKS });
        const out = okJson(initQuick(project, ['--resume', 'fix-login']));
        assert.equal(out.resume.has_plan, true);
        assert.equal(out.resume.plan_runnable, false);
      } finally {
        cleanup(project);
      }
    });
  });

  for (const shell of ['bash', 'zsh']) {
    test(`Step 4 (${shell}): a resumed run of a task that scheduled annotated hooks says they are not evaluated again (#6533)`, (t) => {
      if (skipIfNoShell(t, shell)) return;
      const call = quickHookCallLines().find((c) => c.text.includes('quick-tasks-task-json'));
      // The whole fence in a shell of its own, so the note depends only on what that fence can read.
      const say = (args, files) => {
        const dir = fs.mkdtempSync(path.join(work, 'a task-'));
        for (const f of files) fs.writeFileSync(path.join(dir, f), '{}');
        const description = path.join(dir, 'd.txt');
        fs.writeFileSync(description, 'fix login\n');
        const script = path.join(dir, 'fence.sh');
        fs.writeFileSync(script, ['gsd_run() { :; }', ...fenceShell({ taskDir: toPosixPath(dir), descriptionFile: toPosixPath(description) }), ...fenceLines(call, args, { whole: true }), ''].join('\n'));
        const r = requireExited(runHook(toPosixPath(script), [], { interpreter: shell, cwd: work, env: process.env }), 'Step 4');
        assert.equal(r.exitCode, 0, r.stderr);
        return r.stdout.includes('does not evaluate its annotated hooks and gates again');
      };
      assert.equal(say('resume fix-login', ['260101-abc-TASK.json']), true, 'resumed, with the task file');
      assert.equal(say('resume fix-login', []), false, 'resumed, with no task file');
      assert.equal(say('resume fix-login', ['260101-abd-TASK.json']), false, 'resumed, with another task\'s file');
      assert.equal(say('fix login', ['260101-abc-TASK.json']), false, 'a fresh run');
    });
  }

  // An agent substitutes `${DESCRIPTION}` into the shell text it runs. The plan file is artifact
  // text: a title read from it must never become that value (quick.md security_notes).
  test('a hostile plan title never reaches a shell line: on resume $DESCRIPTION is the slug', () => {
    const hostile = 'Fix "login" $(touch pwned-sub) `touch pwned-bt` x"; touch pwned-dq; echo "\ntouch pwned-nl';
    const r = run(step2(), {
      env: { GSD_ARGS: 'resume fix-login', STUB_INIT: facts({ has_plan: true, has_summary: true, state_row: false }), HOSTILE: hostile },
      preamble: ['DESCRIPTION="$HOSTILE"'],
      probe: 'printf %s "$DESCRIPTION" > desc.out',
    });
    assert.equal(r.status, 0, r.stderr);
    // The value the run carries on into Steps 7c and 8, substituted as the agent would.
    const description = fs.readFileSync(path.join(work, 'desc.out'), 'utf8');
    const rendered = [...step7c(), ...step8()].map((line) => line.split('${DESCRIPTION}').join(description));
    const after = run(rendered, { preamble: ['quick_id=260101-abc slug=fix-login file_list=(x)'] });
    assert.deepEqual(fs.readdirSync(work).filter((f) => f.startsWith('pwned')), [], 'no part of the title may run');
    assert.equal(description, 'fix-login');
    const append = after.calls.find((argv) => argv[0] === 'quick-tasks-append');
    assert.equal(append[append.indexOf('--task') + 1], 'fix-login');
    assert.equal(after.calls.find((argv) => argv[1] === 'commit')[2], 'docs(quick-260101-abc): fix-login');
  });
});

// `quick-tasks-append --quick-id` never writes a second row for a quick id that already has one,
// so a resumed task keeps one row however the workflow's shell state was carried (#6530).
describe('#6530 quick-tasks-append writes no second row for an existing quick id', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.realpathSync(createTempProject('gsd-quick-resume-append-'));
  });
  afterEach(() => {
    cleanup(tmpDir);
  });

  const statePath = () => path.join(tmpDir, '.planning', 'STATE.md');
  const writeState = (rows) => fs.writeFileSync(statePath(), `# STATE\n\n${quickTasksTable(rows, { heading: '### Quick Tasks Completed' })}`);
  const append = (...args) => runGsdTools(['quick-tasks-append', '--task', 'Again', ...args], tmpDir);

  test('an existing quick id: STATE.md is unchanged and the result says the row exists', () => {
    writeState([['260101-abc', '[260101-abc-fix-login](./quick/260101-abc-fix-login/)']]);
    const before = fs.readFileSync(statePath(), 'utf8');
    const out = okJson(append('--quick-id', '260101-abc', '--slug', 'fix-login'));
    assert.equal(out.skipped, true);
    assert.equal(fs.readFileSync(statePath(), 'utf8'), before);
  });

  test('a legacy date shared by two same-day tasks: only the task whose row names its directory is skipped', () => {
    writeState([['20250101', '[20250101-fix-login](./quick/20250101-fix-login/)']]);
    const before = fs.readFileSync(statePath(), 'utf8');
    assert.equal(okJson(append('--quick-id', '20250101', '--slug', 'fix-login')).skipped, true);
    assert.equal(fs.readFileSync(statePath(), 'utf8'), before);
    const other = okJson(append('--quick-id', '20250101', '--slug', 'other-task'));
    assert.notEqual(other.skipped, true);
    assert.notEqual(fs.readFileSync(statePath(), 'utf8'), before);
  });

  // Quick ids are two-second clock blocks: two tasks started in the same block share one. The row
  // check matches the task (its directory), never the id alone, so neither task loses its row.
  test('two tasks that share a quick id: each keeps its own row, and resume tells them apart', () => {
    writeState([]);
    const alpha = okJson(initQuick(tmpDir, ['alpha'], clockEnv(PINNED_MS)));
    const beta = okJson(initQuick(tmpDir, ['beta'], clockEnv(PINNED_MS)));
    assert.equal(alpha.quick_id, beta.quick_id, 'the fixture needs a shared id');
    const id = alpha.quick_id;
    fs.mkdirSync(alpha.task_dir, { recursive: true });
    fs.mkdirSync(beta.task_dir, { recursive: true });
    assert.notEqual(okJson(append('--quick-id', id, '--slug', 'alpha')).skipped, true);
    const resumeAlpha = okJson(initQuick(tmpDir, ['--resume', 'alpha']));
    const resumeBeta = okJson(initQuick(tmpDir, ['--resume', 'beta']));
    assert.equal(resumeAlpha.task_dir, alpha.task_dir);
    assert.equal(resumeBeta.task_dir, beta.task_dir);
    assert.equal(resumeAlpha.resume.state_row, true);
    assert.equal(resumeBeta.resume.state_row, false, "alpha's row is not beta's");
    const afterAlpha = fs.readFileSync(statePath(), 'utf8');
    const second = okJson(append('--quick-id', id, '--slug', 'beta'));
    assert.notEqual(second.skipped, true, "beta's completion row must be written");
    assert.notEqual(fs.readFileSync(statePath(), 'utf8'), afterAlpha);
    assert.equal(okJson(initQuick(tmpDir, ['--resume', 'beta'])).resume.state_row, true);
    // The same task again is still skipped.
    const before = fs.readFileSync(statePath(), 'utf8');
    assert.equal(okJson(append('--quick-id', id, '--slug', 'alpha')).skipped, true);
    assert.equal(fs.readFileSync(statePath(), 'utf8'), before);
  });

  // #7006: the check reads every row the append writes below, so a retry sees the row even when a blank line splits the table.
  test('a table split by a blank line: a second append of the same task is skipped, and resume sees its row', () => {
    makeTask(tmpDir, '260103-ghi-new-task');
    makeTask(tmpDir, '260102-def-below-the-gap');
    const old = (id, dir) => `| ${id} | Old | 2026-01-01 | abc1234 | ${dir} |\n`;
    writeState([]);
    fs.appendFileSync(statePath(), `${old('260101-abc', '—')}\n${old('260102-def', directoryCell('link', '260102-def-below-the-gap'))}`);
    const untouched = fs.readFileSync(statePath(), 'utf8');
    assert.equal(okJson(append('--quick-id', '260102-def', '--slug', 'below-the-gap')).skipped, true, 'a row below the gap is a row');
    assert.equal(fs.readFileSync(statePath(), 'utf8'), untouched);
    assert.equal(okJson(initQuick(tmpDir, ['--resume', 'below-the-gap'])).resume.state_row, true);
    assert.notEqual(okJson(append('--quick-id', '260103-ghi', '--slug', 'new-task')).skipped, true);
    const afterFirst = fs.readFileSync(statePath(), 'utf8');
    assert.equal(okJson(append('--quick-id', '260103-ghi', '--slug', 'new-task')).skipped, true);
    assert.equal(fs.readFileSync(statePath(), 'utf8'), afterFirst);
    assert.equal(okJson(initQuick(tmpDir, ['--resume', 'new-task'])).resume.state_row, true);
  });

  // #6389: `state prune --keep-recent-quick` moves rows to STATE-ARCHIVE.md. A resumed task is still recorded there.
  describe('a row moved to STATE-ARCHIVE.md by the quick prune', () => {
    const link = (name) => `[${name}](./quick/${name}/)`;
    const prune = () => {
      const result = runGsdTools(['state', 'prune', '--keep-recent-quick', '1'], tmpDir);
      assert.ok(result.success, result.error);
      assert.equal(JSON.parse(result.output).total_archived, 1);
    };
    beforeEach(() => {
      for (const name of ['260101-abc-fix-login', '260101-abc-other']) {
        makeTask(tmpDir, name, { '260101-abc-PLAN.md': '# plan\n', '260101-abc-SUMMARY.md': '---\nstatus: complete\n---\n' });
      }
      writeState([['260101-abc', link('260101-abc-fix-login')], ['260102-def', link('260102-def-newer')]]);
    });

    test('init.quick --resume still reports the task as recorded, and only that task', () => {
      prune();
      assert.equal(okJson(initQuick(tmpDir, ['--resume', 'fix-login'])).resume.state_row, true);
      assert.equal(okJson(initQuick(tmpDir, ['--resume', 'other'])).resume.state_row, false, 'the shared id alone is not a row');
    });

    test('a workstream reads its own archive, never the root one', () => {
      prune();
      makeTask(tmpDir, '260101-abc-fix-login', {}, quickRoot(tmpDir, 'alpha'));
      assert.equal(okJson(initQuick(tmpDir, ['--resume', 'fix-login'], { GSD_WORKSTREAM: 'alpha' })).resume.state_row, false);
      // The same task pruned inside the workstream is found in the workstream's archive.
      const alphaDir = path.join(tmpDir, '.planning', 'workstreams', 'alpha');
      writeState([['260101-abc', link('260101-abc-fix-login')], ['260102-def', link('260102-def-newer')]]);
      fs.renameSync(statePath(), path.join(alphaDir, 'STATE.md'));
      fs.unlinkSync(path.join(tmpDir, '.planning', 'STATE-ARCHIVE.md'));
      const pruned = runGsdTools(['state', 'prune', '--keep-recent-quick', '1'], tmpDir, { GSD_WORKSTREAM: 'alpha' });
      assert.ok(pruned.success, pruned.error);
      assert.equal(JSON.parse(pruned.output).total_archived, 1);
      assert.ok(fs.existsSync(path.join(alphaDir, 'STATE-ARCHIVE.md')));
      assert.equal(okJson(initQuick(tmpDir, ['--resume', 'fix-login'], { GSD_WORKSTREAM: 'alpha' })).resume.state_row, true);
    });

    // Only a missing file means "no row". A finished task whose row cannot be looked up must not come back as
    // unrecorded: the workflow would then record it a second time.
    describe('a STATE.md or STATE-ARCHIVE.md that cannot be read', () => {
      const planningFile = (name) => path.join(tmpDir, '.planning', name);
      const posixOnly = process.platform === 'win32' ? 'POSIX only' : false;
      const asDirectory = (p) => { fs.unlinkSync(p); fs.mkdirSync(p); };
      for (const name of ['STATE.md', 'STATE-ARCHIVE.md']) {
        for (const [label, skip, spoil, code] of [
          ['no read permission', posixOnly || (process.getuid() === 0 ? 'root reads any mode' : false), (p) => fs.chmodSync(p, 0o000), 'EACCES'],
          ['a directory in its place', false, asDirectory, 'EISDIR'],
          ['a symlink to nothing in its place', posixOnly, (p) => { fs.unlinkSync(p); fs.symlinkSync(path.join(tmpDir, 'gone.md'), p); }, 'ENOENT'],
          // Sparse, so no disk space is used; past the size Node reads into one buffer.
          ['a file too large to read', posixOnly, (p) => fs.truncateSync(p, 3 * 2 ** 30), 'ERR_FS_FILE_TOO_LARGE'],
        ]) {
          test(`${name}: ${label} is reported, never "no row"`, { skip }, () => {
            prune();
            spoil(planningFile(name));
            const err = failure(tmpDir, ['--resume', 'fix-login']);
            assert.equal(err.reason, 'unknown');
            assert.equal(err.code, code);
            assert.equal(err.file, name);
          });
        }

        test(`(control) a missing ${name} is no row`, () => {
          prune();
          fs.unlinkSync(planningFile(name));
          assert.equal(okJson(initQuick(tmpDir, ['--resume', 'fix-login'])).resume.state_row, name === 'STATE.md');
        });
      }

      test('an unreadable archive does not matter when STATE.md itself holds the row', () => {
        prune();
        makeTask(tmpDir, '260102-def-newer');
        asDirectory(planningFile('STATE-ARCHIVE.md'));
        assert.equal(okJson(initQuick(tmpDir, ['--resume', 'newer'])).resume.state_row, true);
      });
    });

    // Documented limit: the append checks STATE.md only.
    test('quick-tasks-append called by hand for the pruned task appends a row again', () => {
      prune();
      assert.notEqual(okJson(append('--quick-id', '260101-abc', '--slug', 'fix-login')).skipped, true);
    });
  });

  test('(control) a new quick id, or no quick id, appends a row', () => {
    writeState([['260101-abc', '[260101-abc-fix-login](./quick/260101-abc-fix-login/)']]);
    const before = fs.readFileSync(statePath(), 'utf8');
    const fresh = okJson(append('--quick-id', '260101-abd', '--slug', 'next-task'));
    assert.notEqual(fresh.skipped, true);
    const afterFresh = fs.readFileSync(statePath(), 'utf8');
    assert.notEqual(afterFresh, before);
    okJson(append());
    assert.notEqual(fs.readFileSync(statePath(), 'utf8'), afterFresh);
  });
});

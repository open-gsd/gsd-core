'use strict';

/**
 * Private temporary folders (#7975).
 *
 * src/private-temp.cts and its hook copy hooks/lib/private-temp.js give every
 * GSD folder below the temporary directory of the system: the large-output
 * files, the session pointers of a workstream and the context files of the
 * statusline. A folder is used when it is a real folder of the current user
 * that not all users can write; its mode is then 0700.
 *
 * Every case runs in a throwaway temporary directory. The cases that depend on
 * owner, mode or a link are POSIX cases.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const fc = require('fast-check');

const { cleanup, createTempDir, createTempProject, runGsdToolsProcess } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');

const ROOT = path.join(__dirname, '..');
const STATUSLINE = path.join(ROOT, 'hooks', 'gsd-statusline.js');
const MONITOR = path.join(ROOT, 'hooks', 'gsd-context-monitor.js');
const PAUSE_HOOK = path.join(ROOT, 'hooks', 'gsd-pause-hook.js');
const EXECUTE_PHASE = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase.md');

const POSIX_ONLY = process.platform === 'win32' ? 'owner, mode and links are POSIX rules' : false;
const UID = typeof process.getuid === 'function' ? process.getuid() : 0;
const TMP_KEYS = ['TMPDIR', 'TEMP', 'TMP'];

const IMPLEMENTATIONS = [
  ['library', () => require('../gsd-core/bin/lib/private-temp.cjs')],
  ['hook copy', () => require('../hooks/lib/private-temp.js')],
];

const tmpEnv = (dir) => ({ TMPDIR: dir, TEMP: dir, TMP: dir });

/** A throwaway temporary directory, removed after the test. `mode` sets its mode. */
function scratch(t, mode) {
  const dir = fs.realpathSync.native(createTempDir('gsd-7975-'));
  t.after(() => {
    fs.chmodSync(dir, 0o700);
    cleanup(dir);
  });
  if (mode !== undefined) fs.chmodSync(dir, mode);
  return dir;
}

/** A temporary directory that all users can write, as /tmp is. */
const sharedTmp = (t) => scratch(t, 0o1777);

/** Point os.tmpdir() of this process at `dir` until the test ends. */
function useTmp(t, dir) {
  const saved = TMP_KEYS.map((key) => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of TMP_KEYS) process.env[key] = dir;
}

function mkdirMode(dir, mode) {
  fs.mkdirSync(dir);
  fs.chmodSync(dir, mode);
  return dir;
}

const modeBits = (p) => fs.lstatSync(p).mode & 0o777;

/** fs.lstatSync reports another owner for `paths` while `fn` runs. */
function withOtherOwner(paths, fn) {
  const real = fs.lstatSync;
  const others = new Set(paths);
  fs.lstatSync = (p, ...rest) => {
    const st = real.call(fs, p, ...rest);
    if (st && others.has(String(p))) st.uid = UID + 1;
    return st;
  };
  try {
    return fn();
  } finally {
    fs.lstatSync = real;
  }
}

// ─── The rule, over one table for both copies ────────────────────────────────

const names = (tmp) => ({ plain: path.join(tmp, 'gsd'), own: path.join(tmp, `gsd-${UID}`) });

function linkToFolder(tmp, at) {
  const target = mkdirMode(path.join(tmp, `target-${path.basename(at)}`), 0o700);
  fs.symlinkSync(target, at);
  return target;
}

const TABLE = [
  { label: 'absent folder is made', setup: () => {}, expected: 'gsd' },
  { label: 'own folder 0700 is used', setup: (n) => mkdirMode(n.plain, 0o700), expected: 'gsd' },
  { label: 'own folder 0755 is used', setup: (n) => mkdirMode(n.plain, 0o755), expected: 'gsd' },
  { label: 'own folder 0775 is used', setup: (n) => mkdirMode(n.plain, 0o775), expected: 'gsd' },
  { label: 'own folder 0777 is not used', setup: (n) => mkdirMode(n.plain, 0o777), expected: 'gsd-uid' },
  { label: 'file is not used', setup: (n) => fs.writeFileSync(n.plain, ''), expected: 'gsd-uid' },
  { label: 'link to a folder is not used', setup: (n, tmp) => linkToFolder(tmp, n.plain), expected: 'gsd-uid' },
  { label: 'dangling link is not used', setup: (n, tmp) => fs.symlinkSync(path.join(tmp, 'none'), n.plain), expected: 'gsd-uid' },
  { label: 'folder of another owner is not used', setup: (n) => mkdirMode(n.plain, 0o755), otherOwner: ['plain'], expected: 'gsd-uid' },
  {
    label: 'both names not good',
    setup: (n) => { fs.writeFileSync(n.plain, ''); fs.writeFileSync(n.own, ''); },
    expected: 'error',
  },
  {
    label: 'second name good and first name good: the second name is used',
    setup: (n) => { mkdirMode(n.plain, 0o700); mkdirMode(n.own, 0o700); },
    expected: 'gsd-uid',
  },
];

function runCase(impl, tmp, entry, create) {
  const n = names(tmp);
  const others = (entry.otherOwner || []).map((key) => n[key]);
  return withOtherOwner(others, () => {
    try {
      const dir = impl.privateTempDir('gsd', { create });
      if (dir === null) return 'none';
      return path.basename(dir) === 'gsd' ? 'gsd' : path.basename(dir) === `gsd-${UID}` ? 'gsd-uid' : dir;
    } catch (err) {
      assert.ok(err.message.includes(n.plain) && err.message.includes(n.own), `the error names both paths: ${err.message}`);
      return 'error';
    }
  });
}

for (const [implName, load] of IMPLEMENTATIONS) {
  describe(`private temporary folder rule, ${implName}`, () => {
    for (const entry of TABLE) {
      test(entry.label, (t) => {
        if (POSIX_ONLY) return t.skip(POSIX_ONLY);
        const impl = load();
        const tmp = scratch(t);
        useTmp(t, tmp);
        entry.setup(names(tmp), tmp);
        const got = runCase(impl, tmp, entry, true);
        assert.equal(got, entry.expected);
        if (got !== 'error') {
          const dir = got === 'gsd' ? names(tmp).plain : names(tmp).own;
          assert.ok(fs.lstatSync(dir).isDirectory());
          assert.equal(modeBits(dir), 0o700);
          assert.equal(runCase(impl, tmp, entry, true), got, 'the answer is stable over calls');
        }
      });
    }

    test('a question without create makes nothing', (t) => {
      const impl = load();
      const tmp = scratch(t);
      useTmp(t, tmp);
      assert.equal(impl.privateTempDir('gsd', { create: false }), null);
      assert.deepEqual(fs.readdirSync(tmp), []);
    });

    test('an absent temporary directory is made', (t) => {
      const impl = load();
      const tmp = path.join(scratch(t), 'new', 'tmp');
      useTmp(t, tmp);
      assert.equal(impl.privateTempDir('gsd', { create: true }), path.join(tmp, 'gsd'));
    });

    test('context files stay in a private temporary directory', (t) => {
      const impl = load();
      const tmp = scratch(t, 0o700);
      useTmp(t, tmp);
      assert.equal(impl.contextTempDir({ create: true }), tmp);
    });

    test('context files move to the gsd folder in a shared temporary directory', (t) => {
      if (POSIX_ONLY) return t.skip(POSIX_ONLY);
      const impl = load();
      const tmp = sharedTmp(t);
      useTmp(t, tmp);
      assert.equal(impl.contextTempDir({ create: false }), null);
      assert.equal(impl.contextTempDir({ create: true }), path.join(tmp, 'gsd'));
    });

    test('Windows keeps the path and checks nothing', (t) => {
      const impl = load();
      const tmp = scratch(t);
      useTmp(t, tmp);
      fs.writeFileSync(path.join(tmp, 'other'), '');
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      const getuid = process.getuid;
      t.after(() => {
        Object.defineProperty(process, 'platform', platform);
        process.getuid = getuid;
      });
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      process.getuid = undefined;
      assert.equal(impl.privateTempDir('gsd', { create: false }), path.join(tmp, 'gsd'));
      assert.equal(impl.contextTempDir({ create: false }), tmp);
      assert.equal(impl.privateTempDir('gsd', { create: true }), path.join(tmp, 'gsd'));
      assert.ok(fs.existsSync(path.join(tmp, 'gsd')));
    });
  });
}

// ─── Property: any mix of type, owner and mode ───────────────────────────────

describe('private temporary folder property', () => {
  const state = fc.record({
    type: fc.constantFrom('absent', 'folder', 'file', 'link'),
    mode: fc.constantFrom(0o700, 0o750, 0o755, 0o770, 0o775, 0o757, 0o777),
    other: fc.boolean(),
  });

  test('the result is a real own folder of mode 0700, or an error', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const impls = IMPLEMENTATIONS.map(([, load]) => load());
    const root = scratch(t);
    useTmp(t, root);
    fc.assert(
      fc.property(state, state, fc.constantFrom(...impls), (plain, own, impl) => {
        const tmp = fs.mkdtempSync(path.join(root, 'p-'));
        for (const key of TMP_KEYS) process.env[key] = tmp;
        const n = names(tmp);
        const others = [];
        for (const [dir, s] of [[n.plain, plain], [n.own, own]]) {
          if (s.type === 'folder') mkdirMode(dir, s.mode);
          if (s.type === 'file') fs.writeFileSync(dir, '');
          if (s.type === 'link') linkToFolder(tmp, dir);
          if (s.other && s.type !== 'absent') others.push(dir);
        }
        const usable = (s) => s.type === 'absent' || (s.type === 'folder' && !s.other && (s.mode & 0o002) === 0);
        withOtherOwner(others, () => {
          if (!usable(plain) && !usable(own)) {
            assert.throws(() => impl.privateTempDir('gsd', { create: true }));
            return;
          }
          const dir = impl.privateTempDir('gsd', { create: true });
          const st = fs.lstatSync(dir);
          assert.ok(st.isDirectory());
          assert.equal(st.uid, UID);
          assert.equal(modeBits(dir), 0o700);
        });
      }),
      { numRuns: 60 },
    );
  });
});

// ─── Large output and cleanup ────────────────────────────────────────────────

const bigValue = 'a'.repeat(60000);

function frontmatterProject(t) {
  const project = createTempProject('gsd-7975-proj-');
  t.after(() => cleanup(project));
  fs.writeFileSync(path.join(project, 'big.md'), `---\nvalue: ${bigValue}\n---\n`);
  return project;
}

describe('large output', () => {
  test('a link at <tmp>/gsd is not used and its target stays empty', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const tmp = sharedTmp(t);
    const target = linkToFolder(tmp, path.join(tmp, 'gsd'));
    const result = runGsdToolsProcess(['frontmatter', 'get', 'big.md'], frontmatterProject(t), tmpEnv(tmp));
    assert.ok(result.success, result.error);
    // gsd-tools reads the @file: result back and prints the payload.
    assert.equal(JSON.parse(result.output).value, bigValue);
    assert.deepEqual(fs.readdirSync(target), []);
    const files = fs.readdirSync(path.join(tmp, `gsd-${UID}`));
    assert.equal(files.length, 1);
    assert.match(files[0], /^gsd-\d+\.json$/);
  });

  test('with no good folder the command ends with an error and no stack trace', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const tmp = sharedTmp(t);
    const n = names(tmp);
    fs.writeFileSync(n.plain, '');
    fs.writeFileSync(n.own, '');
    const result = runGsdToolsProcess(['frontmatter', 'get', 'big.md'], frontmatterProject(t), tmpEnv(tmp));
    assert.equal(result.success, false);
    assert.notEqual(result.exitCode, 0);
    assert.ok(result.error.startsWith('Error: '), result.error);
    assert.ok(result.error.includes(n.plain) && result.error.includes(n.own), result.error);
    assert.doesNotMatch(result.error, /\n\s+at /);
  });
});

describe('cleanup of old temporary files', () => {
  const PREFIX = 'gsd-7975-';
  const MAX_AGE_MS = 5000;
  const NOW_MS = 1_700_000_000_000;
  const at = (ms) => new Date(ms);

  function setup(t) {
    const tmp = scratch(t);
    useTmp(t, tmp);
    const folder = mkdirMode(path.join(tmp, 'gsd'), 0o700);
    const outside = mkdirMode(path.join(tmp, 'outside'), 0o700);
    fs.writeFileSync(path.join(outside, 'kept'), 'x');
    const io = require('../gsd-core/bin/lib/io.cjs');
    t.mock.timers.enable(['Date']);
    t.mock.timers.setTime(NOW_MS);
    return { tmp, folder, outside, reap: () => io.reapStaleTempFiles(PREFIX, { maxAgeMs: MAX_AGE_MS }) };
  }

  test('a link is judged by its own age and its target stays', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { folder, outside, reap } = setup(t);
    const kept = path.join(outside, 'kept');
    const oldToFolder = path.join(folder, `${PREFIX}old-dir-link`);
    const oldToFile = path.join(folder, `${PREFIX}old-file-link`);
    const fresh = path.join(folder, `${PREFIX}fresh-link`);
    fs.symlinkSync(outside, oldToFolder);
    fs.symlinkSync(kept, oldToFile);
    fs.symlinkSync(kept, fresh);
    fs.lutimesSync(oldToFolder, at(NOW_MS - 60000), at(NOW_MS - 60000));
    fs.lutimesSync(oldToFile, at(NOW_MS - 60000), at(NOW_MS - 60000));
    fs.lutimesSync(fresh, at(NOW_MS), at(NOW_MS));
    fs.utimesSync(kept, at(NOW_MS - 60000), at(NOW_MS - 60000));
    reap();
    assert.deepEqual(fs.readdirSync(folder), [`${PREFIX}fresh-link`]);
    assert.equal(fs.readFileSync(kept, 'utf8'), 'x');
  });

  test('only a name with the prefix that is older than the limit is removed', (t) => {
    const { folder, reap } = setup(t);
    const plant = (name, age) => {
      const file = path.join(folder, name);
      fs.writeFileSync(file, '');
      fs.utimesSync(file, at(NOW_MS - age), at(NOW_MS - age));
    };
    plant(`${PREFIX}under`, MAX_AGE_MS - 1000);
    plant(`${PREFIX}limit`, MAX_AGE_MS);
    plant(`${PREFIX}over`, MAX_AGE_MS + 1000);
    plant('other-over', MAX_AGE_MS + 1000);
    reap();
    assert.deepEqual(fs.readdirSync(folder).sort(), [`${PREFIX}limit`, `${PREFIX}under`, 'other-over'].sort());
  });

  test('cleanup makes no folder', (t) => {
    const tmp = scratch(t);
    useTmp(t, tmp);
    require('../gsd-core/bin/lib/io.cjs').reapStaleTempFiles(PREFIX, { maxAgeMs: 0 });
    assert.deepEqual(fs.readdirSync(tmp), []);
  });
});

// ─── Session pointers ────────────────────────────────────────────────────────

const SESSION = 's1';
const SESSION_FILE = `gsd-session-key-${SESSION}`;

function workstreamProject(t) {
  const project = fs.realpathSync.native(createTempProject('gsd-7975-ws-'));
  t.after(() => cleanup(project));
  fs.mkdirSync(path.join(project, '.planning', 'workstreams', 'alpha'), { recursive: true });
  const id = crypto.createHash('sha1').update(path.join(project, '.planning')).digest('hex').slice(0, 16);
  return { project, id };
}

const workstream = (args, project, tmp) =>
  runGsdToolsProcess(['workstream', ...args, '--raw'], project, { ...tmpEnv(tmp), GSD_SESSION_KEY: SESSION });

describe('session pointers', () => {
  test('a link at <tmp>/gsd-workstream-sessions is not used', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const tmp = sharedTmp(t);
    const target = linkToFolder(tmp, path.join(tmp, 'gsd-workstream-sessions'));
    const { project } = workstreamProject(t);
    const set = workstream(['set', 'alpha'], project, tmp);
    assert.ok(set.success, set.error);
    assert.equal(workstream(['get'], project, tmp).output, 'alpha');
    assert.deepEqual(fs.readdirSync(target), []);
  });

  test('a read with no folder gives no pointer and makes nothing', (t) => {
    const tmp = scratch(t);
    const { project } = workstreamProject(t);
    const get = workstream(['get'], project, tmp);
    assert.ok(get.success, get.error);
    assert.equal(get.output, 'none');
    assert.ok(!fs.existsSync(path.join(tmp, 'gsd-workstream-sessions')));
  });

  test('a pointer in an own 0755 folder of an earlier version is read', (t) => {
    const tmp = sharedTmp(t);
    const { project, id } = workstreamProject(t);
    const folder = path.join(tmp, 'gsd-workstream-sessions', id);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, SESSION_FILE), 'alpha\n');
    assert.equal(workstream(['get'], project, tmp).output, 'alpha');
  });

  test('a pointer file that is a link is not read and not written', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const tmp = sharedTmp(t);
    const { project, id } = workstreamProject(t);
    const folder = path.join(tmp, 'gsd-workstream-sessions', id);
    fs.mkdirSync(folder, { recursive: true });
    const behind = path.join(tmp, 'behind');
    fs.writeFileSync(behind, 'alpha\n');
    fs.symlinkSync(behind, path.join(folder, SESSION_FILE));
    assert.equal(workstream(['get'], project, tmp).output, 'none');
    assert.equal(workstream(['set', 'alpha'], project, tmp).success, false);
    assert.equal(fs.readFileSync(behind, 'utf8'), 'alpha\n');
  });

  test('a project folder that is a link is not used', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const tmp = sharedTmp(t);
    const { project, id } = workstreamProject(t);
    const base = mkdirMode(path.join(tmp, 'gsd-workstream-sessions'), 0o700);
    const target = linkToFolder(tmp, path.join(base, id));
    const set = workstream(['set', 'alpha'], project, tmp);
    assert.equal(set.success, false);
    assert.ok(set.error.startsWith('Error: '), set.error);
    assert.deepEqual(fs.readdirSync(target), []);
  });
});

// ─── Context files ───────────────────────────────────────────────────────────

function render(tmp, sessionId, project) {
  const result = runHook(STATUSLINE, [], {
    input: JSON.stringify({
      model: { display_name: 'Claude' },
      workspace: { current_dir: project, project_dir: project },
      session_id: sessionId,
      context_window: { remaining_percentage: 20, context_window_size: 200000 },
    }),
    cwd: project,
    env: { ...process.env, ...tmpEnv(tmp), CLAUDE_CONFIG_DIR: path.join(project, 'cfg') },
  });
  assert.equal(result.exitCode, 0, result.stderr);
  return result;
}

function monitor(tmp, sessionId, project, event = 'PostToolUse') {
  const result = runHook(MONITOR, [], {
    input: JSON.stringify({ session_id: sessionId, cwd: project, hook_event_name: event }),
    cwd: project,
    env: { ...process.env, ...tmpEnv(tmp) },
  });
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout === '' ? null : JSON.parse(result.stdout).hookSpecificOutput;
}

function contextSetup(t, mode) {
  const tmp = mode === undefined ? sharedTmp(t) : scratch(t, mode);
  const project = scratch(t);
  return { tmp, project, session: 'ctx-7975' };
}

const reading = () => JSON.stringify({ remaining_percentage: 20, used_pct: 80, timestamp: Math.floor(Date.now() / 1000) });

describe('context files', () => {
  test('a link at the old place keeps its target, and the monitor warns from the new place', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, project, session } = contextSetup(t);
    const behind = path.join(project, 'behind');
    fs.writeFileSync(behind, 'untouched');
    fs.symlinkSync(behind, path.join(tmp, `claude-ctx-${session}.json`));
    render(tmp, session, project);
    assert.equal(fs.readFileSync(behind, 'utf8'), 'untouched');
    const file = path.join(tmp, 'gsd', `claude-ctx-${session}.json`);
    assert.equal(modeBits(file), 0o600);
    assert.equal(monitor(tmp, session, project).severity, 'critical');
    assert.ok(fs.existsSync(path.join(tmp, 'gsd', `claude-ctx-${session}-warned.json`)));
  });

  test('a link at the new place is replaced, not followed', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, project, session } = contextSetup(t, 0o700);
    const behind = path.join(project, 'behind');
    fs.writeFileSync(behind, 'untouched');
    const file = path.join(tmp, `claude-ctx-${session}.json`);
    fs.symlinkSync(behind, file);
    render(tmp, session, project);
    assert.equal(fs.readFileSync(behind, 'utf8'), 'untouched');
    assert.ok(fs.lstatSync(file).isFile());
  });

  test('the statusline renders when no folder is good', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, project, session } = contextSetup(t);
    const n = names(tmp);
    fs.writeFileSync(n.plain, '');
    fs.writeFileSync(n.own, '');
    const result = render(tmp, session, project);
    assert.notEqual(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.equal(monitor(tmp, session, project), null);
  });

  test('the monitor with no context file makes nothing', (t) => {
    const { tmp, project, session } = contextSetup(t);
    assert.equal(monitor(tmp, session, project), null);
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  test('a private temporary directory keeps the context files at the documented path', (t) => {
    const { tmp, project, session } = contextSetup(t, 0o700);
    render(tmp, session, project);
    assert.ok(fs.existsSync(path.join(tmp, `claude-ctx-${session}.json`)));
    monitor(tmp, session, project);
    assert.ok(fs.existsSync(path.join(tmp, `claude-ctx-${session}-warned.json`)));
    monitor(tmp, session, project, 'PreCompact');
    assert.ok(fs.existsSync(path.join(tmp, `claude-ctx-${session}-compacted.json`)));
    assert.ok(!fs.existsSync(path.join(tmp, `claude-ctx-${session}.json`)));
  });

  test('a file of an older statusline is read, and PreCompact removes it at both places', (t) => {
    const { tmp, project, session } = contextSetup(t);
    const old = path.join(tmp, `claude-ctx-${session}.json`);
    fs.writeFileSync(old, reading());
    assert.equal(monitor(tmp, session, project).severity, 'critical');

    const pause = require(PAUSE_HOOK);
    fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true } }));
    const home = scratch(t);
    const decision = pause.decide(
      { session_id: session, cwd: project, hook_event_name: 'Stop', stop_hook_active: false },
      { env: {}, home, tmpdir: tmp, now: () => Date.now(), host: null, settle: () => {}, spawnDetached: () => {}, runGuard: () => 0 },
    );
    assert.equal(decision.output.decision, 'block');

    render(tmp, session, project);
    fs.writeFileSync(old, reading());
    monitor(tmp, session, project, 'PreCompact');
    assert.ok(!fs.existsSync(old));
    if (!POSIX_ONLY) assert.ok(!fs.existsSync(path.join(tmp, 'gsd', `claude-ctx-${session}.json`)));
  });
});

// ─── Shipped shell text ──────────────────────────────────────────────────────

describe('execute-phase handoff without a git repository', () => {
  test('the folder is below the project, not below the temporary directory', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    // allow-test-rule: runtime-contract-is-the-product see #7975
    const line = fs.readFileSync(EXECUTE_PHASE, 'utf8').split(/\r?\n/).find((l) => l.startsWith('_GSD_HANDOFF='));
    const project = scratch(t);
    const tmp = sharedTmp(t);
    const result = runHook('-c', [`${line}; printf '%s' "$_GSD_HANDOFF"`], {
      interpreter: 'bash',
      cwd: project,
      env: { ...process.env, ...tmpEnv(tmp), GIT_CEILING_DIRECTORIES: path.dirname(project) },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, path.join(project, '.planning', 'tmp', 'gsd-handoff'));
    assert.ok(fs.existsSync(result.stdout));
    assert.deepEqual(fs.readdirSync(tmp), []);
  });
});

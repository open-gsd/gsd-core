'use strict';

/**
 * Private temporary folders (#7975).
 *
 * src/private-temp.cts and its hook copy hooks/lib/private-temp.js give every
 * GSD folder below the temporary directory of the system. A folder is used when
 * it is a real folder of the current user that not all users can write. A
 * temporary directory that others can write to, with no sticky bit, is not used.
 * Both copies have privateTempDir, usePrivateDir, ownFileState and
 * unusableFolderMessage; contextTempDir and the context file functions are in
 * the hook copy only. The cases on owner, mode or a link are POSIX cases.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const fc = require('fast-check');

const { cleanup, createTempDir, createTempProject, runGsdToolsProcess } = require('./helpers.cjs');
const { runHook, runNode } = require('./helpers/process-seam.cjs');
const { PRELOAD: SPAWN_RECORDER, readSpawns } = require('./helpers/context-monitor-spawn-record-preload.cjs');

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

const UNDO = new WeakMap();

/**
 * Run `step` after the test. The steps of one test run in reverse order, so the
 * environment is restored before a folder is removed. A step that throws does
 * not stop the others; the first error is reported.
 */
function undo(t, step) {
  let steps = UNDO.get(t);
  if (!steps) {
    steps = [];
    UNDO.set(t, steps);
    t.after(() => {
      const errors = [];
      while (steps.length > 0) {
        try {
          steps.pop()();
        } catch (err) {
          errors.push(err);
        }
      }
      if (errors.length > 0) throw errors[0];
    });
  }
  steps.push(step);
}

/** A throwaway temporary directory, removed after the test. `mode` sets its mode. */
function scratch(t, mode) {
  const dir = fs.realpathSync.native(createTempDir('gsd-7975-'));
  undo(t, () => {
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
  undo(t, () => {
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

const USE_TABLE = [
  { label: 'an absent folder is made', setup: () => {}, create: true, expected: true },
  { label: 'an absent folder is not made without create', setup: () => {}, create: false, expected: false },
  { label: 'own folder 0755 is used', setup: (dir) => mkdirMode(dir, 0o755), create: true, expected: true },
  { label: 'own folder 0777 is not used', setup: (dir) => mkdirMode(dir, 0o777), create: true, expected: false },
  { label: 'a file is not used', setup: (dir) => fs.writeFileSync(dir, ''), create: true, expected: false },
  { label: 'a link to a folder is not used', setup: (dir, tmp) => linkToFolder(tmp, dir), create: true, expected: false },
  { label: 'a folder of another owner is not used', setup: (dir) => mkdirMode(dir, 0o700), otherOwner: true, create: true, expected: false },
];

const STATE_TABLE = [
  { label: 'nothing is there', setup: () => {}, expected: 'absent' },
  { label: 'own regular file', setup: (file) => fs.writeFileSync(file, ''), expected: 'own' },
  { label: 'a folder', setup: (file) => fs.mkdirSync(file), expected: 'other' },
  { label: 'a link to a file', setup: (file, tmp) => { fs.writeFileSync(path.join(tmp, 'behind'), ''); fs.symlinkSync(path.join(tmp, 'behind'), file); }, expected: 'other' },
  { label: 'a file of another owner', setup: (file) => fs.writeFileSync(file, ''), otherOwner: true, expected: 'other' },
];

/** The temporary directory itself: `refused` when all users can write to it and it has no sticky bit. */
const PARENT_TABLE = [
  { mode: 0o700, refused: false },
  { mode: 0o755, refused: false },
  { mode: 0o775, refused: false },
  { mode: 0o1777, refused: false },
  { mode: 0o777, refused: true },
];

for (const [implName, load] of IMPLEMENTATIONS) {
  const hasContextFolder = implName === 'hook copy';

  describe(`private temporary folder rule, ${implName}`, () => {
    for (const entry of USE_TABLE) {
      test(`usePrivateDir: ${entry.label}`, (t) => {
        if (POSIX_ONLY) return t.skip(POSIX_ONLY);
        const impl = load();
        const tmp = scratch(t);
        const dir = path.join(tmp, 'folder');
        entry.setup(dir, tmp);
        const got = withOtherOwner(entry.otherOwner ? [dir] : [], () => impl.usePrivateDir(dir, { create: entry.create }));
        assert.equal(got, entry.expected);
        if (got) assert.equal(modeBits(dir), 0o700);
      });
    }

    for (const entry of STATE_TABLE) {
      test(`ownFileState: ${entry.label}`, (t) => {
        if (POSIX_ONLY) return t.skip(POSIX_ONLY);
        const impl = load();
        const tmp = scratch(t);
        const file = path.join(tmp, 'file');
        entry.setup(file, tmp);
        assert.equal(withOtherOwner(entry.otherOwner ? [file] : [], () => impl.ownFileState(file)), entry.expected);
      });
    }

    for (const { mode, refused } of PARENT_TABLE) {
      for (const linked of [false, true]) {
        const label = `a temporary directory of mode 0${mode.toString(8)}${linked ? ' behind a link' : ''} is ${refused ? 'not used' : 'used'}`;
        test(label, (t) => {
          if (POSIX_ONLY) return t.skip(POSIX_ONLY);
          const impl = load();
          const root = scratch(t);
          const target = mkdirMode(path.join(root, 'target'), 0o700);
          mkdirMode(path.join(target, 'gsd'), 0o700);
          fs.chmodSync(target, mode);
          undo(t, () => fs.chmodSync(target, 0o700));
          let tmp = target;
          if (linked) {
            tmp = path.join(root, 'link');
            fs.symlinkSync(target, tmp);
          }
          useTmp(t, tmp);
          const folder = path.join(tmp, 'gsd');
          if (refused) {
            assert.equal(impl.privateTempDir('gsd', { create: false }), null);
            assert.throws(() => impl.privateTempDir('gsd', { create: true }), (err) => err.message.includes(tmp));
            if (hasContextFolder) {
              assert.equal(impl.contextTempDir({ create: false }), null);
              assert.throws(() => impl.contextTempDir({ create: true }));
            }
            return;
          }
          assert.equal(impl.privateTempDir('gsd', { create: false }), folder);
          assert.equal(impl.privateTempDir('gsd', { create: true }), folder);
          if (hasContextFolder) assert.equal(impl.contextTempDir({ create: true }), mode === 0o700 ? tmp : folder);
        });
      }
    }

    test('the error says that the file system must keep file modes', (t) => {
      if (POSIX_ONLY) return t.skip(POSIX_ONLY);
      const impl = load();
      const message = impl.unusableFolderMessage([path.join(scratch(t), 'gsd')]);
      assert.match(message, /file system that keeps file modes/);
    });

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
      // Windows gives the path without a check, so an absent folder has an answer there.
      const expected = process.platform === 'win32' ? path.join(tmp, 'gsd') : null;
      assert.equal(impl.privateTempDir('gsd', { create: false }), expected);
      assert.deepEqual(fs.readdirSync(tmp), []);
    });

    test('an absent temporary directory is made', (t) => {
      const impl = load();
      const tmp = path.join(scratch(t), 'new', 'tmp');
      useTmp(t, tmp);
      assert.equal(impl.privateTempDir('gsd', { create: true }), path.join(tmp, 'gsd'));
    });

    if (hasContextFolder) {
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
    }

    test('Windows keeps the path and checks nothing', (t) => {
      const impl = load();
      const tmp = scratch(t);
      useTmp(t, tmp);
      fs.writeFileSync(path.join(tmp, 'other'), '');
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      const getuid = process.getuid;
      undo(t, () => {
        Object.defineProperty(process, 'platform', platform);
        process.getuid = getuid;
      });
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      process.getuid = undefined;
      assert.equal(impl.privateTempDir('gsd', { create: false }), path.join(tmp, 'gsd'));
      if (hasContextFolder) assert.equal(impl.contextTempDir({ create: false }), tmp);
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
      fc.property(state, state, fc.constantFrom(...impls), fc.constantFrom(0o700, 0o755, 0o777, 0o1777), (plain, own, impl, tmpMode) => {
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
        fs.chmodSync(tmp, tmpMode);
        const parentUsable = (tmpMode & 0o002) === 0 || (tmpMode & 0o1000) !== 0;
        const usable = (s) => s.type === 'absent' || (s.type === 'folder' && !s.other && (s.mode & 0o002) === 0);
        withOtherOwner(others, () => {
          if (!parentUsable || (!usable(plain) && !usable(own))) {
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
  undo(t, () => cleanup(project));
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
  undo(t, () => cleanup(project));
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
    const get = workstream(['get'], project, tmp);
    assert.equal(get.success, false);
    assert.ok(get.error.startsWith(`Error: GSD cannot use ${path.join(folder, SESSION_FILE)}:`), get.error);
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

// ─── A pointer that cannot be written ────────────────────────────────────────

/** A temporary directory in which neither name of the pointer folder can be used. */
function noPointerFolder(t) {
  const tmp = sharedTmp(t);
  const plain = path.join(tmp, 'gsd-workstream-sessions');
  fs.writeFileSync(plain, '');
  fs.writeFileSync(`${plain}-${UID}`, '');
  return { tmp, plain };
}

describe('workstream commands when the session pointer cannot be written', () => {
  test('create changes nothing before the migration of a flat project', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, plain } = noPointerFolder(t);
    const { project } = workstreamProject(t);
    const planning = path.join(project, '.planning');
    fs.rmdirSync(path.join(planning, 'workstreams', 'alpha'));
    fs.rmdirSync(path.join(planning, 'workstreams'));
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n');
    fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n');
    const before = fs.readdirSync(planning).sort();
    const result = workstream(['create', 'beta'], project, tmp);
    assert.equal(result.success, false);
    assert.ok(result.error.includes(plain), result.error);
    assert.deepEqual(fs.readdirSync(planning).sort(), before);
  });

  test('create makes no workstream folder', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp } = noPointerFolder(t);
    const { project } = workstreamProject(t);
    const result = workstream(['create', 'beta'], project, tmp);
    assert.equal(result.success, false);
    assert.deepEqual(fs.readdirSync(path.join(project, '.planning', 'workstreams')), ['alpha']);
  });

  test('complete reports the failed archive and the pointer problem', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, plain } = noPointerFolder(t);
    const { project } = workstreamProject(t);
    const planning = path.join(project, '.planning');
    fs.writeFileSync(path.join(planning, 'active-workstream'), 'alpha\n');
    fs.writeFileSync(path.join(planning, 'workstreams', 'alpha', 'ROADMAP.md'), '# Roadmap\n');
    const preload = path.join(scratch(t), 'fail-rename.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      'const real = fs.renameSync;',
      'fs.renameSync = (from, to) => {',
      "  if (String(from).endsWith('ROADMAP.md')) throw Object.assign(new Error('forced'), { code: 'EXDEV' });",
      '  return real(from, to);',
      '};',
      '',
    ].join('\n'));
    const result = runGsdToolsProcess(['workstream', 'complete', 'alpha'], project, {
      ...tmpEnv(tmp),
      GSD_SESSION_KEY: SESSION,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require "${preload}"`.trim(),
    });
    assert.ok(result.success, result.error);
    const answer = JSON.parse(result.output);
    assert.equal(answer.completed, false);
    assert.equal(answer.error, 'archive_failed');
    assert.ok(answer.pointer_error.includes(plain), answer.pointer_error);
    assert.ok(fs.existsSync(path.join(planning, 'workstreams', 'alpha', 'ROADMAP.md')));
  });
});

// ─── A pointer that is refused ───────────────────────────────────────────────

/** The session names `alpha`, the shared marker names `beta`, and the pointer folder has `mode`. */
function twoPointers(t, mode) {
  const tmp = sharedTmp(t);
  const { project, id } = workstreamProject(t);
  const planning = path.join(project, '.planning');
  fs.mkdirSync(path.join(planning, 'workstreams', 'beta'));
  const set = workstream(['set', 'alpha'], project, tmp);
  assert.ok(set.success, set.error);
  const folder = path.join(tmp, 'gsd-workstream-sessions');
  fs.writeFileSync(path.join(planning, 'active-workstream'), 'beta\n');
  fs.chmodSync(folder, mode);
  return { tmp, project, planning, folder, pointer: path.join(folder, id, SESSION_FILE) };
}

describe('workstream commands when the session pointer is refused', () => {
  for (const args of [['get'], ['set', '--clear']]) {
    test(`workstream ${args.join(' ')} ends with one error and does not use the shared marker`, (t) => {
      if (POSIX_ONLY) return t.skip(POSIX_ONLY);
      const { tmp, project, planning, folder, pointer } = twoPointers(t, 0o777);
      const result = workstream(args, project, tmp);
      assert.equal(result.success, false);
      assert.ok(result.error.startsWith(`Error: GSD cannot use ${folder}:`), result.error);
      assert.equal(result.error.split('Error: ').length, 2, result.error);
      assert.equal(fs.readFileSync(pointer, 'utf8'), 'alpha\n');
      assert.equal(fs.readFileSync(path.join(planning, 'active-workstream'), 'utf8'), 'beta\n');
    });
  }

  test('with a 0755 folder the session pointer is read and cleared', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, project } = twoPointers(t, 0o755);
    assert.equal(workstream(['get'], project, tmp).output, 'alpha');
    const cleared = workstream(['set', '--clear'], project, tmp);
    assert.ok(cleared.success, cleared.error);
    assert.equal(JSON.parse(cleared.output).cleared, true);
    assert.equal(workstream(['get'], project, tmp).output, 'beta');
  });

  test('the statusline renders, warns on stderr and shows no workstream of the shared marker', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, project, folder } = twoPointers(t, 0o777);
    const result = runHook(STATUSLINE, [], {
      input: JSON.stringify({ model: { display_name: 'Claude' }, workspace: { current_dir: project } }),
      cwd: project,
      env: {
        ...process.env,
        ...tmpEnv(tmp),
        GSD_SESSION_KEY: SESSION,
        GSD_WORKSTREAM: '',
        CLAUDE_CONFIG_DIR: path.join(project, 'cfg'),
      },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(result.stdout.includes('no active workstream'), result.stdout);
    assert.ok(result.stderr.includes(`GSD cannot use ${folder}:`), result.stderr);
  });

  const cli = (args, project, tmp, env = {}) =>
    runGsdToolsProcess(args, project, { ...tmpEnv(tmp), GSD_SESSION_KEY: SESSION, GSD_WORKSTREAM: '', ...env });

  test('help and the runtime identity work, since they read no session pointer', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, project } = twoPointers(t, 0o777);
    for (const args of [['--help'], ['-h'], ['workstream', 'get', '--help'], ['runtime-identity', '--raw'], ['query', 'runtime-identity']]) {
      const result = cli(args, project, tmp);
      assert.ok(result.success, `${args.join(' ')}: ${result.error}`);
    }
  });

  test('a version flag and a call with no command get their usage error', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, project } = twoPointers(t, 0o777);
    for (const args of [['--version'], ['-v'], []]) {
      const result = cli(['--json-errors', ...args], project, tmp);
      assert.equal(result.success, false);
      assert.equal(JSON.parse(result.error).reason, args.length ? 'usage' : 'unknown', result.error);
    }
  });

  test('a help flag that is the value of --default does not skip the session pointer', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, project } = twoPointers(t, 0o777);
    assert.equal(cli(['config-get', 'mode', '--default', '-h'], project, tmp).success, false);
  });

  // A help token that a global flag takes as its value, or removes, is not a help call.
  const HELP_AS_VALUE = [['--pick', '-h'], ['--default', '--raw', '-h'], ['--default', '--pick', 'x', '-h']];
  /** `state update` with `flags`, in a project with a root STATE.md and one of the workstream `alpha`. */
  const stateUpdate = (t, mode, flags, env) => {
    const { tmp, project, planning } = twoPointers(t, mode);
    const states = [planning, path.join(planning, 'workstreams', 'alpha')].map((dir) => path.join(dir, 'STATE.md'));
    for (const file of states) fs.writeFileSync(file, '# State\n\n**Status:** Planning\n');
    const result = cli(['state', 'update', 'Status', 'Done', ...flags], project, tmp, env);
    const [root, alpha] = states.map((file) => fs.readFileSync(file, 'utf8').includes('Done'));
    return { result, root, alpha };
  };
  for (const [name, flags, env] of [['--ws', ['--ws', 'alpha'], {}], ['GSD_WORKSTREAM', [], { GSD_WORKSTREAM: 'alpha' }]]) {
    test(`state update with ${name} works with a refused pointer, since it reads no pointer`, (t) => {
      if (POSIX_ONLY) return t.skip(POSIX_ONLY);
      const { result, root, alpha } = stateUpdate(t, 0o777, flags, env);
      assert.ok(result.success, result.error);
      assert.deepEqual({ root, alpha }, { root: false, alpha: true });
    });
  }
  for (const flags of HELP_AS_VALUE) {
    test(`state update with ${flags.join(' ')} writes to the workstream of the session`, (t) => {
      if (POSIX_ONLY) return t.skip(POSIX_ONLY);
      const { root, alpha } = stateUpdate(t, 0o755, flags);
      assert.deepEqual({ root, alpha }, { root: false, alpha: true });
    });

    test(`state update with ${flags.join(' ')} and a refused pointer ends with the pointer error`, (t) => {
      if (POSIX_ONLY) return t.skip(POSIX_ONLY);
      const { result, root, alpha } = stateUpdate(t, 0o777, flags);
      assert.equal(result.success, false);
      assert.ok(result.error.startsWith('Error: GSD cannot use '), result.error);
      assert.deepEqual({ root, alpha }, { root: false, alpha: false });
    });
  }

  /** Run the context monitor at a critical reading in a project whose pointer folder has `mode`. */
  const criticalMonitor = (t, mode, { env = {}, preload } = {}) => {
    const { tmp, project, planning, folder } = twoPointers(t, mode);
    const session = 'ctx-7975-refused';
    fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n');
    fs.writeFileSync(path.join(tmp, `claude-ctx-${session}.json`), reading());
    const record = path.join(scratch(t), 'spawns.jsonl');
    const preloads = ['--require', SPAWN_RECORDER];
    if (preload) {
      const file = path.join(scratch(t), 'preload.cjs');
      fs.writeFileSync(file, preload);
      preloads.push('--require', file);
    }
    const result = runNode([...preloads, MONITOR], {
      input: JSON.stringify({ session_id: session, cwd: project, hook_event_name: 'PostToolUse' }),
      cwd: project,
      env: { ...process.env, ...tmpEnv(tmp), GSD_SESSION_KEY: SESSION, GSD_WORKSTREAM: '', GSD_TEST_SPAWN_RECORD: record, ...env },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const warned = JSON.parse(fs.readFileSync(path.join(tmp, 'gsd', `claude-ctx-${session}-warned.json`), 'utf8'));
    const recorded = readSpawns(record).filter((spawn) => spawn.args.includes('record-session'));
    return { result, folder, warned, recorded };
  };

  test('the context monitor warns on stderr and does not mark the session state as recorded', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { result, folder, warned, recorded } = criticalMonitor(t, 0o777);
    assert.deepEqual(recorded, []);
    assert.equal(warned.criticalRecorded, undefined);
    assert.ok(result.stderr.includes(`GSD cannot use ${folder}:`), result.stderr);
    assert.notEqual(result.stdout, '');
  });

  test('with a 0755 folder the context monitor records the session state', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { result, warned, recorded } = criticalMonitor(t, 0o755);
    assert.equal(recorded.length, 1);
    assert.equal(warned.criticalRecorded, true);
    assert.equal(result.stderr, '');
  });

  test('GSD_WORKSTREAM of spaces is no value: the context monitor still checks the pointer', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { warned, recorded } = criticalMonitor(t, 0o777, { env: { GSD_WORKSTREAM: '   ' } });
    assert.deepEqual(recorded, []);
    assert.equal(warned.criticalRecorded, undefined);
  });

  test('an error of the check that is no refusal does not stop the record', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const store = JSON.stringify(path.join(ROOT, 'gsd-core', 'bin', 'lib', 'active-workstream-store.cjs'));
    const preload = `require(${store}).peekActiveWorkstream = () => { throw new Error('other'); };\n`;
    const { warned, recorded } = criticalMonitor(t, 0o755, { preload });
    assert.equal(recorded.length, 1);
    assert.equal(warned.criticalRecorded, true);
  });

  test('the check of the context monitor does not build the runtime', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const builds = path.join(scratch(t), 'builds');
    const seam = JSON.stringify(path.join(ROOT, 'gsd-core', 'bin', 'ensure-runtime-build.cjs'));
    const preload = `const seam = require(${seam});\n` +
      `seam.ensureRuntimeBuild = () => require('node:fs').appendFileSync(${JSON.stringify(builds)}, 'build\\n');\n`;
    criticalMonitor(t, 0o777, { preload });
    assert.ok(!fs.existsSync(builds));
  });
});

describe('a pointer that is reached through a link is no pointer', () => {
  for (const { linked, refused } of [{ linked: true, refused: false }, { linked: false, refused: true }]) {
    test(`ownFileRefusal with ${linked ? 'a link' : 'a folder'} at the project folder of an open base folder`, (t) => {
      if (POSIX_ONLY) return t.skip(POSIX_ONLY);
      const tmp = scratch(t);
      useTmp(t, tmp);
      const base = mkdirMode(path.join(tmp, 'gsd-7975-pointers'), 0o777);
      const folder = linked ? mkdirMode(path.join(tmp, 'elsewhere'), 0o700) : mkdirMode(path.join(base, 'p'), 0o700);
      if (linked) fs.symlinkSync(folder, path.join(base, 'p'));
      fs.writeFileSync(path.join(folder, 'k'), 'alpha\n');
      const impl = require('../gsd-core/bin/lib/private-temp.cjs');
      assert.equal(impl.ownFileRefusal('gsd-7975-pointers', 'p', 'k') !== null, refused);
    });
  }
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

  test('with no context folder the monitor stays silent and starts nothing', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const { tmp, project, session } = contextSetup(t);
    const n = names(tmp);
    fs.writeFileSync(n.plain, '');
    fs.writeFileSync(n.own, '');
    fs.writeFileSync(path.join(tmp, `claude-ctx-${session}.json`), reading());
    fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(project, '.planning', 'STATE.md'), '# State\n');
    const record = path.join(project, 'spawns.jsonl');
    for (let call = 0; call < 2; call++) {
      const result = runNode(['--require', SPAWN_RECORDER, MONITOR], {
        input: JSON.stringify({ session_id: session, cwd: project, hook_event_name: 'PostToolUse' }),
        cwd: project,
        env: { ...process.env, ...tmpEnv(tmp), GSD_TEST_SPAWN_RECORD: record },
      });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout, '');
    }
    assert.deepEqual(readSpawns(record), []);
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

describe('the research plan input file is removed after the call', () => {
  const AGENTS = [
    'agents/gsd-phase-researcher.md',
    'agents/gsd-project-researcher.md',
    'agents/gsd-project-researcher.compact.md',
    'pi/package-agents/gsd-phase-researcher.md',
    'pi/package-agents/gsd-project-researcher.md',
  ];

  for (const agent of AGENTS) {
    test(agent, (t) => {
      if (POSIX_ONLY) return t.skip(POSIX_ONLY);
      // allow-test-rule: runtime-contract-is-the-product see #7975
      const lines = fs.readFileSync(path.join(ROOT, agent), 'utf8').split(/\r?\n/);
      // The Pi package names the launcher by its full path. The stub below stands in for each form.
      const launcher = /^(?:gsd_run|"[^"]{1,200}\/gsd_run")(?= query research-plan --input )/;
      const start = lines.findIndex((l) => launcher.test(l));
      assert.notEqual(start, -1, 'the agent has the research-plan call');
      const shell = lines.slice(start, lines.indexOf('```', start)).join('\n').replace(launcher, 'gsd_run');
      const template = /--input '([^']{1,200})'/.exec(shell)[1];
      // The path starts with an absolute folder: the one of the output of the agent.
      assert.match(template, /^<(output_dir|research_dir)>\//);
      const folder = mkdirMode(path.join(scratch(t), "o'brien $HOME"), 0o700);
      const elsewhere = scratch(t);
      const input = template.replace(/^<[a-z_]{1,20}>/, () => folder);
      fs.writeFileSync(input, '{"questions":[]}\n');
      // The stub prints the file it was given and fails with a status of its own.
      const stub = 'gsd_run() { printf \'plan:\'; cat "$4"; return 7; }';
      const command = shell.replaceAll(template, () => input.replaceAll("'", "'\\''"));
      const result = runHook('-c', [`${stub}\n${command}`], { interpreter: 'bash', cwd: elsewhere });
      assert.equal(result.exitCode, 7, result.stderr);
      assert.equal(result.stdout, 'plan:{"questions":[]}\n');
      assert.ok(!fs.existsSync(input));
      assert.deepEqual(fs.readdirSync(elsewhere), []);
    });
  }
});

describe('the update preview with no temporary file', () => {
  test('there is no download, no extract run, and the preview says that there is none', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    // allow-test-rule: runtime-contract-is-the-product see #7975
    const lines = fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', 'update.md'), 'utf8').split(/\r?\n/);
    const start = lines.findIndex((l) => l.startsWith('CHANGELOG_TMP='));
    const shell = lines.slice(start, lines.indexOf('```', start)).join('\n');
    const home = scratch(t);
    fs.mkdirSync(path.join(home, 'scripts', 'changeset'), { recursive: true });
    fs.writeFileSync(path.join(home, 'scripts', 'changeset', 'cli.cjs'), '');
    const stubs = [
      'mktemp() { return 1; }',
      'curl() { echo curl >> "$GSD_DIR/calls"; }',
      'wget() { echo wget >> "$GSD_DIR/calls"; }',
      'node() { echo node >> "$GSD_DIR/calls"; }',
      `GSD_DIR='${home}'`,
    ].join('\n');
    const result = runHook('-c', [`${stubs}\n${shell}\nprintf '%s' "$CHANGELOG_PREVIEW"`], {
      interpreter: 'bash',
      cwd: home,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(result.stdout.startsWith('(No changelog preview'), result.stdout);
    assert.ok(!fs.existsSync(path.join(home, 'calls')));
  });
});

describe('the release map folder is below the project root', () => {
  const workflow = (...parts) => {
    // allow-test-rule: runtime-contract-is-the-product see #7975
    return fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', ...parts), 'utf8');
  };

  test('from a sub repository no .planning folder appears there, and the root stays the parent', (t) => {
    if (POSIX_ONLY) return t.skip(POSIX_ONLY);
    const step = workflow('complete-milestone', 'steps', 'release-map.md');
    const spine = workflow('complete-milestone.md');
    // A folder name that only a single-quoted shell word keeps as it is.
    const project = mkdirMode(path.join(scratch(t), "o'brien $HOME"), 0o700);
    const sub = path.join(project, 'api');
    fs.mkdirSync(path.join(sub, '.git'), { recursive: true });
    fs.mkdirSync(path.join(project, '.planning'));
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), '{"sub_repos":["api"]}\n');
    const quoted = project.replaceAll("'", "'\\''");
    const fill = (text) => text.replaceAll('[project_root]', () => quoted).replaceAll('v[X.Y]', 'v1.0');
    const assignment = fill(/`(RELEASE_MAP_DIR='[^']{1,200}')`/.exec(step)[1]);
    const mapFile = fill(/--release-map ('[^']{1,200}gsd-release-map[^']{1,100}')/.exec(spine)[1]);
    const removal = fill(/`(rm -rf '[^']{1,200}gsd-release-map[^']{0,50}')`/.exec(spine)[1]);
    const folder = path.join(project, '.planning', 'tmp', 'gsd-release-map-v1.0');
    const run = (command) => {
      const result = runHook('-c', [command], { interpreter: 'bash', cwd: sub });
      assert.equal(result.exitCode, 0, result.stderr);
    };

    run(`${assignment}\nmkdir -p "$RELEASE_MAP_DIR"`);
    assert.ok(fs.existsSync(folder));
    const word = runHook('-c', [`printf '%s' ${mapFile}`], { interpreter: 'bash', cwd: sub });
    assert.equal(word.stdout, `${folder}/release-map.json`);
    assert.deepEqual(fs.readdirSync(sub), ['.git']);
    const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
    assert.equal(resolveProjectContext(sub).projectRoot, project);
    run(removal);
    assert.ok(!fs.existsSync(folder));
  });
});

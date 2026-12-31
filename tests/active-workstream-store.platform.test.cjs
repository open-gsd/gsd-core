'use strict';

// Real-OS tests of the session pointer (#7975), split from active-workstream-store.unit.test.cjs.
// These cases use mode bits, which Windows does not have, or a file symlink, which needs
// a privilege there.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cleanup, saveSessionEnv, restoreSessionEnv, clearSessionEnv } = require('./helpers.cjs');

const {
  createSessionScopedPointerAdapter,
  sessionPointerProblem,
  assertSessionPointerWritable,
} = require('../gsd-core/bin/lib/active-workstream-store.cjs');
const ioModule = require('../gsd-core/bin/lib/io.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

describe('session pointer in the temporary directory (#7975)', () => {
  const TMP_KEYS = ['TMPDIR', 'TEMP', 'TMP'];
  const noOwnerChecks = { skip: process.platform === 'win32' && 'no owner or mode to check' };
  let project;
  let tmp;
  let savedSession;
  let savedTmp;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-ptr-project-'));
    fs.mkdirSync(path.join(project, '.planning', 'workstreams'), { recursive: true });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-ptr-tmp-')); // mkdtemp: mode 0700
    savedTmp = TMP_KEYS.map((key) => [key, process.env[key]]);
    for (const key of TMP_KEYS) process.env[key] = tmp;
    savedSession = saveSessionEnv();
    clearSessionEnv();
  });
  afterEach(() => {
    restoreSessionEnv(savedSession);
    for (const [key, value] of savedTmp) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanup(tmp);
    cleanup(project);
  });

  const context = () => resolveProjectContext(project);
  const adapterFor = (key) => createSessionScopedPointerAdapter(context(), key);
  const baseDir = () => path.join(tmp, 'gsd-workstream-sessions');
  const projectDir = () => {
    const planning = fs.realpathSync.native(path.join(context().projectRoot, '.planning'));
    return path.join(baseDir(), crypto.createHash('sha1').update(planning).digest('hex').slice(0, 16));
  };
  const stubError = (t) => t.mock.method(ioModule, 'error', (message) => { throw new Error(message); });
  /** A pointer of session `key` that is a link to a file with the name `elsewhere`. */
  const linkPointer = (key) => {
    const target = path.join(project, 'linked-pointer');
    fs.writeFileSync(target, 'elsewhere\n');
    adapterFor('other-session').write('keep');
    fs.symlinkSync(target, path.join(projectDir(), key));
    return target;
  };
  /** A project folder with a pointer in it that other users can write to. */
  const openProjectDir = () => {
    adapterFor('k1').write('alpha');
    fs.chmodSync(projectDir(), 0o777);
  };

  test('a read makes no project folder', () => {
    fs.mkdirSync(baseDir(), { mode: 0o700 });
    assert.equal(adapterFor('k1').read(), null);
    assert.deepEqual(fs.readdirSync(baseDir()), []);
  });

  const ownDir = () => `${baseDir()}-${process.getuid()}`;
  /** The message of a folder that cannot be used. */
  const refusal = (dir) => ({
    message: `GSD cannot use ${dir}: a temporary folder of GSD must be a real folder of the current user ` +
      'that other users cannot write to. Remove or rename what is there, or set TMPDIR to a folder of your own ' +
      'on a file system that keeps file modes.',
  });
  const notAPointer = (file) => ({
    message: `GSD cannot use ${file}: a session pointer must be a regular file of the current user. ` +
      'Remove what is there.',
  });

  test('a read of a pointer in a folder that others can write to ends with the folder error', noOwnerChecks, (t) => {
    openProjectDir();
    const error = stubError(t);
    assert.throws(() => adapterFor('k1').read(), refusal(projectDir()));
    assert.equal(error.mock.callCount(), 1);
  });

  test('a pointer below an open base folder ends a read, and below a 0755 base folder is read', noOwnerChecks, (t) => {
    adapterFor('k1').write('alpha');
    stubError(t);
    fs.chmodSync(baseDir(), 0o755);
    assert.equal(adapterFor('k1').read(), 'alpha');
    fs.chmodSync(baseDir(), 0o777);
    assert.throws(() => adapterFor('k1').read(), refusal(baseDir()));
  });

  test('a pointer in an open <name>-<uid> folder ends a read', noOwnerChecks, (t) => {
    fs.writeFileSync(baseDir(), '');
    adapterFor('k1').write('alpha');
    stubError(t);
    fs.chmodSync(ownDir(), 0o777);
    assert.throws(() => adapterFor('k1').read(), refusal(ownDir()));
  });

  test('a refused pointer ends a read although the preferred folder is good', noOwnerChecks, (t) => {
    adapterFor('k1').write('alpha');
    fs.chmodSync(baseDir(), 0o777);
    fs.mkdirSync(ownDir(), { mode: 0o700 });
    stubError(t);
    assert.throws(() => adapterFor('k1').read(), refusal(baseDir()));
  });

  test('a pointer in a good folder that is not the preferred one is no pointer', noOwnerChecks, (t) => {
    adapterFor('k1').write('alpha');
    fs.mkdirSync(ownDir(), { mode: 0o700 });
    const error = stubError(t);
    assert.equal(adapterFor('k1').read(), null);
    assert.equal(error.mock.callCount(), 0);
  });

  test('an open folder with no pointer of this session is no pointer', noOwnerChecks, (t) => {
    fs.mkdirSync(baseDir());
    fs.chmodSync(baseDir(), 0o777);
    const error = stubError(t);
    assert.equal(adapterFor('k1').read(), null);
    adapterFor('k1').clear();
    assert.equal(error.mock.callCount(), 0);
  });

  test('an open temporary directory with no sticky bit refuses a pointer that is there', noOwnerChecks, (t) => {
    adapterFor('k1').write('alpha');
    fs.chmodSync(tmp, 0o777);
    const error = stubError(t);
    assert.equal(adapterFor('k2').read(), null);
    assert.equal(error.mock.callCount(), 0);
    assert.throws(() => adapterFor('k1').read(), {
      message: `GSD cannot use ${tmp}: other users can write to it and it has no sticky bit. ` +
        'Set TMPDIR to a folder of your own on a file system that keeps file modes.',
    });
  });

  test('a clear of a refused pointer ends with the error and removes nothing', noOwnerChecks, (t) => {
    openProjectDir();
    stubError(t);
    assert.throws(() => adapterFor('k1').clear(), refusal(projectDir()));
    assert.equal(fs.readFileSync(path.join(projectDir(), 'k1'), 'utf8'), 'alpha\n');
  });

  test('a clear that leaves a refused pointer of the session ends with the error', noOwnerChecks, (t) => {
    adapterFor('k1').write('alpha');
    fs.chmodSync(baseDir(), 0o777);
    adapterFor('k1').write('beta');
    const written = path.join(ownDir(), path.basename(projectDir()), 'k1');
    assert.equal(adapterFor('k1').read(), 'beta');
    stubError(t);
    assert.throws(() => adapterFor('k1').clear(), refusal(baseDir()));
    assert.equal(fs.existsSync(written), false);
  });

  test('a write to a folder that others can write to ends with an error that names it', noOwnerChecks, (t) => {
    openProjectDir();
    const error = stubError(t);
    assert.throws(() => adapterFor('k1').write('beta'), (err) => err.message.includes(projectDir()));
    assert.equal(error.mock.callCount(), 1);
    assert.equal(fs.readFileSync(path.join(projectDir(), 'k1'), 'utf8'), 'alpha\n');
  });

  test('a linked pointer ends a read and a clear, and the link stays', noOwnerChecks, (t) => {
    linkPointer('k1');
    const file = path.join(projectDir(), 'k1');
    stubError(t);
    assert.throws(() => adapterFor('k1').read(), notAPointer(file));
    assert.throws(() => adapterFor('k1').clear(), notAPointer(file));
    assert.ok(fs.lstatSync(file).isSymbolicLink());
  });

  test('a folder at the place of a pointer ends a read', noOwnerChecks, (t) => {
    adapterFor('other-session').write('keep');
    const file = path.join(projectDir(), 'k1');
    fs.mkdirSync(file);
    stubError(t);
    assert.throws(() => adapterFor('k1').read(), notAPointer(file));
  });

  test('a linked pointer is not written, and the error says what to remove', noOwnerChecks, (t) => {
    const target = linkPointer('k1');
    stubError(t);
    assert.throws(() => adapterFor('k1').write('beta'), notAPointer(path.join(projectDir(), 'k1')));
    assert.equal(fs.readFileSync(target, 'utf8'), 'elsewhere\n');
  });

  test('a pointer that cannot be written is reported, and the assertion ends the command', noOwnerChecks, (t) => {
    process.env.GSD_SESSION_KEY = 'k1';
    linkPointer('gsd-session-key-k1');
    const problem = sessionPointerProblem(context());
    assert.match(problem, /must be a regular file of the current user/);
    stubError(t);
    assert.throws(() => assertSessionPointerWritable(context()), { message: problem });
  });

  // A pointer file that is reached through a link, or through a folder of another user, is no
  // pointer of this session.
  /** fs.lstatSync reports another owner for `dir` until the test ends. */
  const otherOwner = (t, dir) => {
    const real = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (target, ...rest) => {
      const st = real.call(fs, target, ...rest);
      if (st && String(target) === dir) st.uid = process.getuid() + 1;
      return st;
    });
  };
  /** A pointer of session `k1` in the project folder `dir`, made without the adapter. */
  const plantPointer = (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'k1'), 'elsewhere\n');
  };
  const assertNoPointer = (t) => {
    const error = stubError(t);
    assert.equal(adapterFor('k1').read(), null);
    adapterFor('k1').clear();
    assert.equal(error.mock.callCount(), 0);
  };

  test('a link for the project folder, in an open base folder, is no pointer', noOwnerChecks, (t) => {
    const elsewhere = path.join(tmp, 'elsewhere');
    plantPointer(elsewhere);
    fs.mkdirSync(baseDir());
    fs.chmodSync(baseDir(), 0o777);
    fs.symlinkSync(elsewhere, projectDir());
    assertNoPointer(t);
    assert.equal(fs.readFileSync(path.join(elsewhere, 'k1'), 'utf8'), 'elsewhere\n');
  });

  test('<name> as a link to a <name>-<uid> folder of another user is no pointer', noOwnerChecks, (t) => {
    plantPointer(path.join(ownDir(), path.basename(projectDir())));
    fs.symlinkSync(ownDir(), baseDir());
    otherOwner(t, ownDir());
    assertNoPointer(t);
  });

  test('a pointer of this user in a base folder of another user is no pointer', noOwnerChecks, (t) => {
    plantPointer(projectDir());
    fs.chmodSync(baseDir(), 0o777);
    otherOwner(t, baseDir());
    assertNoPointer(t);
  });

  test('a pointer of this user in a project folder of another user is no pointer', noOwnerChecks, (t) => {
    plantPointer(projectDir());
    fs.chmodSync(baseDir(), 0o777);
    otherOwner(t, projectDir());
    assertNoPointer(t);
  });

  test('<name> as a link to an open <name>-<uid> folder of this user keeps the refusal', noOwnerChecks, (t) => {
    plantPointer(path.join(ownDir(), path.basename(projectDir())));
    fs.chmodSync(ownDir(), 0o777);
    fs.symlinkSync(ownDir(), baseDir());
    stubError(t);
    assert.throws(() => adapterFor('k1').read(), refusal(ownDir()));
  });
});

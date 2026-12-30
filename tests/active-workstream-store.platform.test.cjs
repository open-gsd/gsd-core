'use strict';

// Real-OS tests of the session pointer (#7975), split from active-workstream-store.unit.test.cjs:
// - "a read makes no project folder": makes the base folder with a mode (mode bits).
// - "a pointer in a folder that others can write to is not read": chmod; no mode bits on Windows.
// - "a write to a folder that others can write to ends with an error that names it": the same.
// - "a linked pointer is not read": a file symlink; creation needs a privilege on Windows.
// - "a linked pointer is not written, and the error says what to remove": the same.
// - "a pointer that cannot be written is reported, and the assertion ends the command": the same.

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

  test('a pointer in a folder that others can write to is not read', noOwnerChecks, () => {
    openProjectDir();
    assert.equal(adapterFor('k1').read(), null);
  });

  test('a write to a folder that others can write to ends with an error that names it', noOwnerChecks, (t) => {
    openProjectDir();
    const error = stubError(t);
    assert.throws(() => adapterFor('k1').write('beta'), (err) => err.message.includes(projectDir()));
    assert.equal(error.mock.callCount(), 1);
    assert.equal(fs.readFileSync(path.join(projectDir(), 'k1'), 'utf8'), 'alpha\n');
  });

  test('a linked pointer is not read', noOwnerChecks, () => {
    linkPointer('k1');
    assert.equal(adapterFor('k1').read(), null);
  });

  test('a linked pointer is not written, and the error says what to remove', noOwnerChecks, (t) => {
    const target = linkPointer('k1');
    stubError(t);
    assert.throws(() => adapterFor('k1').write('beta'), {
      message: `GSD cannot use ${path.join(projectDir(), 'k1')}: ` +
        'a session pointer must be a regular file of the current user. Remove what is there.',
    });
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
});

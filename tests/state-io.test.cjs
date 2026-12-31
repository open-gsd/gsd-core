'use strict';
/**
 * Tests for the state IO seam (ADR-1239 Phase C-1, AC4 / #1680).
 * Pins: filesystem (today's behavior) + fail-closed non-filesystem seams +
 * host-backend binding + construction gating.
 */

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStateIO } = require('../gsd-core/bin/lib/state-io.cjs');
const { normalizeContent } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { createTempDir, createCanonicalTempDir, cleanup } = require('./helpers.cjs');
const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');

/** True when `text` holds `dir` in one of its two spellings: Windows can give the temp folder an 8.3 name. */
const showsFolder = (text, dir) => [dir, fs.realpathSync.native(dir)].some((spelled) => text.includes(spelled));

test('filesystem stateIO: read/write delegate to fs (today behavior)', () => {
  const dir = createTempDir();
  const io = createStateIO({ io: 'filesystem' }, { root: dir });
  assert.strictEqual(io.io, 'filesystem');
  try {
    const file = path.join(dir, 'STATE.md');
    io.write(file, '# State\n');
    assert.strictEqual(io.read(file), '# State\n');
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), '# State\n', 'must write through to real fs');
  } finally {
    cleanup(dir);
  }
});

test('sandboxed-storage stateIO: fail-closed until a host backend is bound', () => {
  const io = createStateIO({ io: 'sandboxed-storage' });
  assert.strictEqual(io.io, 'sandboxed-storage');
  assert.throws(() => io.read('/x'), /no host backend bound/, 'read must fail closed when unbound');
  assert.throws(() => io.write('/x', 'y'), /no host backend bound/, 'write must fail closed when unbound');
});

test('session-log-append stateIO: fail-closed until a host backend is bound', () => {
  const io = createStateIO({ io: 'session-log-append' });
  assert.throws(() => io.read('/x'), /no host backend bound/);
});

test('non-filesystem stateIO: host backend is used when bound', () => {
  const calls = [];
  const io = createStateIO(
    { io: 'sandboxed-storage' },
    { backend: {
      read: (p) => { calls.push(['read', p]); return 'BACKEND:' + p; },
      write: (p, c) => { calls.push(['write', p, c]); },
    } },
  );
  assert.strictEqual(io.read('/state/log'), 'BACKEND:/state/log');
  io.write('/state/log', 'entry');
  assert.deepStrictEqual(calls, [['read', '/state/log'], ['write', '/state/log', 'entry']]);
});

test('createStateIO: invalid io throws (fail-closed construction)', () => {
  for (const bad of ['memory', '', null, undefined, 2]) {
    assert.throws(() => createStateIO({ io: bad }), TypeError, `io=${JSON.stringify(bad)} must throw`);
  }
});

// ─── filesystem confinement (#6146) ──────────────────────────────────────────

test('filesystem stateIO: construction without a root throws (fail-closed, #6146)', () => {
  for (const bad of [undefined, '', null, 7]) {
    assert.throws(() => createStateIO({ io: 'filesystem' }, { root: bad }), TypeError, `root=${JSON.stringify(bad)}`);
  }
  assert.throws(() => createStateIO({ io: 'filesystem' }), TypeError);
});

/** A project dir holding .planning/, a sibling .planning-x/, and an outside secret. */
function makeConfinementFixture(t) {
  const dir = createTempDir();
  t.after(() => cleanup(dir));
  const root = path.join(dir, '.planning');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(dir, '.planning-x'), { recursive: true });
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, 'SECRET\n');
  return { dir, root, outside, secret };
}

function trySymlink(target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

test('filesystem stateIO with a root: an absolute path outside the root is rejected for read and write (#6146)', (t) => {
  const { dir, root, secret } = makeConfinementFixture(t);
  const io = createStateIO({ io: 'filesystem' }, { root });
  assert.throws(() => io.read(secret), /\.planning/, 'read of an outside file must name the boundary');
  const created = path.join(dir, 'outside', 'created.txt');
  assert.throws(() => io.write(created, 'x'), /\.planning/);
  assert.strictEqual(fs.existsSync(created), false, 'a rejected write must not create the file');
});

test('filesystem stateIO with a root: .. traversal is rejected, never normalized into the root (#6146)', (t) => {
  const { dir, root, secret } = makeConfinementFixture(t);
  const io = createStateIO({ io: 'filesystem' }, { root });
  assert.throws(() => io.read(path.join(root, '..', 'outside', 'secret.txt')));
  assert.throws(() => io.read('../outside/secret.txt'));
  assert.throws(() => io.write(path.join(root, '..', 'escaped.txt'), 'x'));
  assert.strictEqual(fs.existsSync(path.join(dir, 'escaped.txt')), false);
  assert.strictEqual(fs.readFileSync(secret, 'utf-8'), 'SECRET\n');
});

test('filesystem stateIO with a root: a relative path is rejected, never resolved silently against the root (#6146)', (t) => {
  const { root } = makeConfinementFixture(t);
  const io = createStateIO({ io: 'filesystem' }, { root });
  fs.writeFileSync(path.join(root, 'STATE.md'), 'in-root\n');
  assert.throws(() => io.read('STATE.md'), TypeError, 'a bare relative name must not map to <root>/STATE.md');
  assert.throws(() => io.write('new.md', 'x'), TypeError);
  assert.strictEqual(fs.existsSync(path.join(root, 'new.md')), false);
});

test('filesystem stateIO with a root: the bare parent and a prefix-sharing sibling are rejected (#6146)', (t) => {
  const { dir, root } = makeConfinementFixture(t);
  const io = createStateIO({ io: 'filesystem' }, { root });
  const sibling = path.join(dir, '.planning-x', 'a.md');
  assert.throws(() => io.write(sibling, 'x'));
  assert.strictEqual(fs.existsSync(sibling), false);
  assert.throws(() => io.read(dir), 'the bare parent directory is outside the root');
  assert.throws(() => io.write(path.join(dir, 'top.md'), 'x'));
  assert.strictEqual(fs.existsSync(path.join(dir, 'top.md')), false);
});

test('filesystem stateIO with a root: a symlink inside the root pointing outside is rejected (file, parent dir, dangling) (#6146)', (t) => {
  const { root, outside, secret } = makeConfinementFixture(t);
  const fileLink = path.join(root, 'link.txt');
  const dirLink = path.join(root, 'linkdir');
  const dangling = path.join(root, 'dangling.txt');
  const target = path.join(outside, 'not-yet.txt');
  if (!trySymlink(secret, fileLink) || !trySymlink(outside, dirLink, 'dir') || !trySymlink(target, dangling)) {
    t.skip('symlink creation is not permitted on this platform');
    return;
  }
  const io = createStateIO({ io: 'filesystem' }, { root });
  assert.throws(() => io.read(fileLink), 'read through a file symlink');
  assert.throws(() => io.write(fileLink, 'x'), 'write through a file symlink');
  assert.throws(() => io.read(path.join(dirLink, 'secret.txt')), 'read through a directory symlink');
  assert.throws(() => io.write(path.join(dirLink, 'new.txt'), 'x'), 'write through a directory symlink');
  assert.throws(() => io.write(dangling, 'x'), 'write through a dangling symlink');
  assert.strictEqual(fs.readFileSync(secret, 'utf-8'), 'SECRET\n', 'the outside file is untouched');
  assert.strictEqual(fs.existsSync(path.join(outside, 'new.txt')), false);
  assert.strictEqual(fs.existsSync(target), false, 'a dangling target must not be created');
});

test('filesystem stateIO with a root: a rejection names the boundary and never discloses the escaping path or the real root (#6146)', (t) => {
  const { dir, root, secret } = makeConfinementFixture(t);
  const io = createStateIO({ io: 'filesystem' }, { root });
  let message = '';
  try { io.read(secret); } catch (e) { message = String(e && e.message); }
  assert.match(message, /must be inside \.planning\//);
  assert.ok(!message.includes(secret) && !showsFolder(message, dir), `message leaked a path: ${message}`);
});

test('filesystem stateIO with a root that is itself a symlink (a supported .planning layout): in-target paths work, escapes are rejected (#6146)', (t) => {
  const { dir, outside, secret } = makeConfinementFixture(t);
  const store = path.join(dir, 'store');
  fs.mkdirSync(store, { recursive: true });
  const link = path.join(dir, 'linked-planning');
  if (!trySymlink(store, link, 'dir')) {
    t.skip('symlink creation is not permitted on this platform');
    return;
  }
  const io = createStateIO({ io: 'filesystem' }, { root: link });
  io.write(path.join(link, 'STATE.md'), '# via link\n');
  assert.strictEqual(fs.readFileSync(path.join(store, 'STATE.md'), 'utf-8'), '# via link\n', 'a write through the linked root lands in its target');
  assert.strictEqual(io.read(path.join(link, 'STATE.md')), '# via link\n');
  assert.throws(() => io.read(secret), /must be inside linked-planning\//);
  assert.throws(() => io.write(path.join(link, '..', 'outside', 'x.txt'), 'x'));
  assert.strictEqual(fs.existsSync(path.join(outside, 'x.txt')), false);
});

test('filesystem stateIO with a root: an absolute path inside the root still reads and writes (#6146)', (t) => {
  const { root } = makeConfinementFixture(t);
  const io = createStateIO({ io: 'filesystem' }, { root });
  const file = path.join(root, 'STATE.md');
  io.write(file, '# State\n');
  assert.strictEqual(io.read(file), '# State\n');
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), '# State\n');
});

test('filesystem stateIO: a failed write of a file other than STATE.md names no absolute path (#7949)', (t) => {
  // The adapter names the file as the disk spells it (on Windows the long name), so the mock does too.
  const made = createTempDir('state-io-7949-write-');
  const dir = fs.realpathSync.native(made);
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'notes.md');
  const realWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function (target, ...rest) {
    if (target === file) throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), { code: 'EACCES' });
    return realWrite.call(this, target, ...rest);
  });

  assert.throws(
    () => createStateIO({ io: 'filesystem' }, { root: dir }).write(file, 'x\n'),
    (err) => err.code === 'EACCES' && err.message.includes('notes.md') && !showsFolder(err.message, made),
  );
});

// #5120 (epic #4629, ADR-4629 guard roster "No raw STATE.md write outside the
// seam"): the filesystem adapter wrote STATE.md with a raw fs.writeFileSync,
// outside the STATE.md lock, so a host writing through MCP `gsd_write_state`
// could lose a concurrent update (the #500/#905/#1230 lost-update family).
// A STATE.md destination now takes the lock and writes through the seam, the
// cmdStateMilestoneSwitch shape; every other destination is unchanged.
test('filesystem stateIO: a STATE.md destination is written through the seam, under the STATE.md lock (#5120)', (t) => {
  // The adapter writes the confined path as the disk spells it (on Windows the long name), so the fixture does too.
  const dir = createCanonicalTempDir('state-io-5120-');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'STATE.md');
  const original = '---\r\nstatus: executing\r\n---\r\n# State\r\nline one\r\n\r\n\r\nline two\r\n';
  const expected = normalizeContent(file, original).content;
  assert.notEqual(expected, original, 'precondition: the CRLF fixture is one the seam normalizes');

  const writes = [];
  const record = (destination) => {
    if (path.resolve(String(destination)) === path.resolve(file)) writes.push({ lockHeld: fs.existsSync(`${file}.lock`) });
  };
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  mock.method(fs, 'writeFileSync', function (target, ...rest) { record(target); return realWrite.call(this, target, ...rest); });
  mock.method(fs, 'renameSync', function (from, to) { record(to); return realRename.call(this, from, to); });
  t.after(() => mock.restoreAll());

  createStateIO({ io: 'filesystem' }, { root: dir }).write(file, original);
  mock.restoreAll();

  assert.deepEqual(writes, [{ lockHeld: true }], 'one write lands on STATE.md, and it holds the STATE.md lock');
  assert.equal(fs.readFileSync(file, 'utf8'), expected, 'STATE.md holds the content as the seam writes it');
  assert.equal(fs.existsSync(`${file}.lock`), false, 'the lock is released after the write');
});

test('filesystem stateIO: a STATE.md write that cannot take the lock throws and writes nothing (#5120)', (t) => {
  const dir = createCanonicalTempDir('state-io-5120-nolock-');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'STATE.md');
  fs.writeFileSync(file, '# before\n');

  // An errno acquireStateLock does not retry, so the failure is immediate.
  const realOpen = fs.openSync;
  mock.method(fs, 'openSync', function (target, ...rest) {
    if (String(target) === `${file}.lock`) throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    return realOpen.call(this, target, ...rest);
  });
  t.after(() => mock.restoreAll());

  assert.throws(() => createStateIO({ io: 'filesystem' }, { root: dir }).write(file, '# after\n'), /EROFS/);
  mock.restoreAll();
  assert.equal(fs.readFileSync(file, 'utf8'), '# before\n', 'STATE.md is untouched when the lock cannot be taken');
});

test('filesystem stateIO: a lock error names no absolute path when the linked root is retargeted during the wait (#5120)', (t) => {
  const made = createTempDir('state-io-5120-retarget-');
  const dir = fs.realpathSync.native(made);
  t.after(() => cleanup(dir));
  const before = path.join(dir, 'private-plans');
  const after = path.join(dir, 'other-plans');
  const root = path.join(dir, '.planning');
  fs.mkdirSync(before);
  fs.mkdirSync(after);
  // 'junction' needs no privilege on Windows; POSIX ignores the type.
  fs.symlinkSync(before, root, 'junction');
  const lock = path.join(before, 'STATE.md.lock');

  // The link moves at the lock open, and the error carries the path that was locked.
  const realOpen = fs.openSync;
  mock.method(fs, 'openSync', function (target, ...rest) {
    if (String(target) !== lock) return realOpen.call(this, target, ...rest);
    fs.unlinkSync(root);
    fs.symlinkSync(after, root, 'junction');
    throw Object.assign(new Error(`EROFS: read-only file system, open '${target}'`), { code: 'EROFS' });
  });
  t.after(() => mock.restoreAll());

  assert.throws(
    () => createStateIO({ io: 'filesystem' }, { root }).write(path.join(root, 'STATE.md'), '# new\n'),
    (err) => err.code === 'EROFS' && err.message.includes('STATE.md.lock') && !showsFolder(err.message, made),
  );
  mock.restoreAll();
  assert.equal(fs.realpathSync.native(root), after, 'precondition: the root was retargeted');
});

test('filesystem stateIO: a volume where the native real path fails still reads and writes (#7948)', (t) => {
  const dir = createTempDir('state-io-7948-');
  t.after(() => cleanup(dir));
  // As on a volume with no final path name.
  t.mock.method(fs.realpathSync, 'native', () => {
    throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
  });
  const io = createStateIO({ io: 'filesystem' }, { root: dir });
  const file = path.join(dir, 'NOTES.md');
  io.write(file, '# x\n');
  assert.equal(io.read(file), '# x\n');

  // The other form still follows the links, so a folder link that leads out of the root is refused.
  const outside = createTempDir('state-io-7948-outside-');
  t.after(() => cleanup(outside));
  fs.writeFileSync(path.join(outside, 'secret.md'), 'secret\n');
  fs.symlinkSync(outside, path.join(dir, 'out'), 'junction');
  assert.throws(() => io.read(path.join(dir, 'out', 'secret.md')), /must be inside /);
  assert.throws(() => io.write(path.join(dir, 'out', 'secret.md'), 'x'), /must be inside /);
  assert.equal(fs.readFileSync(path.join(outside, 'secret.md'), 'utf8'), 'secret\n');
});

test('filesystem stateIO: every other destination is written byte-for-byte with no lock (ADR-1239 today\'s behavior)', (t) => {
  const dir = createTempDir('state-io-bytes-');
  t.after(() => cleanup(dir));
  const io = createStateIO({ io: 'filesystem' }, { root: dir });
  const crlf = '# Title\r\nline\r\n\r\n\r\n- a\r\ntext\r\n\r\n\r\n';
  // `state.md` is a different file from STATE.md only on a case-sensitive filesystem; the
  // match is case-sensitive by design (src/state-io.cts; the case-sensitive symlink rows below).
  for (const name of ['PROJECT.md', 'config.json', 'STATE.md.bak', 'state.md', 'ROADMAP.md']) {
    const file = path.join(dir, name);
    io.write(file, crlf);
    assert.equal(fs.readFileSync(file, 'utf8'), crlf, `${name} is written exactly as given`);
    assert.equal(fs.existsSync(`${file}.lock`), false, `${name} takes no lock`);
  }
});

// #5120: a STATE.md whose directory is missing (or is not a
// directory) fails at once with ENOENT or ENOTDIR. Before, the lock
// acquisition retried ENOENT for its whole 30-second budget, and the synchronous
// MCP server answered nothing meanwhile. A path ending in a separator names a
// directory, never STATE.md, and is refused with EISDIR (a raw write gave EISDIR when
// the directory exists, ENOENT when it is also missing).
// The rows count lock opens rather than timing the call: no lock is attempted.
test('filesystem stateIO: a STATE.md path whose directory cannot hold it fails at once, before any lock attempt (#5120)', (t) => {
  const dir = createTempDir('state-io-noparent-');
  t.after(() => cleanup(dir));
  const aFile = path.join(dir, 'a-file');
  fs.writeFileSync(aFile, 'x\n');
  const cases = [
    { label: 'missing parent directory', file: path.join(dir, 'fresh-project', '.planning', 'STATE.md'), codes: ['ENOENT'] },
    // ENOTDIR on POSIX; Windows reports a path through a file as ENOENT.
    { label: 'parent is a regular file', file: path.join(aFile, 'STATE.md'), codes: ['ENOTDIR', 'ENOENT'] },
    { label: 'trailing separator, nothing there', file: `${path.join(dir, 'gone', 'STATE.md')}${path.sep}`, codes: ['EISDIR'] },
    { label: 'trailing separator, a STATE.md file there', file: `${path.join(dir, 'STATE.md')}${path.sep}`, codes: ['EISDIR'] },
  ];
  fs.writeFileSync(path.join(dir, 'STATE.md'), '# before\n');
  let lockOpens = 0;
  const realOpen = fs.openSync;
  mock.method(fs, 'openSync', function (target, ...rest) {
    if (String(target).endsWith('.lock')) lockOpens++;
    return realOpen.call(this, target, ...rest);
  });
  t.after(() => mock.restoreAll());

  for (const { label, file, codes } of cases) {
    assert.throws(
      () => createStateIO({ io: 'filesystem' }, { root: dir }).write(file, '# new\n'),
      (err) => codes.includes(err.code),
      `${label}: throws ${codes.join(' or ')}`,
    );
  }
  mock.restoreAll();
  assert.equal(lockOpens, 0, 'no case attempted the STATE.md lock');
  assert.equal(fs.readFileSync(path.join(dir, 'STATE.md'), 'utf8'), '# before\n', 'the STATE.md behind a trailing separator is untouched');
  assert.equal(fs.existsSync(path.join(dir, 'fresh-project')), false, 'no directory is created for a missing parent');
});

// #5120 with #6146: confinement runs before the STATE.md checks and the lock.
test('filesystem stateIO: a STATE.md path outside the root, or a link leaving it, gets the fixed text and takes no lock (#5120)', (t) => {
  const { dir, root, outside } = makeConfinementFixture(t);
  const io = createStateIO({ io: 'filesystem' }, { root });
  const outsideState = path.join(outside, 'STATE.md');
  fs.writeFileSync(outsideState, '# outside\n');
  const cases = [outsideState];
  if (trySymlink(outsideState, path.join(root, 'STATE.md'))) cases.push(path.join(root, 'STATE.md'));
  let lockOpens = 0;
  const realOpen = fs.openSync;
  mock.method(fs, 'openSync', function (target, ...rest) {
    if (String(target).endsWith('.lock')) lockOpens++;
    return realOpen.call(this, target, ...rest);
  });
  t.after(() => mock.restoreAll());

  for (const file of cases) {
    assert.throws(() => io.write(file, '# new\n'), (err) => err.message === 'state path must be inside .planning/', file);
  }
  mock.restoreAll();
  assert.equal(lockOpens, 0, 'no case attempted the STATE.md lock');
  assert.equal(fs.readFileSync(outsideState, 'utf8'), '# outside\n');

  // A refusal from the STATE.md checks names the file inside the root, never by an absolute path.
  if (cases.length > 1) fs.unlinkSync(path.join(root, 'STATE.md'));
  fs.mkdirSync(path.join(root, 'STATE.md'));
  assert.throws(
    () => io.write(path.join(root, 'STATE.md'), '# new\n'),
    (err) => err.code === 'ENXIO' && err.message.startsWith('ENXIO: cannot write .planning/STATE.md: ')
      && !showsFolder(err.message, dir),
  );
});

// #5120: the wait for a held lock can be long, so confinement and the parent directory are
// checked again under the lock. The swap runs at the lock open, so no timing is involved.
test('filesystem stateIO: a STATE.md directory swapped before the lock is held gets no write (#5120)', (t) => {
  const cases = [
    // 'junction' needs no privilege on Windows; POSIX ignores the type.
    { label: 'replaced by a link out of the root', swap: (ws, outside) => fs.symlinkSync(outside, ws, 'junction') },
    { label: 'replaced by another directory', swap: (ws) => fs.mkdirSync(ws) },
  ];
  for (const { label, swap } of cases) {
    const made = createTempDir('state-io-5120-swap-');
    const dir = fs.realpathSync.native(made);
    t.after(() => cleanup(dir));
    const root = path.join(dir, '.planning');
    const ws = path.join(root, 'workstreams', 'a');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside);
    const file = path.join(ws, 'STATE.md');
    fs.writeFileSync(file, '# before\n');
    const realOpen = fs.openSync;
    let swapped = false;
    mock.method(fs, 'openSync', function (target, ...rest) {
      if (!swapped && String(target) === `${file}.lock`) {
        swapped = true;
        fs.renameSync(ws, `${ws}.old`);
        swap(ws, outside);
      }
      return realOpen.call(this, target, ...rest);
    });
    t.after(() => mock.restoreAll());

    assert.throws(
      () => createStateIO({ io: 'filesystem' }, { root }).write(file, '# after\n'),
      (err) => err.code === 'ESTALE' && !showsFolder(err.message, made),
      label,
    );
    mock.restoreAll();
    assert.equal(swapped, true, `${label}: the directory was swapped`);
    assert.equal(fs.existsSync(path.join(outside, 'STATE.md')), false, `${label}: nothing appears outside the root`);
    assert.equal(fs.existsSync(path.join(ws, 'STATE.md')), false, `${label}: nothing is written at the swapped path`);
    assert.equal(fs.readFileSync(path.join(`${ws}.old`, 'STATE.md'), 'utf8'), '# before\n', label);
    assert.equal(fs.existsSync(`${file}.lock`), false, `${label}: the lock is released`);
  }
});

// ─── #5120: platform-sensitive STATE.md rows ─────────────────────────────────
// fs.symlinkSync needs a privilege on Windows (without it the row skips and asserts win32);
// whether state.md is a different file from STATE.md depends on the filesystem.

const REFUSAL = (err) => err.code === 'ENXIO' && /STATE\.md/.test(err.message) && /not a regular file/.test(err.message);

/** lstat type of `p` as a word, so an assertion message names what is there. */
function kindOf(p) {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isFIFO()) return 'fifo';
  if (st.isFile()) return 'file';
  return 'other';
}

test('filesystem stateIO: a symlinked STATE.md is refused and neither the link nor its target is written (#5120)', (t) => {
  const dir = createTempDir('state-io-5120-link-');
  t.after(() => cleanup(dir));
  const realDir = path.join(dir, 'real');
  fs.mkdirSync(realDir);
  const target = path.join(realDir, 'target.md');
  fs.writeFileSync(target, 'orig\n');
  const planning = path.join(dir, '.planning');
  fs.mkdirSync(planning);
  const file = path.join(planning, 'STATE.md');
  if (!trySymlink(path.relative(planning, target), file)) {
    assert.equal(process.platform, 'win32', 'only Windows without the symlink privilege may skip this row');
    t.skip('fs.symlinkSync needs a privilege on this Windows host');
    return;
  }

  assert.throws(() => createStateIO({ io: 'filesystem' }, { root: dir }).write(file, '# new\n'), REFUSAL);
  assert.equal(kindOf(file), 'symlink', 'STATE.md is still the symlink');
  assert.equal(fs.readlinkSync(file), path.relative(planning, target), 'the link still points where it did');
  assert.equal(fs.readFileSync(target, 'utf8'), 'orig\n', 'the link target keeps its bytes');
  assert.equal(fs.existsSync(`${file}.lock`), false, 'no lock is left beside the link');
});

// Confinement (#6146) refuses a dangling link with its own text, before the STATE.md checks.
test('filesystem stateIO: a dangling-symlink STATE.md is refused and nothing is created (#5120)', (t) => {
  const dir = createTempDir('state-io-5120-dangling-');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'STATE.md');
  const missing = path.join(dir, 'nowhere', 'target.md');
  if (!trySymlink(missing, file)) {
    assert.equal(process.platform, 'win32', 'only Windows without the symlink privilege may skip this row');
    t.skip('fs.symlinkSync needs a privilege on this Windows host');
    return;
  }

  assert.throws(() => createStateIO({ io: 'filesystem' }, { root: dir }).write(file, '# new\n'), /state path must be inside /);
  assert.equal(kindOf(file), 'symlink', 'STATE.md is still the dangling symlink');
  assert.equal(fs.existsSync(missing), false, 'nothing is created through the link');
  assert.equal(fs.existsSync(`${file}.lock`), false, 'no lock is left beside the link');
});

test('filesystem stateIO: a FIFO STATE.md is refused without blocking and stays a FIFO (#5120)', (t) => {
  if (process.platform === 'win32') {
    assert.equal(process.platform, 'win32', 'the FIFO row skips on Windows only');
    t.skip('no FIFOs on Windows');
    return;
  }
  const dir = createTempDir('state-io-5120-fifo-');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'STATE.md');
  // Throws when mkfifo fails, so on POSIX the row never passes without a real FIFO.
  assertSeamExit(assert, runHook(file, [], { interpreter: 'mkfifo' }), 0, 'mkfifo');
  assert.equal(kindOf(file), 'fifo', 'precondition: STATE.md is a FIFO');

  assert.throws(() => createStateIO({ io: 'filesystem' }, { root: dir }).write(file, '# new\n'), REFUSAL);
  assert.equal(kindOf(file), 'fifo', 'STATE.md is still the FIFO, not replaced by a regular file');
  assert.equal(fs.existsSync(`${file}.lock`), false, 'the lock is released');
});

// The connect-gsd-mcp-server how-to promises a tool error, not a
// protocol error and not ok:true, for a symlinked STATE.md written through MCP.
test('tools/call gsd_write_state: a symlinked STATE.md returns a tool error and the link target keeps its bytes (#5120)', (t) => {
  const { handleMessage } = require('../gsd-core/bin/lib/mcp-server.cjs');
  const dir = createTempDir('mcp-5120-link-');
  t.after(() => cleanup(dir));
  fs.mkdirSync(path.join(dir, '.planning'));
  const target = path.join(dir, '.planning', 'shared.md');
  fs.writeFileSync(target, 'shared\n');
  const file = path.join(dir, '.planning', 'STATE.md');
  if (!trySymlink(target, file)) {
    assert.equal(process.platform, 'win32', 'only Windows without the symlink privilege may skip this row');
    t.skip('fs.symlinkSync needs a privilege on this Windows host');
    return;
  }

  const res = handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'gsd_write_state', arguments: { path: file, content: '# new\n' } } }, { cwd: dir });
  assert.equal(res.error, undefined, 'a tool error, not a JSON-RPC protocol error');
  assert.equal(res.result.isError, true, 'the tool call reports an error');
  assert.match(res.result.content[0].text, /^Tool error: ENXIO: .*STATE\.md is not a regular file \(it is a symlink\)/);
  assert.equal(kindOf(file), 'symlink', 'STATE.md is still the symlink');
  assert.equal(fs.readFileSync(target, 'utf8'), 'shared\n', 'the shared file keeps its bytes');
});

// #5120: the STATE.md match is case-sensitive, like the rest of the
// STATE.md write path (the engine only names it path.join(planningDir, 'STATE.md');
// targetsStatePath in scripts/lint-state-write-path-drift.cjs matches /STATE\.md/;
// scripts/raw-state-write-guard.cjs matches the basename exactly). Another spelling
// is written as given with no lock. It is a different file only on a
// case-sensitive filesystem; on a case-insensitive one a new file of that name is
// STATE.md itself, unlocked, which src/state-io.cts states beside the match.
test('filesystem stateIO: the STATE.md match is case-sensitive (#5120)', (t) => {
  const dir = createTempDir('state-io-case-');
  t.after(() => cleanup(dir));
  const io = createStateIO({ io: 'filesystem' }, { root: dir });
  const crlf = '# Title\r\nline\r\n';
  for (const name of ['state.md', 'State.md', 'STATE.MD']) {
    const sub = fs.mkdtempSync(path.join(dir, 'case-'));
    const file = path.join(sub, name);
    io.write(file, crlf);
    assert.equal(fs.readFileSync(file, 'utf8'), crlf, `${name} is written exactly as given, not through the seam`);
    assert.deepEqual(fs.readdirSync(sub), [name], `${name} leaves no extra file beside it`);
  }
});

// U+017F (long s) folds to `s`, so some disks take the second name for STATE.md too.
for (const spelled of ['state.md', '\u017ftate.md']) test(`filesystem stateIO: ${spelled} of a symlinked STATE.md is refused like the exact name (#7948)`, (t) => {
  const dir = createTempDir('state-io-7948-case-link-');
  t.after(() => cleanup(dir));
  const target = path.join(dir, 'shared.md');
  fs.writeFileSync(target, 'shared\n');
  if (!trySymlink(target, path.join(dir, 'STATE.md'))) {
    assert.equal(process.platform, 'win32', 'only Windows without the symlink privilege may skip this row');
    t.skip('fs.symlinkSync needs a privilege on this Windows host');
    return;
  }
  if (!fs.lstatSync(path.join(dir, spelled), { throwIfNoEntry: false })) {
    t.skip(`this disk does not take ${spelled} for STATE.md, so it is another file`);
    return;
  }

  const io = createStateIO({ io: 'filesystem' }, { root: dir });
  assert.throws(() => io.write(path.join(dir, spelled), '# new\n'), REFUSAL);
  assert.equal(fs.readFileSync(target, 'utf8'), 'shared\n', 'the link target keeps its bytes');
});

test('filesystem stateIO: state.md through many folder links is refused like the exact name (#7948)', (t) => {
  const dir = createTempDir('state-io-7948-many-links-');
  t.after(() => cleanup(dir));
  const target = path.join(dir, 'shared.md');
  fs.writeFileSync(target, 'shared\n');
  if (!trySymlink(target, path.join(dir, 'STATE.md'))) {
    assert.equal(process.platform, 'win32', 'only Windows without the symlink privilege may skip this row');
    t.skip('fs.symlinkSync needs a privilege on this Windows host');
    return;
  }
  if (!fs.lstatSync(path.join(dir, 'state.md'), { throwIfNoEntry: false })) {
    t.skip('this disk does not take state.md for STATE.md, so it is another file');
    return;
  }
  // More links than one system call follows on any platform.
  fs.symlinkSync(dir, path.join(dir, 'a'), 'junction');
  const long = path.join(dir, ...new Array(100).fill('a'), 'state.md');

  // Windows follows at most 63 reparse points in one path, so it cannot make the real path of this one, and
  // confinement refuses it before the STATE.md checks.
  const refusal = process.platform === 'win32'
    ? (err) => err.message === `state path must be inside ${path.basename(dir)}/`
    : REFUSAL;
  const io = createStateIO({ io: 'filesystem' }, { root: dir });
  assert.throws(() => io.write(long, '# new\n'), refusal);
  assert.equal(fs.readFileSync(target, 'utf8'), 'shared\n', 'the link target keeps its bytes');
});

/** A STATE.md with the second name `other.md`, and a state IO on its folder. */
function makeTwoNames(t) {
  const dir = createTempDir('state-io-7948-two-names-');
  t.after(() => cleanup(dir));
  const state = path.join(dir, 'STATE.md');
  fs.writeFileSync(state, 'shared\n');
  fs.linkSync(state, path.join(dir, 'other.md'));
  return { dir, state, io: createStateIO({ io: 'filesystem' }, { root: dir }) };
}

test('filesystem stateIO: another name of STATE.md, a hard link, is refused like the exact name (#7948)', (t) => {
  const { dir, state, io } = makeTwoNames(t);
  assert.throws(() => io.write(path.join(dir, 'other.md'), '# new\n'), REFUSAL);
  assert.equal(fs.readFileSync(state, 'utf8'), 'shared\n', 'both names keep their bytes');
});

test('filesystem stateIO: STATE.md::$DATA is refused like the exact name (#7948)', (t) => {
  if (process.platform !== 'win32') {
    t.skip('only Windows has stream names');
    return;
  }
  const { state, io } = makeTwoNames(t);
  assert.throws(() => io.write(`${state}::$DATA`, '# new\n'), REFUSAL);
  assert.equal(fs.readFileSync(state, 'utf8'), 'shared\n');
});

// #5120: a hard-linked STATE.md is refused like a symlink. The seam's atomic rename
// would replace this name and detach it from the other name, so a shared file would
// silently stop being shared; the seam's own direct-write fallback refuses a
// multiply-linked target for the same reason.
test('filesystem stateIO: a hard-linked STATE.md is refused and both names keep their bytes (#5120)', (t) => {
  const dir = createTempDir('state-io-5120-hardlink-');
  t.after(() => cleanup(dir));
  const shared = path.join(dir, 'shared.md');
  fs.writeFileSync(shared, 'shared\n');
  const file = path.join(dir, 'STATE.md');
  fs.linkSync(shared, file);
  assert.equal(fs.lstatSync(file).nlink, 2, 'precondition: STATE.md has two names');

  assert.throws(
    () => createStateIO({ io: 'filesystem' }, { root: dir }).write(file, '# new\n'),
    (err) => err.code === 'ENXIO' && /STATE\.md is not a regular file \(it is a hard link with 2 names\)/.test(err.message),
  );
  assert.equal(fs.readFileSync(file, 'utf8'), 'shared\n', 'STATE.md keeps its bytes');
  assert.equal(fs.readFileSync(shared, 'utf8'), 'shared\n', 'the other name keeps its bytes');
  assert.equal(fs.lstatSync(file).nlink, 2, 'the two names are still one file');
  assert.equal(fs.existsSync(`${file}.lock`), false, 'the lock is released');
});

test('filesystem stateIO: a missing root below a linked folder is named by no absolute path (#7949)', (t) => {
  const dir = createTempDir('state-io-7949-');
  t.after(() => cleanup(dir));
  const real = path.join(dir, 'real');
  const link = path.join(dir, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link, 'junction');
  const root = path.join(link, '.planning');
  const io = createStateIO({ io: 'filesystem' }, { root });
  const file = path.join(root, 'STATE.md');

  for (const call of [() => io.read(file), () => io.write(file, 'x\n')]) {
    assert.throws(call, (err) => {
      assert.equal(err.code, 'ENOENT');
      assert.ok(!showsFolder(err.message, dir), err.message);
      return true;
    });
  }
  assert.deepEqual(fs.readdirSync(real), []);
});

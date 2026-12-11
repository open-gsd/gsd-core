'use strict';
/**
 * Tests for the state IO seam (ADR-1239 Phase C-1, AC4 / #1680).
 * Pins: filesystem (today's behavior) + fail-closed non-filesystem seams +
 * host-backend binding + construction gating.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStateIO } = require('../gsd-core/bin/lib/state-io.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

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
  assert.ok(!message.includes(secret) && !message.includes(dir), `message leaked a path: ${message}`);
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

'use strict';

/**
 * #7472 (ADR-4909 D3): the install plan lists every written file, and the installer's copy
 * step consumes it. Unit rows of the test matrix. The module is loaded inside each test, so a
 * test fails on its own assertion.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { cleanup } = require('./helpers.cjs');
const { RUNTIME_META } = require('./helpers/install-shared.cjs');
const { hostBehaviorsFor } = require('../gsd-core/bin/lib/runtime-name-policy.cjs');

const ROOT = path.join(__dirname, '..');
const RUNTIMES = Object.keys(RUNTIME_META);
const SCOPES = ['global', 'local'];
const PROFILES = ['core', 'standard', 'full'];
const TOKENS = ['<HOME>', '<PROJECT_ROOT>', '<CONFIG_DIR>'];

const load = () => require('../gsd-core/bin/lib/install-file-plan.cjs');
const posix = (p) => p.replace(/\\/g, '/');

function symbolicCtx(runtime, scope, profile = 'full') {
  return {
    runtime,
    scope,
    profile,
    configDir: '<CONFIG_DIR>',
    projectDir: '<PROJECT_ROOT>',
    homeDir: '<HOME>',
    hooksHomeDir: '<HOME>/.kimi',
    packageRoot: ROOT,
  };
}

describe('#7472 createInstallPlan', () => {
  test('neither reads nor writes below symbolic roots, and every dest starts with a token', (t) => {
    const { createInstallPlan } = load();
    const touched = [];
    for (const name of ['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'writeFileSync', 'mkdirSync', 'copyFileSync', 'rmSync']) {
      const real = fs[name];
      t.mock.method(fs, name, (...args) => {
        if (args.some((a) => typeof a === 'string' && TOKENS.some((tok) => a.includes(tok)))) touched.push(name);
        return real.apply(fs, args);
      });
    }
    for (const runtime of RUNTIMES) {
      for (const scope of SCOPES) {
        const { files } = createInstallPlan(symbolicCtx(runtime, scope));
        const deferred = scope === 'local' && hostBehaviorsFor(runtime).localInstallDeferred === true;
        assert.equal(files.length === 0, deferred, `${runtime}/${scope} plans ${files.length} files`);
        for (const f of files) {
          assert.ok(TOKENS.some((tok) => posix(f.dest).startsWith(tok)), `${runtime}/${scope}: ${f.dest}`);
        }
      }
    }
    assert.deepEqual(touched, []);
  });

  test('every entry of every runtime x scope x profile has only defined fields of the declared shape', () => {
    const { createInstallPlan, INSTALL_SECTIONS } = load();
    for (const runtime of RUNTIMES) {
      for (const scope of SCOPES) {
        for (const profile of PROFILES) {
          const { files, cleanupDirs } = createInstallPlan(symbolicCtx(runtime, scope, profile));
          assert.ok(Array.isArray(cleanupDirs));
          for (const f of files) {
            assert.ok(INSTALL_SECTIONS.includes(f.section), `section ${f.section}`);
            assert.ok(['config', 'skills-home', 'hooks-home', 'project', 'user-store'].includes(f.root));
            assert.ok(['copy', 'generate', 'merge'].includes(f.mode));
            assert.equal(f.mode === 'copy', typeof f.source === 'string', f.dest);
            for (const [key, value] of Object.entries(f)) assert.notEqual(value, undefined, `${f.dest}: ${key}`);
          }
        }
      }
    }
  });

  test('is the concatenation of planSection over INSTALL_SECTIONS', () => {
    const { createInstallPlan, planSection, INSTALL_SECTIONS } = load();
    fc.assert(
      fc.property(fc.constantFrom(...RUNTIMES), fc.constantFrom(...SCOPES), fc.constantFrom(...PROFILES), (runtime, scope, profile) => {
        const ctx = symbolicCtx(runtime, scope, profile);
        assert.deepStrictEqual(INSTALL_SECTIONS.flatMap((id) => planSection(id, ctx)), createInstallPlan(ctx).files);
      }),
      { numRuns: 25 },
    );
  });
});

describe('#7472 applyPlannedFiles', () => {
  function sandbox(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7472-')));
    t.after(() => cleanup(dir));
    const root = path.join(dir, 'root');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    const source = path.join(dir, 'source.txt');
    fs.writeFileSync(source, 'x\n');
    return { root, outside, source };
  }
  const entry = (source, dest) => ({ section: 'payload', root: 'config', mode: 'copy', source, dest, transform: 'none' });

  test('writes a destination inside its root', (t) => {
    const { applyPlannedFiles } = load();
    const { root, source } = sandbox(t);
    applyPlannedFiles([entry(source, path.join(root, 'a', 'b.txt'))], { rootDir: root });
    assert.equal(fs.readFileSync(path.join(root, 'a', 'b.txt'), 'utf8'), 'x\n');
  });

  test('refuses a destination outside its root, the root itself, and a NUL byte', (t) => {
    const { applyPlannedFiles } = load();
    const { root, outside, source } = sandbox(t);
    for (const [dest, message] of [
      [path.join(outside, 'f'), /escapes configHome/],
      [root, /escapes configHome/],
      [path.join(root, 'a\0b'), /NUL byte/],
    ]) {
      assert.throws(() => applyPlannedFiles([entry(source, dest)], { rootDir: root }), message);
    }
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test('refuses an untrusted symlink in the path of a checked section, with the section message', (t) => {
    const { applyPlannedFiles } = load();
    const { copyWithPathReplacementSymlinkRefusalMessage } = require('../gsd-core/bin/lib/runtime-artifact-install-plan.cjs');
    const { root, outside, source } = sandbox(t);
    fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => applyPlannedFiles([entry(source, path.join(root, 'linked', 'f'))], {
        rootDir: root,
        symlinkRefusal: copyWithPathReplacementSymlinkRefusalMessage,
      }),
      (err) => err.message === copyWithPathReplacementSymlinkRefusalMessage(path.join(root, 'linked'), root),
    );
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test('skips a source that vanished between plan and copy when the section says so (#3333)', (t) => {
    const { applyPlannedFiles } = load();
    const { root, source } = sandbox(t);
    cleanup(source);
    applyPlannedFiles([entry(source, path.join(root, 'f'))], { rootDir: root, skipVanishedSource: true });
    assert.deepEqual(fs.readdirSync(root), []);
    assert.throws(() => applyPlannedFiles([entry(source, path.join(root, 'f'))], { rootDir: root }), { code: 'ENOENT' });
  });
});

describe('#7472 computePathPrefix', () => {
  test('is a public export and the underscore name is gone', () => {
    const conversion = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
    assert.equal(typeof conversion.computePathPrefix, 'function');
    assert.equal(conversion._computePathPrefix, undefined);
  });
});

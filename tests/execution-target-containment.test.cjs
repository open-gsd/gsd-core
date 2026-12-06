'use strict';

/**
 * #6045 (ADR-4908 section 4, epic #4908): execution targets are compared against `ctx.worktreeRoot`, not the resolved
 * project root. Under section 2.4 the project root is the main checkout when the executor runs in a linked worktree, so a
 * `cd <main-checkout>/...` target counted as inside (#4767). The probe now takes the worktree root as the containment
 * base. A target outside it is a warning (`outside_root`), never a blocker (#3678). The lexical predicate stays (existence
 * is not evidence), and #2401 Finding 3 (an absolute `cd` segment resets the chain) stays.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');
const { runGit, assertSeamExit } = require('./helpers/process-seam.cjs');

const { resolveVerifyCommandTarget } = require('../gsd-core/bin/lib/verify-command-grounding.cjs');
const { evaluateVerifyCommandPaths } = require('../gsd-core/bin/lib/gate-verify-command-paths.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

let ROOT = '';
before(() => {
  ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6045-')));
});
after(() => {
  cleanup(ROOT);
});

/** P is the project root (main checkout); W is the worktree nested inside it. */
function layout(name) {
  const P = path.join(ROOT, name);
  const W = path.join(P, '.claude', 'worktrees', 'wt');
  fs.mkdirSync(path.join(W, 'src'), { recursive: true });
  fs.mkdirSync(path.join(W, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(P, 'scripts'), { recursive: true });
  return { P, W };
}

function writePackageJson(dir, scripts) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fx', scripts }), 'utf8');
}

function probe(command, { P, W }) {
  return resolveVerifyCommandTarget(command, { projectRoot: P, worktreeRoot: W });
}

describe('#6045 execution targets are contained against the worktree root', () => {
  test('U1: a target equal to the worktree root is contained', () => {
    const l = layout('u1');
    const r = probe(`cd ${l.W} && ls`, l);
    assert.equal(r.status, 'ok');
    assert.equal(r.severity, 'none');
    assert.equal(r.reason, null);
  });

  test('U2: a target one segment inside the worktree root is contained', () => {
    const l = layout('u2');
    const r = probe(`cd ${path.join(l.W, 'scripts')} && ls`, l);
    assert.equal(r.severity, 'none');
    assert.equal(r.reason, null);
  });

  test('U3: a target inside the main checkout but outside the worktree warns outside_root', () => {
    const l = layout('u3');
    const target = path.join(l.P, 'scripts');
    const r = probe(`cd ${target} && ls`, l);
    assert.equal(r.status, 'ok');
    assert.equal(r.severity, 'warning');
    assert.equal(r.reason, 'outside_root');
    assert.equal(r.target, target);
  });

  test('U4: a missing directory inside the main checkout but outside the worktree is outside_root, not missing_dir', () => {
    const l = layout('u4');
    const r = probe(`cd ${path.join(l.P, 'never-created')} && npm test`, l);
    assert.equal(r.status, 'ok');
    assert.equal(r.severity, 'warning');
    assert.equal(r.reason, 'outside_root');
  });

  test('U5: a relative target that climbs out of the worktree into the main checkout warns outside_root', () => {
    const l = layout('u5');
    const r = probe('cd ../../../scripts && ls', l);
    assert.equal(r.severity, 'warning');
    assert.equal(r.reason, 'outside_root');
  });

  test('U6: a relative target inside the worktree is contained and is probed in the worktree it runs in', () => {
    const l = layout('u6');
    const r = probe('cd src && ls', l);
    assert.equal(r.severity, 'none');
    assert.equal(r.reason, null);
    assert.equal(r.target, path.join(l.W, 'src'));
  });

  test('U6b: a directory that exists only in the main checkout is not found by a relative cd from the worktree', () => {
    const l = layout('u6b');
    fs.mkdirSync(path.join(l.P, 'main-only'), { recursive: true });
    const r = probe('cd main-only && ls', l);
    assert.equal(r.status, 'broken');
    assert.equal(r.reason, 'missing_dir');
  });

  test('U13: a relative sibling of the worktree root warns outside_root (stricter than the non-linked layout, by design)', () => {
    const l = layout('u13');
    const r = probe('cd ../sibling && ls', l);
    assert.equal(r.severity, 'warning');
    assert.equal(r.reason, 'outside_root');
  });

  test('U14: two spellings of one checkout (symlink alias) behave as the single-root layout, not as a linked worktree', (t) => {
    const real = path.join(ROOT, 'u14-real');
    const alias = path.join(ROOT, 'u14-alias');
    fs.mkdirSync(path.join(real, 'scripts'), { recursive: true });
    try {
      fs.symlinkSync(real, alias, 'dir');
    } catch {
      t.skip('symlinks are not creatable on this platform');
      return;
    }
    const inside = path.join(alias, 'scripts');
    const r = resolveVerifyCommandTarget(`cd ${inside} && ls`, { projectRoot: alias, worktreeRoot: real });
    assert.equal(r.severity, 'none');
    assert.equal(r.reason, null);
    const missing = resolveVerifyCommandTarget(`cd ${path.join(alias, 'nope')} && ls`, { projectRoot: alias, worktreeRoot: real });
    assert.equal(missing.reason, 'missing_dir', 'the single-root verdict, a blocker, is unchanged');
  });

  test('U15: for any relative target, outside_root holds iff it lexically escapes the worktree root', () => {
    const l = layout('u15');
    const seg = fc.constantFrom('..', '.', 'a', 'b', 'src');
    fc.assert(
      fc.property(fc.array(seg, { minLength: 1, maxLength: 5 }), (segs) => {
        const rel = segs.join('/');
        const resolved = path.resolve(l.W, rel);
        const inside = resolved === l.W || resolved.startsWith(l.W + path.sep);
        const r = probe(`cd ${rel} && ls`, l);
        assert.equal(r.reason === 'outside_root', !inside);
        if (!inside) assert.equal(r.severity, 'warning');
      }),
    );
  });

  test('U7: a sibling whose name merely extends the worktree root is outside (boundary, not prefix)', () => {
    const l = layout('u7');
    const sibling = `${l.W}-sibling`;
    fs.mkdirSync(sibling, { recursive: true });
    const r = probe(`cd ${sibling} && ls`, l);
    assert.equal(r.severity, 'warning');
    assert.equal(r.reason, 'outside_root');
  });

  test('U8: a symlink inside the worktree pointing outside is contained (the predicate is lexical)', (t) => {
    const l = layout('u8');
    const link = path.join(l.W, 'link-out');
    try {
      fs.symlinkSync(path.join(l.P, 'scripts'), link, 'dir');
    } catch {
      t.skip('symlinks are not creatable on this platform');
      return;
    }
    const r = probe(`cd ${link} && ls`, l);
    assert.equal(r.severity, 'none');
    assert.equal(r.reason, null);
  });

  test('U9: an absolute segment after a cd chain resets the chain, then is judged against the worktree (#2401 Finding 3)', () => {
    const l = layout('u9');
    const abs = path.join(l.P, 'scripts');
    const r = probe(`cd sub && cd ${abs} && ls`, l);
    assert.equal(r.severity, 'warning');
    assert.equal(r.reason, 'outside_root');
    assert.equal(r.target, abs, 'reset-not-concatenate semantics are preserved');
  });

  test('U10: npm --prefix shares the check', () => {
    const l = layout('u10');
    const abs = path.join(l.P, 'scripts');
    writePackageJson(abs, { lint: 'eslint .' });
    const r = probe(`npm --prefix ${abs} run lint`, l);
    assert.equal(r.severity, 'warning');
    assert.equal(r.reason, 'outside_root');
  });

  test('U11: without a worktreeRoot, or with one equal to the project root, the project root stays the base', () => {
    const l = layout('u11');
    const inside = path.join(l.P, 'scripts');
    for (const options of [{ projectRoot: l.P }, { projectRoot: l.P, worktreeRoot: l.P }]) {
      const r = resolveVerifyCommandTarget(`cd ${inside} && ls`, options);
      assert.equal(r.severity, 'none');
      assert.equal(r.reason, null);
    }
  });

  test('U12: for any absolute target, outside_root holds iff the target is not lexically inside the worktree root, and an escape is never a blocker', () => {
    const l = layout('u12');
    const segment = fc.stringMatching(/^[a-z]{1,6}$/);
    fc.assert(
      fc.property(fc.constantFrom(l.W, l.P, `${l.W}-x`, path.dirname(l.P)), fc.array(segment, { maxLength: 3 }), (base, rest) => {
        const target = path.join(base, ...rest);
        const r = probe(`cd ${target} && ls`, l);
        const inside = target === l.W || target.startsWith(l.W + path.sep);
        if (inside) assert.notEqual(r.reason, 'outside_root');
        else {
          assert.equal(r.reason, 'outside_root');
          assert.equal(r.severity, 'warning');
        }
      }),
    );
  });
});

describe('#6045 the gate takes the worktree root from the resolved context', () => {
  const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const gitIn = (cwd, ...args) => {
    const r = runGit(['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV });
    assertSeamExit(assert, r);
    return r;
  };

  function linkedWorktree() {
    const main = fs.realpathSync(createTempProject('gsd-6045-linked-'));
    gitIn(main, 'init', '-q');
    fs.mkdirSync(path.join(main, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(main, 'scripts', 'README.md'), 'x\n');
    gitIn(main, 'add', '-A');
    gitIn(main, 'commit', '-q', '-m', 'init');
    const wt = path.join(path.dirname(main), `${path.basename(main)}-wt`);
    gitIn(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
    const phaseDir = path.join(main, '.planning', 'phases', '01-x');
    fs.mkdirSync(phaseDir, { recursive: true });
    return { main, wt, phaseDir };
  }

  function writePlan(phaseDir, command) {
    fs.writeFileSync(
      path.join(phaseDir, '01-01-PLAN.md'),
      ['# Plan', '', '<task type="auto">', '  <name>t</name>', '  <files></files>', '  <action>a</action>', `  <verify><automated>${command}</automated></verify>`, '  <done>d</done>', '</task>', ''].join('\n'),
    );
  }

  test('G1: a verify command that cds into the main checkout from a linked worktree warns and does not block', () => {
    const { main, wt, phaseDir } = linkedWorktree();
    try {
      const ctx = resolveProjectContext(wt);
      // Windows spells a temp directory two ways (8.3 short name and long name): compare physical paths, and build the
      // targets from the context so they use the spelling git reports.
      assert.equal(fs.realpathSync.native(ctx.worktreeRoot), fs.realpathSync.native(wt));
      assert.equal(fs.realpathSync.native(ctx.projectRoot), fs.realpathSync.native(main));
      writePlan(phaseDir, `cd ${path.join(ctx.projectRoot, 'scripts')} && ls`);
      const verdict = evaluateVerifyCommandPaths({ ctx, args: ['--dir', path.join('.planning', 'phases', '01-x')] });
      assert.equal(verdict.block, false);
      assert.equal(verdict.payload.counts.blocker, 0);
      assert.equal(verdict.payload.counts.warning, 1);
      assert.equal(verdict.payload.commands[0].reason, 'outside_root');
    } finally {
      cleanup(wt);
      cleanup(main);
    }
  });

  test('G2: a verify command that cds into the worktree itself is clean', () => {
    const { main, wt, phaseDir } = linkedWorktree();
    try {
      const ctx = resolveProjectContext(wt);
      writePlan(phaseDir, `cd ${path.join(ctx.worktreeRoot, 'scripts')} && ls`);
      const verdict = evaluateVerifyCommandPaths({ ctx, args: ['--dir', path.join('.planning', 'phases', '01-x')] });
      assert.equal(verdict.payload.counts.warning, 0);
      assert.equal(verdict.payload.counts.blocker, 0);
    } finally {
      cleanup(wt);
      cleanup(main);
    }
  });
});

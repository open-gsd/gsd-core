'use strict';

/**
 * Platform-sensitive tests split out of tests/state.test.cjs (#5074).
 *
 * scripts/gen-platform-conformance-tier.cjs selects whole files for the real-OS
 * (Windows/macOS) conformance tier. The tests below carry the platform signal, so
 * they live here; tests/state.test.cjs stays signal-free and runs on Linux only.
 * Linux lanes run both files. Add a new platform-sensitive test HERE, not in the
 * base file — the generator fails if a split base regains a platform signal.
 *
 * Moved tests and why each needs a real OS:
 * - "(h) a SYMLINKED project path still resolves — repo pinning compares identity,
 *   not spelling" — creates a real symlink via fs.symlinkSync and asserts
 *   readStateHeadFreshness treats the symlinked path as the same repo; symlink
 *   creation/semantics differ under unprivileged Windows (symlink-keyword).
 * - "<flag> naming a FIFO is refused without blocking" (#4926, one per text-file
 *   flag) — creates a real FIFO with `mkfifo`; there is no FIFO on Windows
 *   (process-platform).
 * - "<flag> naming /dev/zero is refused without reading it" (#4926, one per
 *   text-file flag) — reads a real POSIX character device; Windows has none
 *   (process-platform).
 * - "fails without blocking" (#7456, a FIFO at STATE.md) — creates a real FIFO
 *   with `mkfifo` for the verifying executor's read (process-platform).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

describe('readStateHeadFreshness — property invariants (#2573)', () => {
  const { runGit } = require('./helpers/process-seam.cjs');
  const { after } = require('node:test');
  const { cleanup } = require('./helpers.cjs');
  const { readStateHeadFreshness } = require('../gsd-core/bin/lib/state.cjs');

  const propDirs = [];
  after(() => { while (propDirs.length) cleanup(propDirs.pop()); });

  test('(h) a SYMLINKED project path still resolves — repo pinning compares identity, not spelling', (t) => {
    // Guard against over-tightening (g). `git rev-parse --show-toplevel` reports
    // the REAL path while the project root arrives as the caller spelled it, and
    // those differ routinely: macOS temp dirs (/var/folders → /private/var/folders),
    // any symlinked checkout, Windows casing. A raw string compare would report a
    // perfectly normal project as unknown — the inverse of the bug (g) fixes, and
    // exactly what broke the macOS and Windows CI shards.
    const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2573-symreal-'));
    propDirs.push(realDir);
    const g = (argv) => runGit(argv, { cwd: realDir }).stdout;
    g(['init', '-q']); g(['config', 'user.email', 't@t.com']); g(['config', 'user.name', 'T']);
    g(['config', 'commit.gpgsign', 'false']);
    fs.mkdirSync(path.join(realDir, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(realDir, 'a.txt'), 'a\n');
    g(['add', '-A']); g(['commit', '-q', '-m', 'base']);
    const head = g(['rev-parse', 'HEAD']).trim();

    const linkDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2573-symlink-')), 'proj');
    propDirs.push(path.dirname(linkDir));
    try {
      fs.symlinkSync(realDir, linkDir, 'dir');
    } catch {
      t.skip('symlink creation unavailable (e.g. unprivileged Windows) — nothing to assert');
      return;
    }

    const r = readStateHeadFreshness(resolveProjectContext(linkDir), head);
    assert.strictEqual(r.commit_stale, false,
      'a symlinked project path is the SAME repo — it must resolve, not degrade to unknown');
    assert.strictEqual(r.commits_behind, 0);
  });
});

describe('#4926 text-file inputs: any readable file is accepted; every refusal exits non-zero', () => {
  const { beforeEach, afterEach } = require('node:test');
  const { runGsdTools, cleanup } = require('./helpers.cjs');
  const { createFixture } = require('./fixtures/index.cjs');
  const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');
  // A single `mkfifo` call creates the FIFO fixture.
  const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');

  let tmpDir;
  let outsideDir;
  const stateBody = `# Project State

## Decisions
None yet.

## Blockers
None

## Roadmap Evolution
None
`;
  const statePath = () => path.join(tmpDir, '.planning', 'STATE.md');

  beforeEach(() => {
    tmpDir = createFixture();
    fs.writeFileSync(statePath(), stateBody);
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-4926-outside-'));
  });

  afterEach(() => {
    cleanup(outsideDir);
    cleanup(tmpDir);
  });

  const flags = [
    { name: 'add-decision --summary-file', argv: (f) => ['state', 'add-decision', '--phase', '3', '--summary-file', f], flag: '--summary-file' },
    { name: 'add-decision --rationale-file', argv: (f) => ['state', 'add-decision', '--phase', '3', '--summary', 'Chosen', '--rationale-file', f], flag: '--rationale-file' },
    { name: 'add-blocker --text-file', argv: (f) => ['state', 'add-blocker', '--text-file', f], flag: '--text-file' },
    { name: 'add-roadmap-evolution --note-file', argv: (f) => ['state', 'add-roadmap-evolution', '--phase', '3', '--note-file', f], flag: '--note-file' },
  ];

  const assertRefused = (result, flag, why) => {
    assert.strictEqual(result.exitCode, 1, `refusal must exit non-zero; stdout: ${result.output}`);
    const envelope = JSON.parse(result.error);
    assert.strictEqual(envelope.reason, ERROR_REASON.USAGE);
    assert.ok(envelope.message.startsWith(`${flag} could not be read`), `refusal must name the flag; got: ${envelope.message}`);
    assert.ok(envelope.message.endsWith(`(${why})`), `refusal must say why; got: ${envelope.message}`);
    assert.strictEqual(fs.readFileSync(statePath(), 'utf-8'), stateBody, 'STATE.md must be byte-identical after a refusal');
  };

  for (const f of flags) {
    // Without the regular-file check, opening a FIFO with no writer blocks
    // forever and runGsdTools throws on the subprocess timeout.
    test(`${f.name} naming a FIFO is refused without blocking`, (t) => {
      if (process.platform === 'win32') {
        t.skip('no FIFOs on Windows');
        return;
      }
      const fifo = path.join(outsideDir, 'entry.fifo');
      // Asserts when mkfifo fails, so on POSIX this row never passes without a FIFO.
      // runHook with an explicit interpreter runs `mkfifo <target>`: the seam has no generic runner.
      assertSeamExit(assert, runHook(fifo, [], { interpreter: 'mkfifo' }), 0, 'mkfifo');

      assertRefused(runGsdTools([...f.argv(fifo), '--json-errors'], tmpDir), f.flag, 'not a regular file');
    });

    // /dev/zero never reaches EOF: an unbounded read exhausts memory.
    test(`${f.name} naming /dev/zero is refused without reading it`, (t) => {
      if (process.platform === 'win32') {
        t.skip('no /dev/zero on Windows');
        return;
      }

      assertRefused(runGsdTools([...f.argv('/dev/zero'), '--json-errors'], tmpDir), f.flag, 'not a regular file');
    });
  }
});

// #7266: an unreadable phases directory is an incomplete scope. The other rows are in
// tests/state.test.cjs; this one needs a real POSIX mode bit.
describe('#7266: stored progress.percent with an unreadable phases directory', () => {
  const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
  const frontmatterLib = require('../gsd-core/bin/lib/frontmatter.cjs');
  const cannotDenyRead = process.platform === 'win32' || (process.getuid && process.getuid() === 0);

  for (const [writer, args] of [
    ['record-session', ['state', 'record-session', '--stopped-at', 'probe', '--session', 'fixture']],
    ['sync', ['state', 'sync']],
  ]) {
    test(`${writer} keeps the percent with an unreadable phases directory`, { skip: cannotDenyRead }, (t) => {
      const cwd = createTempProject('gsd-7266-unreadable-');
      const phasesDir = path.join(cwd, '.planning', 'phases');
      const statePath = path.join(cwd, '.planning', 'STATE.md');
      fs.mkdirSync(phasesDir, { recursive: true });
      // One hook, so the mode is restored before the tree is removed.
      t.after(() => {
        fs.chmodSync(phasesDir, 0o755);
        cleanup(cwd);
      });
      fs.writeFileSync(statePath, [
        '---', 'milestone: v1.0', 'status: planning', 'progress:',
        '  total_phases: 18', '  completed_phases: 11', '  total_plans: 150', '  completed_plans: 150',
        '  percent: 61', '---', '', '# Project State', '', '**Status:** Planning', '',
        '## Session', '', '**Last session:** x', '**Stopped at:** y', '',
      ].join('\n'));
      fs.chmodSync(phasesDir, 0o000);

      const result = runGsdTools(args, cwd);
      assert.ok(result.success, `${writer} failed: ${result.error}`);
      const { progress } = frontmatterLib.extractFrontmatter(fs.readFileSync(statePath, 'utf-8'));
      assert.strictEqual(Number(progress.percent), 61);
    });
  }

  // #7455: an unreadable phase folder is not a folder without a plan.
  for (const args of [['state', 'add-decision', '--summary', 'x'], ['state', 'sync']]) {
    test(`${args[1]} keeps the percent with an unreadable phase folder`, { skip: cannotDenyRead }, (t) => {
      const cwd = createTempProject('gsd-7455-unreadable-');
      const planning = path.join(cwd, '.planning');
      const locked = path.join(planning, 'phases', '01-a');
      const write = (file, text) => {
        fs.mkdirSync(path.dirname(path.join(planning, file)), { recursive: true });
        fs.writeFileSync(path.join(planning, file), text);
      };
      t.after(() => {
        fs.chmodSync(locked, 0o755);
        cleanup(cwd);
      });
      write('ROADMAP.md', '# Roadmap\n\n## v1.0 Current\n\n### Phase 1: a\n\n### Phase 2: b\n\n### Phase 3: c\n');
      write('phases/01-a/01-01-PLAN.md', '# Plan\n');
      write('phases/01-a/01-01-SUMMARY.md', '# Summary\n');
      write('phases/01-a/01-VERIFICATION.md', '---\nstatus: passed\n---\n');
      write('phases/02-b/02-01-PLAN.md', '# Plan\n');
      write('phases/02-b/02-02-PLAN.md', '# Plan\n');
      write('phases/02-b/02-01-SUMMARY.md', '# Summary\n');
      write('STATE.md', [
        '---', 'milestone: v1.0', 'status: planning', 'progress:',
        '  total_phases: 3', '  completed_phases: 2', '  total_plans: 12', '  completed_plans: 10',
        '  percent: 67', '---', '', '# Project State', '', '**Status:** Planning', 'Progress: 67%', '',
        '### Decisions', '', 'None yet.', '',
      ].join('\n'));
      fs.chmodSync(locked, 0o000);

      const result = runGsdTools(args, cwd);
      assert.ok(result.success, result.error);
      const { progress } = frontmatterLib.extractFrontmatter(fs.readFileSync(path.join(planning, 'STATE.md'), 'utf-8'));
      assert.strictEqual(Number(progress.percent), 67);
      assert.strictEqual(Number(progress.completed_plans), 10);
    });
  }

  test('phase complete warns once about a phase folder that cannot be listed', { skip: cannotDenyRead }, (t) => {
    const cwd = createTempProject('gsd-7455-unreadable-warn-');
    const planning = path.join(cwd, '.planning');
    const locked = path.join(planning, 'phases', '01-a');
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(path.join(planning, file)), { recursive: true });
      fs.writeFileSync(path.join(planning, file), text);
    };
    t.after(() => {
      fs.chmodSync(locked, 0o755);
      cleanup(cwd);
    });
    write('ROADMAP.md', '# Roadmap\n\n## v1.0 Current\n\n### Phase 1: a\n\n### Phase 2: b\n');
    write('phases/01-a/01-01-PLAN.md', '# Plan\n');
    write('phases/02-b/02-01-PLAN.md', '# Plan\n');
    write('phases/02-b/02-01-SUMMARY.md', '# Summary\n');
    write('phases/02-b/02-VERIFICATION.md', '---\nstatus: passed\n---\n');
    write('STATE.md', ['---', 'milestone: v1.0', 'status: executing', '---', '', '# Project State', '', 'Phase: 2', 'Status: Executing', ''].join('\n'));
    fs.chmodSync(locked, 0o000);

    const result = runGsdTools(['phase', 'complete', '2'], cwd);
    assert.ok(result.success, result.error);
    const named = JSON.parse(result.output).warnings.filter((w) => w.includes('01-a'));
    assert.strictEqual(named.length, 1, JSON.stringify(named));
  });
});

// ─── #7456 (ADR-4629 §8.6): the verifying executor's read ───────────────────

describe('applyStateWriteIntent — a FIFO at STATE.md', () => {
  const { afterEach } = require('node:test');
  const { cleanup, createTempProject } = require('./helpers.cjs');
  const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');
  const { applyStateWriteIntent } = require('../gsd-core/bin/lib/state.cjs');
  const { createStateWriteIntent, openStateTransaction } = require('../gsd-core/bin/lib/state-transition.cjs');

  let dir;
  afterEach(() => cleanup(dir));

  test('fails without blocking', { skip: process.platform === 'win32' ? 'POSIX-only: mkfifo' : false }, () => {
    dir = createTempProject('gsd-7456-fifo-');
    const statePath = path.join(dir, '.planning', 'STATE.md');
    const intent = createStateWriteIntent(openStateTransaction({ snapshot: {} }), {
      subject: { kind: 'phase', ref: '5' },
    });
    assertSeamExit(assert, runHook(statePath, [], { interpreter: 'mkfifo' }), 0, 'mkfifo');
    assert.throws(
      () => applyStateWriteIntent(statePath, intent, [], resolveProjectContext(dir)),
      { code: 'ENXIO' },
    );
  });
});

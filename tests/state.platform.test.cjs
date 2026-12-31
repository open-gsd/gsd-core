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
 * - frontmatter set/merge on a STATE.md that is a symlink or a FIFO, and on state.md
 *   (#5120) — a real symlink, a real FIFO, and a name that is STATE.md only on a
 *   case-insensitive filesystem (symlink-keyword, process-platform, case-sensitivity).
 * - "fails without blocking" (#7456, a FIFO at STATE.md) — creates a real FIFO
 *   with `mkfifo` for the verifying executor's read (process-platform).
 * - "#7460: a symlinked phase folder" — a real directory link (symlink-keyword).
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

// #5120: set and merge take the STATE.md lock and refuse a STATE.md that is no regular file.
describe('#5120 frontmatter set/merge refuse a STATE.md that is not a regular file', () => {
  const { runGsdTools, cleanup } = require('./helpers.cjs');
  const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');
  const DOC = '---\nstatus: planning\n---\n\n# Project State\n';
  const commands = {
    set: (file) => ['frontmatter', 'set', file, '--field', 'status', '--value', 'executing'],
    merge: (file) => ['frontmatter', 'merge', file, '--data', '{"status":"executing"}'],
  };
  function tmp(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-fm-state-nonregular-'));
    t.after(() => cleanup(dir));
    return dir;
  }

  for (const [cmd, argsFor] of Object.entries(commands)) {
    test(`${cmd} on state.md takes no STATE.md lock: the match is the exact, case-sensitive basename`, (t) => {
      const stateMod = require('../gsd-core/bin/lib/state.cjs');
      const dir = tmp(t);
      fs.writeFileSync(path.join(dir, 'state.md'), DOC);
      let iterations = 0;
      stateMod._setStateLockTestHooks({ onLoopIteration: () => { iterations++; } });
      t.after(() => stateMod._resetStateLockTestHooks());
      const result = runGsdTools(argsFor(path.join(dir, 'state.md')), dir);
      assert.ok(result.success, `command failed: ${result.error}`);
      assert.strictEqual(iterations, 0, 'no STATE.md lock was attempted');
      assert.match(fs.readFileSync(path.join(dir, 'state.md'), 'utf-8'), /^status: executing$/m);
    });

    test(`${cmd} refuses a STATE.md that is a symlink, leaves the link and its target, and releases the lock`, (t) => {
      const dir = tmp(t);
      fs.writeFileSync(path.join(dir, 'REAL.md'), DOC);
      const state = path.join(dir, 'STATE.md');
      try { fs.symlinkSync(path.join(dir, 'REAL.md'), state); } catch (err) {
        // fs.symlinkSync needs a privilege on Windows; anywhere else a failure fails the row.
        if (process.platform === 'win32' && err.code === 'EPERM') { assert.strictEqual(process.platform, 'win32'); t.skip('no symlink privilege'); return; }
        throw err;
      }
      const result = runGsdTools(argsFor(state), dir);
      assert.strictEqual(result.success, false, 'the command refuses');
      assert.match(result.error, /is not a regular file/);
      assert.ok(fs.lstatSync(state).isSymbolicLink(), 'the link is left in place');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'REAL.md'), 'utf-8'), DOC, 'the target is unchanged');
      assert.strictEqual(fs.existsSync(`${state}.lock`), false, 'the lock is released');
    });

    test(`${cmd} refuses a STATE.md that is a FIFO without blocking, and releases the lock`, (t) => {
      if (process.platform === 'win32') { t.skip('no FIFOs on Windows'); return; }
      const dir = tmp(t);
      const state = path.join(dir, 'STATE.md');
      assertSeamExit(assert, runHook(state, [], { interpreter: 'mkfifo' }), 0, 'mkfifo');
      const result = runGsdTools(argsFor(state), dir);
      assert.strictEqual(result.success, false, 'the command refuses');
      assert.match(result.error, /is not a regular file/);
      assert.ok(fs.lstatSync(state).isFIFO(), 'the FIFO is left in place');
      assert.strictEqual(fs.existsSync(`${state}.lock`), false, 'the lock is released');
    });
  }
});

// #5120: a lock path that is no regular file is never opened: reading a FIFO would block past the
// lock budget, and with it the MCP server.
describe('#5120 a STATE.md.lock that is no regular file reaches the lock budget and fails', () => {
  const { cleanup } = require('./helpers.cjs');
  const { runHook, runNode, assertSeamExit } = require('./helpers/process-seam.cjs');
  // A fake clock drives the 30-second budget; a child process, so a blocking read cannot hang the file.
  const ACQUIRE = `const { acquireStateLock } = require(${JSON.stringify(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'state.cjs'))});
const { makeFakeClock } = require(${JSON.stringify(path.join(__dirname, 'helpers', 'clock.cjs'))});
try { acquireStateLock(process.argv[1], makeFakeClock(Date.now())); process.stdout.write('acquired'); }
catch (err) { process.stdout.write(err.lockBudgetExceeded === true ? 'budget' : String(err.code)); }`;

  for (const [kind, make] of [
    ['FIFO', (lock) => assertSeamExit(assert, runHook(lock, [], { interpreter: 'mkfifo' }), 0, 'mkfifo')],
    ['directory', (lock) => fs.mkdirSync(lock)],
  ]) {
    test(`a ${kind} at the lock path is neither read nor stolen`, (t) => {
      if (kind === 'FIFO' && process.platform === 'win32') { t.skip('no FIFOs on Windows'); return; }
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5120-lockkind-'));
      t.after(() => cleanup(dir));
      const state = path.join(dir, 'STATE.md');
      make(`${state}.lock`);
      const result = runNode(['-e', ACQUIRE, state], { cwd: dir });
      assert.equal(result.stdout, 'budget', result.stderr);
      const st = fs.lstatSync(`${state}.lock`);
      assert.ok(kind === 'FIFO' ? st.isFIFO() : st.isDirectory(), `the ${kind} is left in place`);
    });
  }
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

describe('#7458: the section commands on a STATE.md that is a device', () => {
  const { runGsdToolsCaptured, createTempProject, cleanup } = require('./helpers.cjs');
  const commands = [
    ['add-blocker', '--text', 't'],
    ['add-decision', '--summary', 's'],
    ['add-roadmap-evolution', '--note', 'n'],
    ['resolve-blocker', '--text', 't'],
    ['record-metric', '--phase', '2', '--plan', '1', '--duration', '5min'],
    ['record-session', '--stopped-at', 'x'],
  ];
  for (const args of commands) {
    test(`${args[0]} on a link to /dev/zero exits 1 at once`, { skip: process.platform === 'win32' ? 'POSIX-only: /dev/zero' : false }, (t) => {
      const dir = createTempProject('gsd-7458-device-');
      t.after(() => cleanup(dir));
      fs.symlinkSync('/dev/zero', path.join(dir, '.planning', 'STATE.md'));
      const result = runGsdToolsCaptured(['state', ...args], dir);
      assert.strictEqual(result.exitCode, 1, result.stderr);
      assert.match(result.stderr, /ENXIO/);
    });
  }
});

describe('#7460: a symlinked phase folder', () => {
  const { runGsdToolsCaptured, createTempProject, cleanup } = require('./helpers.cjs');

  test('#7460: advance-plan answers `no_plans` and writes nothing', (t) => {
    const dir = createTempProject('gsd-7460-link-');
    t.after(() => cleanup(dir));
    const planning = path.join(dir, '.planning');
    const state = '# Project State\n\n## Current Position\n\nPhase: 1\nPlan: 1 of 1\nStatus: In progress\n';
    fs.writeFileSync(path.join(planning, 'STATE.md'), state);
    fs.mkdirSync(path.join(planning, 'elsewhere'));
    fs.writeFileSync(path.join(planning, 'elsewhere', '01-01-PLAN.md'), '# p\n');
    fs.mkdirSync(path.join(planning, 'phases'), { recursive: true });
    fs.symlinkSync(path.join(planning, 'elsewhere'), path.join(planning, 'phases', '01-one'), 'junction');
    const result = runGsdToolsCaptured(['state', 'advance-plan'], dir);
    assert.strictEqual(result.exitCode, 0, result.stderr);
    assert.strictEqual(JSON.parse(result.stdout).reason, 'no_plans');
    assert.strictEqual(fs.readFileSync(path.join(planning, 'STATE.md'), 'utf8'), state);
  });
});

// allow-test-rule: source-text-is-the-product (see #7304)
// The workflow .md IS the product: its bash fences are run by the agent host as written, so these
// cases run them in real bash, zsh, node and git. Each part around an `Agent()` call is a shell of its
// own, because no shell variable survives that call; only the agents are stubbed, as file writes
// between the shells.

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { createSkipUnless, platformSkip } = require('./helpers/bash-probe.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { createTempGitProject, cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { stepRegion } = require('./helpers/workflow-step.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOWS = path.join(ROOT, 'gsd-core', 'workflows');
const BASH_SKIP = posixBashSkip();
const ZSH_SKIP = BASH_SKIP || (process.platform !== 'darwin'
  ? platformSkip('zsh behavior tests run on the macOS lane')
  : createSkipUnless()('zsh'));
const ENV = isolatedEnv({ home: os.tmpdir(), override: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull } });
const MAX_ITERATIONS = 3;

/** Every ```bash fence of `text`, in order. */
function bashFences(text) {
  const out = [];
  let open = null;
  for (const line of splitLines(text)) {
    if (open === null) { if (line.trim() === '```bash') open = []; continue; }
    if (line.trim() === '```') { out.push(open.join('\n')); open = null; continue; }
    open.push(line);
  }
  return out;
}

/** The shipped fences, cut where the workflow hands over to an agent. */
function shippedParts() {
  const src = fs.readFileSync(path.join(WORKFLOWS, 'code-review-fix.md'), 'utf8');
  const step = (name) => bashFences(stepRegion(src, name));
  const loop = step('auto_iteration_loop')[0];
  const lines = splitLines(loop);
  const whileAt = lines.findIndex((l) => l.trim().startsWith('while ['));
  const doneAt = lines.findIndex((l) => l === '  done');
  assert.ok(whileAt > 0 && doneAt > whileAt, 'the loop fence has a while … done');
  // The entry part starts inside the AUTO_MODE `if`, which the fence's last `fi` closes; `shell()` sets GSD_WS.
  const autoAt = lines.findIndex((l) => l.startsWith('if [ "$AUTO_MODE"'));
  assert.ok(autoAt >= 0 && autoAt < whileAt, 'the loop fence opens the AUTO_MODE if before the while');
  const body = lines.slice(whileAt + 1, doneAt).join('\n');
  // The loop hands over at a `DISPATCH <agent>` line; the `Agent()` call itself stands under the fence.
  const callOf = (role) => {
    const handOver = `echo "DISPATCH ${role}" >&2; exit 70`;
    const start = body.indexOf(handOver);
    assert.ok(start >= 0, `the loop dispatches ${role}`);
    return { start, end: start + handOver.length };
  };
  const reviewer = callOf('gsd-code-reviewer');
  const fixer = callOf('gsd-code-fixer');
  const spawn = step('spawn_fixer');
  return {
    spawn: spawn[0],
    afterSpawn: spawn.slice(1, 3).join('\n'), // the two fences between the spawn and the failure handling
    loopEntry: lines.slice(autoAt + 1, whileAt).join('\n'),
    beforeReviewer: body.slice(0, reviewer.start),
    beforeFixer: body.slice(reviewer.end, fixer.start),
    afterFixer: body.slice(fixer.end),
    loopTail: lines.slice(doneAt + 1, lines.lastIndexOf('fi')).join('\n'),
    commit: step('commit_fix_report')[0],
    disposition: bashFences(fs.readFileSync(path.join(WORKFLOWS, 'execute-phase', 'steps', 'code-review-disposition.md'), 'utf8')).join('\n'),
    cleanup: step('cleanup_iteration_backups'),
    present: step('present_results').join('\n'),
  };
}

const report = (marker, { inScope = 1, status = 'all_fixed' } = {}) => [
  '---', `status: ${status}`, `findings_in_scope: ${inScope}`, `fixed: ${inScope}`, 'skipped: 0', 'iteration: 1', '---', '',
  '## Fixed Issues', '', '### CR-01: Boom', '', `**Applied fix:** ${marker}`, '',
].join('\n');
const review = (status, pass) => [
  '---', `status: ${status}`, 'depth: standard', '---', '', '## Critical Issues', '',
  ...(status === 'clean' ? [] : ['### CR-01: Boom', '', '**File:** `a.js:1`', `**Issue:** pass ${pass}`, '']),
].join('\n');

const STEM = '01-REVIEW-FIX';

/**
 * A committed phase with REVIEW.md, with `earlier` as the fix report an earlier run committed, and with `backup` as
 * the `.iter2.md` an earlier degraded run retained.
 */
function phase(t, { earlier = null, backup = null } = {}) {
  const dir = createTempGitProject('gsd-7304-');
  t.after(() => cleanup(dir));
  const rel = '.planning/phases/01-with space';
  const abs = path.join(dir, rel);
  fs.mkdirSync(abs, { recursive: true });
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{"commit_docs": true}\n');
  fs.writeFileSync(path.join(abs, '01-REVIEW.md'), review('issues_found', 1));
  if (earlier !== null) fs.writeFileSync(path.join(abs, `${STEM}.md`), earlier);
  if (backup !== null) fs.writeFileSync(path.join(abs, `${STEM}.iter2.md`), backup);
  const git = (...a) => gitOrThrow(a, { cwd: dir, env: ENV });
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  const file = (name) => path.join(abs, name);
  const read = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : null);
  const write = (name, text) => fs.writeFileSync(file(name), text);
  const fixFiles = () => fs.readdirSync(abs).filter((n) => n.startsWith(STEM)).sort();
  // The ledger is the disposition step's own artifact; this run does not commit it.
  const dirty = () => splitLines(String(git('status', '--porcelain'))).filter((l) => l && !l.includes('DISPOSITION'));
  return { dir, rel, file, read, write, fixFiles, dirty, git };
}

/** One workflow shell: only what the workflow text carries from step to step is set again. */
function shell(p, interpreter, lines, { auto, vars = {} }) {
  const values = {
    PHASE_DIR: p.rel, PADDED_PHASE: '01', PHASE_NUMBER: '01', PHASE_ARG: '1', FIX_SCOPE: 'critical_warning',
    REVIEW_PATH: `${p.rel}/01-REVIEW.md`, FIX_REPORT_PATH: `${p.rel}/${STEM}.md`, REVIEW_DEPTH: 'standard',
    AUTO_MODE: String(auto), COMMIT_DOCS: 'true', GSD_WS: '', ...vars,
  };
  const script = [
    `cd ${JSON.stringify(p.dir)}`,
    `export RUNTIME_DIR=${JSON.stringify(ROOT)}`,
    `gsd_run() { ${JSON.stringify(process.execPath)} ${JSON.stringify(TOOLS_PATH)} "$@"; }`,
    ...Object.entries(values).map(([k, v]) => `${k}=${JSON.stringify(v)}`),
    ...lines,
  ].join('\n');
  return requireExited(runHook('-c', [script], { interpreter, env: ENV, timeoutMs: SEAM_DEFAULT_TIMEOUT_MS }), 'workflow shell');
}

/**
 * The fix run as the orchestrator drives it. `fixer(pass)` returns the report that pass writes, or null for none;
 * `reviewer(pass)` the status the re-review writes; `fixerStubs` are shell lines set in front of the loop's fixer part.
 */
function fixRun(p, { auto = true, fixer, reviewer = () => 'issues_found', interpreter = 'bash', fixerStubs = [] }) {
  const parts = shippedParts();
  const seen = { fixer: [], reviewer: [], loop: '', tail: '' };
  const sh = (lines, vars) => shell(p, interpreter, lines, { auto, vars });
  const dispatchFixer = (pass) => {
    seen.fixer.push(pass);
    const text = fixer(pass);
    if (text !== null) p.write(`${STEM}.md`, text);
  };

  seen.spawn = sh([parts.spawn]);
  if (seen.spawn.exitCode !== 0) return seen;
  dispatchFixer(1);
  sh([parts.afterSpawn]);

  if (auto) {
    const entry = sh([parts.loopEntry, 'echo "@@NO_SCOPE=${NO_SCOPE_LEFT}@@"']);
    seen.loop += entry.stdout;
    let noScope = entry.stdout.includes('@@NO_SCOPE=true@@');
    let iteration = 1;
    const part = (lines, given) => {
      const r = sh(['NO_SCOPE_LEFT=false', 'for _once in 1; do', ...lines, 'echo "@@CONT@@"', 'done',
        'echo "@@STATE=${NO_SCOPE_LEFT}@@"'], { ITERATION: String(given), MAX_ITERATIONS: String(MAX_ITERATIONS) });
      seen.loop += r.stdout;
      if (r.exitCode !== 0) seen.halted = r;
      if (r.stdout.includes('@@STATE=true@@')) noScope = true;
      return r.stdout.includes('@@CONT@@');
    };
    while (!noScope && iteration < MAX_ITERATIONS) {
      if (!part([parts.beforeReviewer], iteration)) break;
      iteration += 1;
      seen.reviewer.push(iteration);
      p.write('01-REVIEW.md', review(reviewer(iteration), iteration));
      if (!part([...fixerStubs, parts.beforeFixer], iteration)) break;
      dispatchFixer(iteration);
      if (!part([parts.afterFixer], iteration)) break;
    }
    // A loop fence that exits non-zero stops the whole run: nothing after it happens.
    if (seen.halted) return seen;
    seen.tail = sh([parts.loopTail], {
      ITERATION: String(iteration), MAX_ITERATIONS: String(MAX_ITERATIONS), NO_SCOPE_LEFT: String(noScope),
    }).stdout;
  }

  sh([parts.commit]);
  sh([parts.disposition]);
  for (const fence of parts.cleanup) sh([fence]);
  seen.summary = sh([parts.present]);
  return seen;
}

/** `{ id: disposition }` of the ledger's table rows. */
function ledger(p) {
  const rows = {};
  for (const line of splitLines(p.read('01-REVIEW-DISPOSITION.md') || '')) {
    const cells = line.split('|').map((c) => c.trim());
    if (/^(?:CR|BL|WR|IN)-\d+$/.test(cells[1] || '')) rows[cells[1]] = cells[3];
  }
  return rows;
}

describe('#7304 — a fix report of an earlier pass is not taken for the current one', () => {
  for (const [interpreter, skip] of [['bash', BASH_SKIP], ['zsh', ZSH_SKIP]]) {
    test(`a later --auto pass that writes no report stops the loop and claims nothing (real ${interpreter}, git, node)`, { skip }, (t) => {
      const p = phase(t);
      const run = fixRun(p, { interpreter, fixer: (pass) => (pass === 1 ? report('first') : null) });
      assert.deepStrictEqual(run.fixer, [1, 2], 'no third pass');
      assert.ok(run.loop.includes('Iteration 2 fixer failed to produce fix report'), run.loop);
      assert.strictEqual(p.read(`${STEM}.md`), null, 'no report stands for the failed pass');
      assert.strictEqual(p.read(`${STEM}.iter2.md`), report('first'), 'the first report is kept as a backup');
      assert.strictEqual(run.summary.exitCode, 1);
      assert.ok(!run.summary.stdout.includes('All issues resolved'), run.summary.stdout);
      assert.ok(run.summary.stdout.includes(`${STEM}.iter2.md`), 'the latest saved report is named');
      // The re-review lists CR-01 again, after the report that called it fixed.
      assert.deepStrictEqual(ledger(p), { 'CR-01': 'open' }, 'a backup does not decide a finding the review lists');
      assert.deepStrictEqual(p.dirty(), []);
    });

    for (const auto of [false, true]) {
      test(`pass 1 writes no report over an earlier run's one${auto ? ', --auto' : ''} (real ${interpreter}, git, node)`, { skip }, (t) => {
        const earlier = report('earlier run');
        const p = phase(t, { earlier, backup: report('earlier degraded run') });
        const run = fixRun(p, { auto, interpreter, fixer: () => null });
        assert.deepStrictEqual(run.reviewer, [], 'the loop does not start');
        if (auto) assert.ok(run.loop.includes('Iteration 1 fixer failed to produce fix report'), run.loop);
        assert.strictEqual(run.summary.exitCode, 1);
        assert.ok(!run.summary.stdout.includes('All issues resolved'), run.summary.stdout);
        assert.ok(run.summary.stdout.includes('from an earlier run'), run.summary.stdout);
        assert.deepStrictEqual(ledger(p), { 'CR-01': 'open' }, 'no ledger row comes from the earlier report');
        assert.strictEqual(p.read(`${STEM}.md`), earlier, 'the earlier report is back, byte for byte');
        assert.deepStrictEqual(p.fixFiles(), [`${STEM}.iter2.md`, `${STEM}.md`]);
        assert.deepStrictEqual(p.dirty(), []);
        const history = String(p.git('log', '--format=%s', '--', `${p.rel}/${STEM}.md`)).trim();
        assert.strictEqual(history, 'seed', 'no commit touched the report');
      });
    }
  }

  test('three passes that each report keep the replaced reports as backups (real bash, git, node)', { skip: BASH_SKIP }, (t) => {
    const p = phase(t, { earlier: report('earlier run') });
    const run = fixRun(p, { fixer: (pass) => report(`pass ${pass}`) });
    assert.deepStrictEqual(run.fixer, [1, 2, 3]);
    assert.strictEqual(p.read(`${STEM}.md`), report('pass 3'));
    assert.strictEqual(p.read(`${STEM}.iter2.md`), report('pass 1'));
    assert.strictEqual(p.read(`${STEM}.iter3.md`), report('pass 2'));
    assert.deepStrictEqual(p.fixFiles(), [`${STEM}.iter2.md`, `${STEM}.iter3.md`, `${STEM}.md`]);
    assert.ok(run.tail.includes('documented in REVIEW-FIX.md'), run.tail);
    assert.strictEqual(run.summary.exitCode, 0);
    assert.deepStrictEqual(p.dirty(), []);
  });

  test('a converged loop keeps its last report and no other file (real bash, git, node)', { skip: BASH_SKIP }, (t) => {
    const p = phase(t, { earlier: report('earlier run') });
    const run = fixRun(p, { fixer: () => report('pass 1'), reviewer: () => 'clean' });
    assert.deepStrictEqual(run.fixer, [1]);
    assert.strictEqual(p.read(`${STEM}.md`), report('pass 1'));
    assert.deepStrictEqual(p.fixFiles(), [`${STEM}.md`]);
    assert.strictEqual(run.summary.exitCode, 0);
    assert.deepStrictEqual(p.dirty(), []);
  });

  for (const zeroAt of [1, 2]) {
    test(`findings_in_scope 0 at pass ${zeroAt} stops the loop (real bash, git, node)`, { skip: BASH_SKIP }, (t) => {
      const p = phase(t);
      const run = fixRun(p, { fixer: (pass) => report(`pass ${pass}`, { inScope: pass === zeroAt ? 0 : 1 }) });
      assert.deepStrictEqual(run.fixer, zeroAt === 1 ? [1] : [1, 2]);
      assert.strictEqual(p.read(`${STEM}.md`), report(`pass ${zeroAt}`, { inScope: 0 }));
      assert.strictEqual(run.summary.exitCode, 0);
    });
  }

  test('a third pass that writes no report does not point at REVIEW-FIX.md (real bash, git, node)', { skip: BASH_SKIP }, (t) => {
    const p = phase(t);
    const run = fixRun(p, { fixer: (pass) => (pass < 3 ? report(`pass ${pass}`) : null) });
    assert.ok(run.loop.includes('Iteration 3 fixer failed to produce fix report'), run.loop);
    assert.ok(run.tail.includes('Reached maximum iterations'), run.tail);
    assert.ok(!run.tail.includes('REVIEW-FIX.md'), run.tail);
    const latest = `Latest saved report (may be from an earlier run): .planning/phases/01-with space/${STEM}.iter3.md`;
    assert.ok(run.summary.stdout.includes(latest), run.summary.stdout);
  });

  test('an earlier report that cannot be moved stops the run before the fixer (real bash, git, node)', { skip: BASH_SKIP }, (t) => {
    const p = phase(t, { earlier: report('earlier run') });
    fs.mkdirSync(p.file(`${STEM}.previous.md`));
    const run = fixRun(p, { fixer: () => report('pass 1') });
    assert.strictEqual(run.spawn.exitCode, 1);
    assert.deepStrictEqual(run.fixer, []);
    assert.strictEqual(p.read(`${STEM}.md`), report('earlier run'));
  });

  test('a report that cannot be moved onto its backup stops the loop (real bash, git, node)', { skip: BASH_SKIP }, (t) => {
    const p = phase(t);
    // `mv` is stubbed to fail: a directory in the backup's place fails the open-findings query before the move.
    const run = fixRun(p, { fixer: (pass) => report(`pass ${pass}`), fixerStubs: ['mv() { return 1; }'] });
    assert.deepStrictEqual(run.fixer, [1], 'the second fixer is not started');
    assert.ok(run.loop.includes('cannot move'), run.loop);
    assert.strictEqual(p.read(`${STEM}.md`), report('pass 1'));
    // The exit is what keeps the commit and the summary from running on the old report.
    assert.strictEqual(run.halted && run.halted.exitCode, 1, 'the run stops with an error');
  });

  for (const [interpreter, skip] of [['bash', BASH_SKIP], ['zsh', ZSH_SKIP]]) {
    test(`a report path that is a link stops the run before anything is written (real ${interpreter}, git, node)`, { skip }, (t) => {
      const p = phase(t);
      const src = fs.readFileSync(path.join(WORKFLOWS, 'code-review-fix.md'), 'utf8');
      const fence = bashFences(stepRegion(src, 'initialize')).find((f) => f.includes('FIX_REPORT_PATH='));
      const run = () => shell(p, interpreter, [fence, 'echo "@@PAST@@"'], { auto: true });
      const names = [
        'REVIEW', 'REVIEW-FIX', 'REVIEW-FIX.previous', 'REVIEW-CARRIED',
        'REVIEW.iter2', 'REVIEW.iter3', 'REVIEW-FIX.iter2', 'REVIEW-FIX.iter3',
      ].map((s) => `01-${s}.md`);
      const file = path.join(p.dir, 'target-file');
      const directory = path.join(p.dir, 'target-dir');
      const gone = path.join(p.dir, 'target-gone');
      fs.writeFileSync(file, 'keep\n');
      fs.mkdirSync(directory);
      const cases = [...names.map((name) => [name, file]), ['01-REVIEW-FIX.md', gone], ['01-REVIEW-FIX.previous.md', directory]];
      for (const [name, target] of cases) {
        const kept = p.read(name);
        if (kept !== null) fs.unlinkSync(p.file(name));
        fs.symlinkSync(target, p.file(name));
        const r = run();
        assert.strictEqual(r.exitCode, 1, `${name}: ${r.stdout}${r.stderr}`);
        assert.ok(r.stdout.includes(name), `the message names ${name}: ${r.stdout}`);
        assert.ok(!r.stdout.includes('@@PAST@@'), `${name}: nothing after the check runs`);
        fs.unlinkSync(p.file(name));
        if (kept !== null) p.write(name, kept);
      }
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'keep\n');
      assert.deepStrictEqual(fs.readdirSync(directory), []);
      assert.ok(!fs.existsSync(gone), 'the dangling link target is not created');
      const clean = run();
      assert.strictEqual(clean.exitCode, 0, clean.stderr);
      assert.ok(clean.stdout.includes('@@PAST@@'), clean.stdout);
    });
  }

  for (const [interpreter, skip] of [['bash', BASH_SKIP], ['zsh', ZSH_SKIP]]) {
    test(`a tracked report that a later pass does not replace leaves a clean tree (real ${interpreter}, git, node)`, { skip }, (t) => {
      const p = phase(t, { earlier: report('earlier run') });
      fixRun(p, { interpreter, fixer: (pass) => (pass === 1 ? report('pass 1') : null) });
      assert.deepStrictEqual(p.dirty(), []);
      const tracked = splitLines(String(p.git('ls-files'))).filter((n) => n.endsWith(`${STEM}.md`));
      assert.deepStrictEqual(tracked, [], 'the removal of the report is committed');
    });
  }

  test('without --auto a report the user deleted is not committed as removed (real bash, git, node)', { skip: BASH_SKIP }, (t) => {
    const p = phase(t, { earlier: report('earlier run') });
    cleanup(p.file(`${STEM}.md`));
    fixRun(p, { auto: false, fixer: () => null });
    const history = String(p.git('log', '--format=%s', '--', `${p.rel}/${STEM}.md`)).trim();
    assert.strictEqual(history, 'seed', 'no commit touched the report');
  });

  test('no reader takes a kept earlier report for a fix report (real bash, git, node)', { skip: BASH_SKIP }, (t) => {
    const p = phase(t);
    p.write(`${STEM}.previous.md`, report('earlier run'));
    const parts = shippedParts();
    const open = shell(p, 'bash', ['gsd_run query review.open-findings --phase-dir "$PHASE_DIR" --scope all --fix-report "$FIX_REPORT_PATH" --format json'], { auto: true });
    assert.strictEqual(open.exitCode, 0, open.stderr);
    // CR-01 is in the current REVIEW.md, so it is never an earlier open finding; the call must still succeed.
    assert.strictEqual(JSON.parse(open.stdout).count, 0);
    p.write('01-REVIEW.md', review('clean', 2));
    p.write('01-REVIEW.iter2.md', review('issues_found', 1));
    const carried = shell(p, 'bash', ['gsd_run query review.open-findings --phase-dir "$PHASE_DIR" --scope all --format ids'], { auto: true });
    assert.strictEqual(carried.stdout.trim(), 'CR-01', 'the kept report does not mark CR-01 fixed');
    p.write('01-REVIEW.md', review('issues_found', 2));
    assert.strictEqual(shell(p, 'bash', [parts.disposition], { auto: true }).exitCode, 0);
    assert.deepStrictEqual(ledger(p), { 'CR-01': 'open' });
    p.write('01-REVIEW.md', review('clean', 3));
    for (const fence of parts.cleanup) shell(p, 'bash', [fence], { auto: true });
    assert.strictEqual(p.read(`${STEM}.previous.md`), report('earlier run'), 'cleanup leaves it alone');
  });
});

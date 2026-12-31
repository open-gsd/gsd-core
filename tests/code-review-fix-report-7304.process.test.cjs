// allow-test-rule: source-text-is-the-product (see #7304)
// The step file .md IS the product: its bash fences are run by the agent host as written, so this
// case runs them in real bash, git and node.
//
// The fix passes, their report files and the report commit are cases of the review verbs (#7878):
// code-review-fix-loop and code-review-fix-finish.process.test.cjs.

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { createTempGitProject, cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const ROOT = path.resolve(__dirname, '..');
const DISPOSITION = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'code-review-disposition.md');
const BASH_SKIP = posixBashSkip();
const ENV = isolatedEnv({ home: os.tmpdir(), override: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull } });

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

const report = (marker) => [
  '---', 'status: all_fixed', 'findings_in_scope: 1', 'fixed: 1', 'skipped: 0', 'iteration: 1', '---', '',
  '## Fixed Issues', '', '### CR-01: Boom', '', `**Applied fix:** ${marker}`, '',
].join('\n');
const review = (status, pass) => [
  '---', `status: ${status}`, 'depth: standard', '---', '', '## Critical Issues', '',
  ...(status === 'clean' ? [] : ['### CR-01: Boom', '', '**File:** `a.js:1`', `**Issue:** pass ${pass}`, '']),
].join('\n');

const STEM = '01-REVIEW-FIX';

/** A committed phase with REVIEW.md. */
function phase(t) {
  const dir = createTempGitProject('gsd-7304-');
  t.after(() => cleanup(dir));
  const rel = '.planning/phases/01-with space';
  const abs = path.join(dir, rel);
  fs.mkdirSync(abs, { recursive: true });
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{"commit_docs": true}\n');
  fs.writeFileSync(path.join(abs, '01-REVIEW.md'), review('issues_found', 1));
  const git = (...a) => gitOrThrow(a, { cwd: dir, env: ENV });
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  const file = (name) => path.join(abs, name);
  const read = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : null);
  const write = (name, text) => fs.writeFileSync(file(name), text);
  return { dir, rel, read, write };
}

/** One shell with the variables that the disposition step and the queries read. */
function shell(p, lines) {
  const values = {
    PHASE_DIR: p.rel, PADDED_PHASE: '01', PHASE_NUMBER: '01', PHASE_ARG: '1', FIX_SCOPE: 'critical_warning',
    REVIEW_PATH: `${p.rel}/01-REVIEW.md`, FIX_REPORT_PATH: `${p.rel}/${STEM}.md`, REVIEW_DEPTH: 'standard',
    AUTO_MODE: 'true', COMMIT_DOCS: 'true', GSD_WS: '',
  };
  const script = [
    `cd ${JSON.stringify(p.dir)}`,
    `export RUNTIME_DIR=${JSON.stringify(ROOT)}`,
    `gsd_run() { ${JSON.stringify(process.execPath)} ${JSON.stringify(TOOLS_PATH)} "$@"; }`,
    ...Object.entries(values).map(([k, v]) => `${k}=${JSON.stringify(v)}`),
    ...lines,
  ].join('\n');
  return requireExited(runHook('-c', [script], { interpreter: 'bash', env: ENV, timeoutMs: SEAM_DEFAULT_TIMEOUT_MS }), 'workflow shell');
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
  test('no reader takes a kept earlier report for a fix report (real bash, git, node)', { skip: BASH_SKIP }, (t) => {
    const p = phase(t);
    p.write(`${STEM}.previous.md`, report('earlier run'));
    const open = shell(p, ['gsd_run query review.open-findings --phase-dir "$PHASE_DIR" --scope all --fix-report "$FIX_REPORT_PATH" --format json']);
    assert.strictEqual(open.exitCode, 0, open.stderr);
    // CR-01 is in the current REVIEW.md, so it is never an earlier open finding; the call must still succeed.
    assert.strictEqual(JSON.parse(open.stdout).count, 0);
    p.write('01-REVIEW.md', review('clean', 2));
    p.write('01-REVIEW.iter2.md', review('issues_found', 1));
    const carried = shell(p, ['gsd_run query review.open-findings --phase-dir "$PHASE_DIR" --scope all --format ids']);
    assert.strictEqual(carried.stdout.trim(), 'CR-01', 'the kept report does not mark CR-01 fixed');
    p.write('01-REVIEW.md', review('issues_found', 2));
    assert.strictEqual(shell(p, [bashFences(fs.readFileSync(DISPOSITION, 'utf8')).join('\n')]).exitCode, 0);
    assert.deepStrictEqual(ledger(p), { 'CR-01': 'open' });
  });
});

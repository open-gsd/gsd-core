'use strict';

// allow-test-rule: source-text-is-the-product (see #3190)
// The workflow .md IS the product: its fenced bash is what the agent host runs
// verbatim. #6925: the phase-less `loop render-hooks` fences in quick.md,
// ship.md, audit-milestone.md and review.md dropped the `--ws` the run was
// started with, so hooks rendered from the AMBIENT workstream's configuration.
// Fences share no shell state, so each fence re-derives GSD_WS from $ARGUMENTS
// and forwards ${GSD_WS:+--ws=${GSD_WS##* }} — the same canonical idiom the
// agent-skills parity test (#4772) already enforces for init.*/agent-skills
// calls. code-review.md's same-class call site is held by #6926, deliberately
// out of this file's corpus: each PR must stand alone.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { createTempGitProject, cleanup } = require('./helpers.cjs');
const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const WORKFLOWS_DIR = path.join(REPO_ROOT, 'gsd-core', 'workflows');

// The four files #6925 names. code-review.md is #6926's scope.
const CORPUS = ['quick.md', 'ship.md', 'audit-milestone.md', 'review.md'];
const WS_FLAG = '${GSD_WS:+--ws=${GSD_WS##* }}';
const RENDER_RE = /\bgsd_run loop render-hooks(?![\w-])/;

/** Raw text of every closed ```bash fence in `content` (content lines only). */
function bashFences(content) {
  const lines = splitLines(content);
  const out = [];
  for (const block of scanFencedBlocks(lines)) {
    if (block.closeLineIdx === -1) continue;
    if ((block.infoString || '').trim().toLowerCase() !== 'bash') continue;
    out.push(lines.slice(block.openLineIdx + 1, block.closeLineIdx).join('\n'));
  }
  return out;
}

describe('#6925: phase-less hook renders forward the started workstream', () => {
  test('docs-parity: every loop render-hooks call in the four named workflows forwards GSD_WS', () => {
    const failures = [];
    for (const name of CORPUS) {
      const src = fs.readFileSync(path.join(WORKFLOWS_DIR, name), 'utf-8');
      for (const fence of bashFences(src)) {
        const fenceLines = splitLines(fence);
        const derives = fenceLines.some((l) => /^\s*GSD_WS=/.test(l));
        for (const l of fenceLines) {
          if (!RENDER_RE.test(l) || /^\s*#/.test(l)) continue;
          if (!l.includes(WS_FLAG)) failures.push(`${name}: call does not carry the workstream flag: ${l.trim()}`);
          else if (!derives) failures.push(`${name}: call carries the flag but its fence never assigns GSD_WS: ${l.trim()}`);
        }
      }
    }
    assert.deepStrictEqual(failures, [],
      'every phase-less hook render must resolve from the started workstream (#6925)');
  });

  /** The fence carrying `assign` (e.g. `PLAN_PRE_HOOKS_JSON=$(gsd_run loop render-hooks`). */
  function fenceOf(name, assign) {
    const src = fs.readFileSync(path.join(WORKFLOWS_DIR, name), 'utf-8');
    const fence = bashFences(src).find((f) => f.includes(assign));
    assert.ok(fence, `${name} must keep a fence containing ${assign}`);
    return fence;
  }

  // (file, assignment marker, expected call with --ws, expected bare call)
  const SITES = [
    ['quick.md', 'PLAN_PRE_HOOKS_JSON=$(gsd_run loop render-hooks plan:pre', 'loop render-hooks plan:pre --raw --ws=B'],
    ['quick.md', 'EXECUTE_POST_HOOKS_JSON=$(gsd_run loop render-hooks execute:post', 'loop render-hooks execute:post --raw --ws=B'],
    ['ship.md', 'SHIP_PRE_HOOKS_JSON=$(gsd_run loop render-hooks ship:pre', 'loop render-hooks ship:pre --raw --ws=B'],
    ['ship.md', 'SHIP_POST_HOOKS_JSON=$(gsd_run loop render-hooks ship:post', 'loop render-hooks ship:post --raw --ws=B'],
    ['audit-milestone.md', 'VERIFY_POST_HOOKS_JSON=$(gsd_run loop render-hooks verify:post', 'loop render-hooks verify:post --raw --ws=B'],
    ['review.md', 'REVIEW_HOOKS_JSON=$(gsd_run loop render-hooks review:pre', 'loop render-hooks review:pre --raw --ws=B'],
  ];

  /**
   * Drive a fence the way the workflow host does: $ARGUMENTS substituted into the
   * fence text, a stubbed `gsd_run` recording one line per call. renderMode 'ok'
   * answers `{}`; 'fail' answers nothing with exit 1, for the best-effort paths.
   */
  function runFence(fence, { typedArgs, renderMode }) {
    const tmpDir = createTempGitProject();
    const capturePath = path.join(tmpDir, 'gsd-run-calls.txt');
    try {
      const driver = [
        `GSD_CAPTURE=${JSON.stringify(capturePath)}`,
        'gsd_run() {',
        '  printf \'%s\\n\' "$*" >> "$GSD_CAPTURE"',
        renderMode === 'fail' ? '  return 1' : '  echo \'{}\'',
        '}',
        fence.replace('$ARGUMENTS', typedArgs),
      ].join('\n');
      const result = runHook('-c', [driver], { interpreter: 'bash', cwd: tmpDir, timeoutMs: PROBE_TIMEOUT_MS });
      assertSeamExit(assert, result, 0, `driver failed: stdout=${result.stdout} stderr=${result.stderr}`);
      return { calls: splitLines(fs.readFileSync(capturePath, 'utf8')).filter(Boolean) };
    } finally {
      cleanup(tmpDir);
    }
  }

  for (const [file, assign, expectedWithWs] of SITES) {
    test(`${file}: ${expectedWithWs.split(' ')[2]} render carries --ws B`, () => {
      const { calls } = runFence(fenceOf(file, assign), { typedArgs: '--ws B', renderMode: 'ok' });
      assert.ok(calls.includes(expectedWithWs),
        `the render must carry the started workstream, got calls: ${calls.join(' | ')}`);
    });

    test(`${file}: ${expectedWithWs.split(' ')[2]} render stays byte-identical without --ws`, () => {
      const bare = expectedWithWs.replace(' --ws=B', '');
      const { calls } = runFence(fenceOf(file, assign), { typedArgs: '', renderMode: 'ok' });
      assert.ok(calls.includes(bare),
        `a run with no --ws keeps the bare call, got calls: ${calls.join(' | ')}`);
    });
  }

  test('review.md: a failed render still leaves the fence standing (best-effort unchanged)', () => {
    const fence = fenceOf('review.md', 'REVIEW_HOOKS_JSON=$(gsd_run loop render-hooks review:pre');
    const { calls } = runFence(fence, { typedArgs: '--ws B', renderMode: 'fail' });
    assert.ok(calls.includes('loop render-hooks review:pre --raw --ws=B'),
      `the attempted render carried the workstream, got calls: ${calls.join(' | ')}`);
  });
});

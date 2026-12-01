'use strict';

// The positional phase bind the workflows carry (#4030) is shell code, so only a real bash can prove it.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { numeric, prefixed, wide } = require('./helpers/phase-token-arbitraries.cjs');
const { ARGS_BIND } = require('../scripts/static-checks/render-hooks-phase-sites.cjs');

describe('[4030] positional-token extractor under a real bash, because the bind is shell code', () => {
  const flag = fc.oneof(
    fc.integer({ min: 1, max: 9 }).map((n) => `--wave ${n}`),
    wide.map((n) => `--ws ${n}`),
    wide.map((n) => `--ws=${n}`),
    fc.constantFrom('--gaps-only', '--interactive', '--tdd', '--mvp', '--auto'),
    fc.integer({ min: 2, max: 5 }).map((n) => `--batch ${n}`),
    fc.constantFrom('--force-mvp-gate "needed now"', '--force-mvp-gate="5 rows"', "--force-mvp-gate 'skip 5 now'", "--force-mvp-gate='5 rows'"),
  );
  // One --batch per list: ARGS_BIND drops one size, as one command line carries one --batch.
  const flags = fc.array(flag, { maxLength: 3 }).filter((list) => list.filter((f) => f.startsWith('--batch')).length < 2);
  const ws = fc.constantFrom('', ' ', '\t', '  ');
  // The child's env comes from isolatedEnv (CONTRIBUTING.md, #4635); its HOME is a fixture directory.
  let isoHome;
  beforeEach(() => { isoHome = createTempDir('gsd-4030-extractor-'); });
  afterEach(() => cleanup(isoHome));
  const run = (gsdArgs) => {
    const r = runHook('-c', [`${ARGS_BIND.join('\n')}\nprintf %s "\${1}"`], {
      interpreter: 'bash', env: isolatedEnv({ home: isoHome, override: { GSD_ARGS: gsdArgs } }), timeoutMs: PROBE_TIMEOUT_MS,
    });
    assert.strictEqual(r.exitCode, 0, r.stderr);
    return r.stdout;
  };

  test('returns the phase for any flag tail', () => {
    fc.assert(fc.property(
      fc.oneof(numeric, prefixed), flags, flags, ws, ws,
      (tok, head, tail, lead, trail) => run(`${lead}${[...head, tok, ...tail].join(' ')}${trail}`) === tok,
    ), { numRuns: 25 });
    assert.strictEqual(run('--batch 3 05'), '05');
    assert.strictEqual(run('--force-mvp-gate "skip it" 05'), '05');
    assert.strictEqual(run("--force-mvp-gate 'skip it' 05"), '05');
    // a lone number after --batch still names the phase
    assert.strictEqual(run('--batch 2'), '2');
    // flag guard: flags only, or nothing, give the empty string
    assert.strictEqual(run(''), '');
    assert.strictEqual(run('--wave'), '');
    assert.strictEqual(run('--auto --tdd'), '');
    // the split never globs
    assert.strictEqual(run('* 5'), '*');
  });

  test('a lowercase phase id wins over the --batch size', () => {
    assert.strictEqual(run('--batch 3 setup'), 'setup');
  });
});

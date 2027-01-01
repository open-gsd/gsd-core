'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { routeCjsCommandFamily, routeHubCommandFamily } = require('../gsd-core/bin/lib/cjs-command-router-adapter.cjs');
const { makeInvalidArgs } = require('../gsd-core/bin/lib/command-routing-hub.cjs');
const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');
const { commandFamilies } = require('../gsd-core/bin/lib/capability-registry.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');
const { version: VERSION } = require('../package.json');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');

describe('cjs-command-router-adapter routeHubCommandFamily', () => {
  test('routes known subcommand handler through the hub', () => {
    let calls = 0;
    let errorMessage = null;

    routeHubCommandFamily({
      family: 'unit',
      args: ['unit', 'ok'],
      subcommands: ['ok'],
      handlers: {
        ok: () => {
          calls += 1;
        },
      },
      unknownMessage: (subcommand, available) => `Unknown ${subcommand}. Available: ${available.join(', ')}`,
      error: (message) => {
        errorMessage = message;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(calls, 1);
    assert.equal(errorMessage, null);
  });

  test('maps unknown subcommands via unknownMessage and filtered availability', () => {
    let errorMessage = null;

    routeHubCommandFamily({
      family: 'unit',
      args: ['unit', 'missing'],
      subcommands: ['ok', 'legacy'],
      unsupported: { legacy: 'legacy disabled' },
      handlers: { ok: () => {} },
      unknownMessage: (subcommand, available) => `Unknown ${subcommand}. Available: ${available.join(', ')}`,
      error: (message) => {
        errorMessage = message;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(errorMessage, 'Unknown missing. Available: ok');
  });

  test('returns unsupported subcommand error before dispatch', () => {
    let errorMessage = null;

    routeHubCommandFamily({
      family: 'unit',
      args: ['unit', 'legacy'],
      subcommands: ['ok', 'legacy'],
      unsupported: { legacy: 'legacy disabled' },
      handlers: { ok: () => {} },
      unknownMessage: () => 'should not be used',
      error: (message) => {
        errorMessage = message;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(errorMessage, 'legacy disabled');
  });

  test('projects InvalidArgs result reason via error callback', () => {
    let errorMessage = null;

    routeHubCommandFamily({
      family: 'unit',
      args: ['unit', 'invalid'],
      subcommands: ['invalid'],
      handlers: {
        invalid: () => makeInvalidArgs('--phase', '--phase must be an integer'),
      },
      unknownMessage: () => 'should not be used',
      error: (message) => {
        errorMessage = message;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(errorMessage, '--phase must be an integer');
  });

  test('projects InvalidArgs exitReason as second error() arg when present (#1644)', () => {
    let capturedMessage = null;
    let capturedExitReason = null;
    let callCount = 0;

    routeHubCommandFamily({
      family: 'unit',
      args: ['unit', 'invalid'],
      subcommands: ['invalid'],
      handlers: {
        invalid: () => makeInvalidArgs('--phase', '--phase must be an integer', 'USAGE'),
      },
      unknownMessage: () => 'should not be used',
      error: (message, exitReason) => {
        callCount += 1;
        capturedMessage = message;
        capturedExitReason = exitReason;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(callCount, 1);
    assert.equal(capturedMessage, '--phase must be an integer',
      `error() message must be the InvalidArgs.reason; got: ${JSON.stringify(capturedMessage)}`);
    assert.equal(capturedExitReason, 'USAGE',
      `error() exitReason must be passed as second arg; got: ${JSON.stringify(capturedExitReason)}`);
  });

  test('omits second error() arg when InvalidArgs has no exitReason (byte-identical with prior behavior)', () => {
    let capturedArgs = null;

    routeHubCommandFamily({
      family: 'unit',
      args: ['unit', 'invalid'],
      subcommands: ['invalid'],
      handlers: {
        invalid: () => makeInvalidArgs('--phase', '--phase must be an integer'),
      },
      unknownMessage: () => 'should not be used',
      error: (...args) => {
        capturedArgs = args;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(capturedArgs.length, 1,
      `error() must be called with EXACTLY one arg when exitReason absent (preserve byte-identical prior behavior); got ${capturedArgs.length} args`);
    assert.equal(capturedArgs[0], '--phase must be an integer');
  });

  test('projects thrown handler exceptions as HandlerFailure message', () => {
    let errorMessage = null;

    routeHubCommandFamily({
      family: 'unit',
      args: ['unit', 'boom'],
      subcommands: ['boom'],
      handlers: {
        boom: () => {
          throw new Error('boom');
        },
      },
      unknownMessage: () => 'should not be used',
      error: (message) => {
        errorMessage = message;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(errorMessage, 'boom');
  });
});

describe('cjs-command-router-adapter routeCjsCommandFamily', () => {
  test('routes known subcommand handler via the legacy adapter', () => {
    let calls = 0;
    let errorMessage = null;

    routeCjsCommandFamily({
      args: ['unit', 'ok'],
      subcommands: ['ok'],
      handlers: {
        ok: () => {
          calls += 1;
        },
      },
      unknownMessage: (subcommand, available) => `Unknown ${subcommand}. Available: ${available.join(', ')}`,
      error: (message) => {
        errorMessage = message;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(calls, 1);
    assert.equal(errorMessage, null);
  });

  test('honors defaultSubcommand when args[1] is absent', () => {
    let calls = 0;
    let errorMessage = null;

    routeCjsCommandFamily({
      args: ['unit'],
      subcommands: ['load'],
      defaultSubcommand: 'load',
      handlers: {
        load: () => {
          calls += 1;
        },
      },
      unknownMessage: (subcommand, available) => `Unknown ${subcommand}. Available: ${available.join(', ')}`,
      error: (message) => {
        errorMessage = message;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(calls, 1);
    assert.equal(errorMessage, null);
  });

  test('converts thrown handler exceptions into error callback messages', () => {
    let errorMessage = null;

    routeCjsCommandFamily({
      args: ['unit', 'boom'],
      subcommands: ['boom'],
      handlers: {
        boom: () => {
          throw new Error('boom');
        },
      },
      unknownMessage: () => 'should not be used',
      error: (message) => {
        errorMessage = message;
      },
      cwd: '/tmp/proj',
      raw: false,
    });

    assert.equal(errorMessage, 'boom');
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-224-pick-stdout-capture.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-224-pick-stdout-capture (consolidation epic #1969 B2 #1971)", () => {
// Bug #224 is a platform-specific (Node 24 + Windows) flake in `--pick` where
// stdout interception could return `undefined` from the patched fs.writeSync
// instead of a written-byte count. The interception lives in ONE shared helper,
// `captureStdoutSyncWrites` (src/io.cts, #5105 S9), used by gsd-tools.cjs's
// `--pick`/@file: path and by uat.cts — so the contract is asserted
// behaviorally against that helper, not by grepping gsd-tools.cjs's main().

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempDir, cleanup } = require('./helpers.cjs');
const { captureStdoutSyncWrites } = require('../gsd-core/bin/lib/io.cjs');

describe('bug #224: --pick stdout capture contract', () => {
  test('--pick output still succeeds for current-timestamp command', () => {
    const result = runGsdTools(['current-timestamp', '--pick', 'timestamp']);
    assert.strictEqual(result.success, true, result.error || 'expected command to succeed');
    assert.match(result.output, /^\d{4}-\d{2}-\d{2}T/, 'expected ISO timestamp output');
  });

  test('stdout interception for fd=1 returns a byte count (never undefined)', async () => {
    const originalWriteSync = fs.writeSync;
    const counts = [];
    const captured = await captureStdoutSyncWrites(() => {
      counts.push(fs.writeSync(1, ''));
      counts.push(fs.writeSync(1, 'a'));
      counts.push(fs.writeSync(1, 'h\u00e9\u20ac'));
      counts.push(fs.writeSync(1, Buffer.from('xyz', 'utf-8')));
      counts.push(fs.writeSync(1, 'ab', null, 'utf16le'));
    });
    assert.deepStrictEqual(
      counts,
      [0, 1, Buffer.byteLength('h\u00e9\u20ac', 'utf-8'), 3, 4],
      'stdout interception must return written-byte counts for fd=1 captures'
    );
    assert.strictEqual(captured, 'ah\u00e9\u20acxyzab');
    assert.strictEqual(fs.writeSync, originalWriteSync, 'fs.writeSync must be restored after capture');
  });

  test('writes to fds other than 1 pass through with the real byte count', async (t) => {
    const dir = createTempDir('gsd-224-');
    t.after(() => cleanup(dir));
    const file = path.join(dir, 'out.txt');
    const fd = fs.openSync(file, 'w');
    t.after(() => fs.closeSync(fd));
    let n;
    const captured = await captureStdoutSyncWrites(() => {
      n = fs.writeSync(fd, 'passthrough');
    });
    assert.strictEqual(n, 'passthrough'.length);
    assert.strictEqual(captured, '');
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), 'passthrough');
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3243-dotted-command-form.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3243-dotted-command-form (consolidation epic #1969 B2 #1971)", () => {
/**
 * Regression tests for bug #3243.
 *
 * The CJS dispatcher (gsd-tools.cjs) must accept dotted canonical command
 * form (e.g. `state.update`) as well as the spaced form (`state update`).
 * Workflow markdown files emit `gsd-sdk query <domain>.<subcommand>` calls,
 * and any caller that bypasses the SDK (stale npm binary, direct shell-out,
 * third-party script) would hit "Unknown command: <domain>.<subcommand>".
 *
 * The fix: a top-of-main() shim that splits args[0] on the first `.` when
 * present and normalizes to the spaced form before the switch is reached.
 *
 * This test file uses runGsdTools() — never readFileSync + .includes().
 */

'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

describe('bug #3243: CJS dispatcher accepts dotted canonical command form', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // ── generate-slug: no project structure needed, deterministic output ────

  test('generate-slug.hello-world (dotted) produces the same slug as spaced form', () => {
    const spaced = runGsdTools(['generate-slug', 'hello-world'], tmpDir);
    assert.strictEqual(spaced.success, true, [
      'control (spaced form) failed:',
      spaced.error,
    ].join(' '));

    const dotted = runGsdTools(['generate-slug.hello-world'], tmpDir);
    // Before the fix this errors: "Unknown command: generate-slug.hello-world"
    assert.strictEqual(dotted.success, true, [
      'dotted form must not emit "Unknown command":',
      dotted.error,
    ].join(' '));
    assert.strictEqual(dotted.output, spaced.output,
      'dotted form must produce identical output to spaced form');
  });

  test('current-timestamp.date (dotted) produces the same output as spaced form', () => {
    const spaced = runGsdTools(['current-timestamp', 'date'], tmpDir);
    assert.strictEqual(spaced.success, true, [
      'control (spaced form) failed:',
      spaced.error,
    ].join(' '));

    const dotted = runGsdTools(['current-timestamp.date'], tmpDir);
    assert.strictEqual(dotted.success, true, [
      'dotted form must not emit "Unknown command":',
      dotted.error,
    ].join(' '));
    assert.strictEqual(dotted.output, spaced.output,
      'dotted form must produce identical output to spaced form');
  });

  // ── Commands with subcommands that need a project ────────────────────────

  test('validate.plan (dotted) routes into validate handler, not "Unknown command"', () => {
    const dotted = runGsdTools(['validate.plan'], tmpDir);
    // Before the fix: success=false, error contains "Unknown command: validate.plan"
    // After the fix: success=false is still possible (validate needs a PLAN.md),
    // but the error must NOT mention "Unknown command".
    const errText = dotted.error || '';
    assert.ok(
      !errText.includes('Unknown command: validate.plan'),
      [
        'dotted form must not produce "Unknown command: validate.plan".',
        'Got error:', errText,
      ].join('\n')
    );
  });

  test('roadmap.analyze (dotted) routes into roadmap handler, not "Unknown command"', () => {
    const dotted = runGsdTools(['roadmap.analyze'], tmpDir);
    // success=true means it reached the handler (even if handler reports no ROADMAP.md).
    // success=false means dispatcher rejected it — assert the error is NOT "Unknown command".
    const errText = dotted.error || '';
    assert.ok(
      !errText.includes('Unknown command: roadmap.analyze'),
      [
        'dotted form must not produce "Unknown command: roadmap.analyze".',
        'Got error:', errText,
      ].join('\n')
    );
  });

  test('phases.list (dotted) routes into phases handler, not "Unknown command"', () => {
    const dotted = runGsdTools(['phases.list'], tmpDir);
    const errText = dotted.error || '';
    assert.ok(
      !errText.includes('Unknown command: phases.list'),
      [
        'dotted form must not produce "Unknown command: phases.list".',
        'Got error:', errText,
      ].join('\n')
    );
  });

  // ── Multi-dot commands: split on first dot only ──────────────────────────

  test('check.decision-coverage-plan (multi-dot-safe: first dot splits)', () => {
    const dotted = runGsdTools(['check.decision-coverage-plan'], tmpDir);
    // "check" is not a known top-level command currently, so this will still
    // fail — but the error must NOT say "Unknown command: check.decision-coverage-plan"
    // (the dotted form); it should say something about "check" (the split result).
    const errText = dotted.error || '';
    assert.ok(
      !errText.includes('Unknown command: check.decision-coverage-plan'),
      [
        'multi-dot dotted form must not be passed verbatim to "Unknown command".',
        'Got error:', errText,
      ].join('\n')
    );
  });

  // ── Edge cases ────────────────────────────────────────────────────────────

  test('command without dots is unchanged (existing behaviour preserved)', () => {
    const result = runGsdTools(['generate-slug', 'no-dots-here'], tmpDir);
    assert.strictEqual(result.success, true, [
      'spaced-only invocation must still work:',
      result.error,
    ].join(' '));
    assert.ok(result.output.length > 0, 'output must be non-empty');
  });

  test('leading-dot arg (e.g. .hidden) is not mis-routed by the shim', () => {
    // A leading dot in args[0] like ".hidden" has head="" (empty) after split,
    // so the shim must reject it and fall through to the existing "Unknown command"
    // path (not silently reroute to an empty-string command).
    const result = runGsdTools(['.hidden'], tmpDir);
    assert.strictEqual(result.success, false, 'leading-dot arg must not succeed');
  });

  // ── "Unknown command" error message improvement ──────────────────────────

  test('"Unknown command" error for dotted form suggests spaced equivalent', () => {
    // A genuinely unknown dotted command (e.g. "foo.bar") should include a
    // "did you mean" hint pointing at the spaced form "foo bar".
    const result = runGsdTools(['foo.bar'], tmpDir);
    assert.strictEqual(result.success, false, '"foo.bar" must fail');
    assert.ok(
      result.error.includes('foo bar'),
      [
        'error for unknown dotted command should suggest spaced form "foo bar".',
        'Got:', result.error,
      ].join('\n')
    );
  });

  test('multi-dot unknown command suggestion uses first-dot split only (a.b.c → "a b.c")', () => {
    // The shim splits only on the FIRST dot, so the suggestion must mirror that:
    // "a.b.c" → head="a", rest="b.c" → suggest "a b.c", NOT "a b c".
    const result = runGsdTools(['a.b.c'], tmpDir);
    assert.strictEqual(result.success, false, '"a.b.c" must fail');
    assert.ok(
      result.error.includes('a b.c'),
      [
        'suggestion for multi-dot unknown command must use first-dot split: "a b.c".',
        'Got:', result.error,
      ].join('\n')
    );
    assert.ok(
      !result.error.includes('a b c'),
      [
        'suggestion must NOT replace all dots ("a b c" is wrong — only first dot splits).',
        'Got:', result.error,
      ].join('\n')
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3631-router-raw-flag.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3631-router-raw-flag (consolidation epic #1969 B2 #1971)", () => {
'use strict';

/**
 * Regression tests for #3631 — SDK dispatch path in family routers must
 * forward the `--raw` flag through to `output()`.
 *
 * Before the fix, every `*-command-router.cjs` `sdkHandler` called
 * `output(result.data)` without the second positional `raw` argument or the
 * third positional `rawValue`. With `--raw` set, the SDK path therefore
 * emitted JSON-stringified data ({"next":"2.1",...}) instead of the scalar
 * the CJS path used to print (e.g. `2.1`).
 *
 * Both tests below exercise the live SDK path:
 *   1. `phase next-decimal --raw <base>` must emit the next-decimal token.
 *   2. `roadmap get-phase --raw <id>` must emit the phase's roadmap section.
 *
 * Per CONTRIBUTING.md: assertions are on structured (scalar) tokens, not
 * substring grep against full JSON.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { cleanup } = require('./helpers.cjs');
const { runNode, OUTCOME } = require('./helpers/process-seam.cjs');

const GSD_TOOLS = path.resolve(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');

function run(args, cwd) {
  const r = runNode([GSD_TOOLS, ...args], { cwd });
  // A timeout, kill or spawn failure is never a plain non-zero exit; reject it here.
  assert.strictEqual(r.outcome, OUTCOME.EXITED, r.summary);
  if (r.exitCode === 0) {
    return { ok: true, stdout: r.stdout };
  }
  return { ok: false, stdout: r.stdout, stderr: r.stderr, code: r.exitCode };
}

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3631-'));
  const planning = path.join(tmp, '.planning');
  fs.mkdirSync(path.join(planning, 'phases'), { recursive: true });
  fs.writeFileSync(
    path.join(planning, 'ROADMAP.md'),
    [
      '# Project Roadmap',
      '',
      '## v1',
      '',
      '### Phase 1: First',
      '',
      'Body of phase 1.',
      '',
      '### Phase 2: Second',
      '',
      'Body of phase 2.',
      '',
    ].join('\n')
  );
  // PROJECT.md anchors the planning root for callers that resolve it.
  fs.writeFileSync(path.join(planning, 'PROJECT.md'), '# Test\n');
  return tmp;
}

describe('bug #3631 — SDK family routers forward --raw to output()', () => {
  test('phase next-decimal --raw emits the scalar next-decimal token (not JSON)', () => {
    const tmp = makeFixture();
    try {
      const res = run(['phase', 'next-decimal', '--raw', '1'], tmp);
      assert.ok(
        res.ok,
        `command must succeed; got code=${res.code} stderr=${res.stderr}`
      );
      const trimmed = res.stdout.trim();
      // Scalar form — must be a phase id token like "1.1", not a JSON object.
      assert.doesNotMatch(
        trimmed,
        /^\{/,
        `--raw must not emit JSON; got: ${trimmed}`
      );
      assert.match(
        trimmed,
        /^0*\d+(?:\.\d+)?$/,
        `--raw must emit a scalar phase id; got: ${trimmed}`
      );
      // SDK and CJS both normalize the base phase before computing the next-
      // decimal token; CJS emits "1.1" while SDK normalizes "1"→"01" and emits
      // "01.1". Both are valid scalar projections — assert on parity with the
      // computed-next semantics rather than the exact padding form.
      assert.ok(
        trimmed === '1.1' || trimmed === '01.1',
        `expected next-decimal of base "1" to be 1.1 or 01.1; got: ${trimmed}`
      );
    } finally {
      cleanup(tmp);
    }
  });

  test('roadmap get-phase --raw emits the phase section (not JSON)', () => {
    const tmp = makeFixture();
    try {
      const res = run(['roadmap', 'get-phase', '--raw', '2'], tmp);
      assert.ok(
        res.ok,
        `command must succeed; got code=${res.code} stderr=${res.stderr}`
      );
      const trimmed = res.stdout.trim();
      assert.doesNotMatch(
        trimmed,
        /^\{/,
        `--raw must not emit JSON; got: ${trimmed.slice(0, 80)}`
      );
      // Section text starts with the heading.
      assert.match(
        trimmed,
        /Phase 2:\s*Second/,
        `--raw must emit the section body containing the Phase 2 heading; got: ${trimmed.slice(0, 80)}`
      );
    } finally {
      cleanup(tmp);
    }
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// Regression for #2620 — the live adapter must inject a real DispatchLogger
// (ADR-0174 §6: "DispatchLogger is injected; the Hub emits DispatchEvent on
// every dispatch path"). Before the fix, routeHubCommandFamily built the Hub
// with no logger, so it fell back to createNoOpLogger and GSD_AUDIT was inert.
// ────────────────────────────────────────────────────────────────────────
{
  const { describe, test } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { routeHubCommandFamily } = require('../gsd-core/bin/lib/cjs-command-router-adapter.cjs');
  const { createTempDir, cleanup } = require('./helpers.cjs');

  describe('cjs-command-router-adapter — observability logger wiring (#2620)', () => {
    test('a dispatch through the live adapter writes the opt-in audit trail when GSD_AUDIT=1', (t) => {
      const tmp = createTempDir('gsd-obs-wire-');
      const prev = process.env.GSD_AUDIT;
      t.after(() => {
        if (prev === undefined) delete process.env.GSD_AUDIT;
        else process.env.GSD_AUDIT = prev;
        cleanup(tmp);
      });
      process.env.GSD_AUDIT = '1';

      routeHubCommandFamily({
        family: 'unit',
        args: ['unit', 'ok'],
        subcommands: ['ok'],
        handlers: { ok: () => {} },
        unknownMessage: (subcommand, available) => `Unknown ${subcommand}. Available: ${available.join(', ')}`,
        error: () => {},
        cwd: tmp,
        raw: false,
      });

      const auditPath = path.join(tmp, '.planning', '.gsd-trace.jsonl');
      assert.ok(
        fs.existsSync(auditPath),
        'GSD_AUDIT=1 must produce .planning/.gsd-trace.jsonl — the adapter must build the Hub with a real DispatchLogger (ADR-0174 §6), not createNoOpLogger'
      );
      const lines = fs.readFileSync(auditPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      assert.ok(lines.length > 0, 'at least one dispatch event must be recorded');
      assert.equal(lines.length, 1, 'exactly one dispatch event must be recorded');
      const event = JSON.parse(lines[0]);
      assert.equal(event.result.kind, 'ok', 'a successful dispatch is recorded with result.kind === "ok"');
      assert.ok(typeof event.command === 'string' && event.command.length > 0, 'event carries the dispatched command');
      assert.ok(typeof event.traceId === 'string' && event.traceId.length > 0, 'event carries a traceId');
      assert.ok(typeof event.timestamp === 'string' && event.timestamp.length > 0, 'event carries an ISO timestamp');
    });
  });
}

// ────────────────────────────────────────────────────────────────────────
// Regression for #4975 — `audit.enabled: true` in the project config must
// enable the opt-in audit trail on this live seam exactly like GSD_AUDIT=1.
// Before the fix the adapter called isAuditEnabled() with no config, so the
// documented key was inert and only the env var could inject the logger.
// ────────────────────────────────────────────────────────────────────────
{
  const { describe, test } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { routeHubCommandFamily } = require('../gsd-core/bin/lib/cjs-command-router-adapter.cjs');
  const { createTempDir, cleanup } = require('./helpers.cjs');

  const GATE_ENV_KEYS = ['GSD_AUDIT', 'GSD_AUDIT_ARGS', 'GSD_WORKSTREAM', 'GSD_PROJECT'];

  /** Clear every env var the audit gate reads; restore them after the test. */
  function pinGateEnv(t, overrides = {}) {
    const saved = Object.fromEntries(GATE_ENV_KEYS.map((k) => [k, process.env[k]]));
    t.after(() => {
      for (const k of GATE_ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    for (const k of GATE_ENV_KEYS) delete process.env[k];
    Object.assign(process.env, overrides);
  }

  /** Temp project; `configText` undefined means no .planning/config.json at all. */
  function makeProject(t, configText) {
    const tmp = createTempDir('gsd-4975-adapter-');
    t.after(() => cleanup(tmp));
    if (configText !== undefined) {
      fs.mkdirSync(path.join(tmp, '.planning'), { recursive: true });
      fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), configText);
    }
    return tmp;
  }

  /** Collect every stderr write the seam makes during the test (restored automatically). */
  function captureStderr(t) {
    const writes = [];
    t.mock.method(process.stderr, 'write', (chunk) => {
      writes.push(String(chunk));
      return true;
    });
    return writes;
  }

  function readTrail(cwd) {
    const trailPath = path.join(cwd, '.planning', '.gsd-trace.jsonl');
    if (!fs.existsSync(trailPath)) return null;
    return fs.readFileSync(trailPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  }

  /** One ok dispatch, then one UnknownCommand dispatch, through the live adapter. */
  function dispatchOkThenUnknown(cwd) {
    const errors = [];
    const route = (subcommand) => routeHubCommandFamily({
      family: 'unit',
      args: ['unit', subcommand],
      subcommands: ['ok'],
      handlers: { ok: () => {} },
      unknownMessage: (sub, available) => `Unknown ${sub}. Available: ${available.join(', ')}`,
      error: (message, reason) => errors.push({ message, reason }),
      cwd,
      raw: false,
    });
    route('ok');
    route('missing');
    return errors;
  }

  describe('cjs-command-router-adapter — config audit.enabled opt-in (#4975)', () => {
    test('audit.enabled true with no GSD_AUDIT writes the audit trail and the structured stderr error line', (t) => {
      pinGateEnv(t);
      const tmp = makeProject(t, JSON.stringify({ audit: { enabled: true } }));
      const stderrWrites = captureStderr(t);

      const errors = dispatchOkThenUnknown(tmp);

      const trail = readTrail(tmp);
      assert.notEqual(trail, null, 'audit.enabled true must produce .planning/.gsd-trace.jsonl on the adapter seam');
      assert.deepEqual(trail.map((e) => e.result.kind), ['ok', 'UnknownCommand'],
        'both the ok and the error dispatch are recorded, in order');

      assert.equal(stderrWrites.length, 1, 'exactly one structured stderr line, for the error dispatch only');
      const stderrRecord = JSON.parse(stderrWrites[0]);
      assert.equal(stderrRecord.kind, 'UnknownCommand');
      assert.equal(stderrRecord.traceId, trail[1].traceId, 'the stderr line and the trail event are the same dispatch');

      assert.deepEqual(errors, [{ message: 'Unknown missing. Available: ok', reason: 'sdk_unknown_command' }],
        'the adapter\'s own error translation is unchanged');
    });

    test('the config-enabled trail and stderr line have the same shape as the GSD_AUDIT=1 path', (t) => {
      pinGateEnv(t);
      const envProject = makeProject(t, undefined);
      const configProject = makeProject(t, JSON.stringify({ audit: { enabled: true } }));
      const stderrWrites = captureStderr(t);

      process.env.GSD_AUDIT = '1';
      dispatchOkThenUnknown(envProject);
      delete process.env.GSD_AUDIT;
      dispatchOkThenUnknown(configProject);

      assert.equal(stderrWrites.length, 2, 'one structured stderr line per path');
      const [envRecord, configRecord] = stderrWrites.map((w) => JSON.parse(w));
      assert.deepEqual(Object.keys(configRecord).sort(), Object.keys(envRecord).sort(), 'stderr record keys match');
      assert.equal(configRecord.kind, envRecord.kind);
      assert.equal(configRecord.command, envRecord.command);

      const envTrail = readTrail(envProject);
      const configTrail = readTrail(configProject);
      assert.equal(configTrail.length, envTrail.length);
      for (let i = 0; i < envTrail.length; i += 1) {
        assert.deepEqual(Object.keys(configTrail[i]).sort(), Object.keys(envTrail[i]).sort(), `trail event ${i} keys match`);
        assert.deepEqual(configTrail[i].result, envTrail[i].result, `trail event ${i} result matches`);
        assert.equal(configTrail[i].command, envTrail[i].command);
      }
    });

    test('negative proof: absent, false, or malformed audit config injects no logger — no trail, no stderr line', (t) => {
      pinGateEnv(t);
      const fixtures = [
        ['no config.json', undefined],
        ['empty config', '{}'],
        ['audit.enabled false', JSON.stringify({ audit: { enabled: false } })],
        ['audit.enabled "true" (string)', JSON.stringify({ audit: { enabled: 'true' } })],
        ['unparseable config', '{"audit":{"enabled":true},}'],
      ];
      const stderrWrites = captureStderr(t);
      for (const [label, configText] of fixtures) {
        const tmp = makeProject(t, configText);
        const errors = dispatchOkThenUnknown(tmp);
        assert.equal(readTrail(tmp), null, `${label}: no audit trail may be written`);
        assert.deepEqual(errors, [{ message: 'Unknown missing. Available: ok', reason: 'sdk_unknown_command' }],
          `${label}: the error translation is unchanged`);
      }
      assert.deepEqual(stderrWrites, [], 'with observability off the seam writes nothing to stderr (no logger injected)');
    });
  });
}

// ────────────────────────────────────────────────────────────────────────
// Regression for #7452 / #7891: the audit opt-in and the audit trail belong to
// the project of the command (`--cwd`, or the project root above the current
// folder), not to the folder the process started in. GSD_AUDIT_ARGS=1 records
// the words after the subcommand.
// ────────────────────────────────────────────────────────────────────────
{
  const { describe, test } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { cleanup, createTempDir, runGsdTools, runGsdToolsCaptured } = require('./helpers.cjs');
  const { routeAuditOpen } = require('../gsd-core/bin/lib/audit-command-router.cjs');

  // Routers that routeCjsCommandFamily serves: each one dropped the project folder.
  const DROPPED = [
    ['eval', 'score'],
    ['init', 'progress'],
    ['phases', 'list'],
    ['planning', 'inspect'],
    ['roadmap', 'analyze'],
    ['validate', 'consistency'],
    ['verification', 'status', '1'],
    ['verify', 'phase-completeness', '1'],
  ];
  // These already gave the folder to the logger. They must stay correct.
  const KEPT = [
    ['state', 'json'],
    ['audit-open'],
    ['phase', 'next-decimal', '1'],
    ['intel', 'status'],
    ['quick-batch', 'status'],
  ];

  /** Remove every GSD_* variable of the caller for the duration of the test. */
  function pinEnv(t) {
    const saved = Object.entries(process.env).filter(([key]) => key.startsWith('GSD_'));
    for (const [key] of saved) delete process.env[key];
    t.after(() => {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith('GSD_')) delete process.env[key];
      }
      for (const [key, value] of saved) process.env[key] = value;
    });
  }

  function makeDir(t) {
    const dir = createTempDir('gsd-7891-');
    t.after(() => cleanup(dir));
    return dir;
  }

  function writeConfig(dir, enabled) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ audit: { enabled } }));
  }

  function makeProject(t, enabled) {
    const dir = makeDir(t);
    const planning = path.join(dir, '.planning');
    writeConfig(planning, enabled);
    fs.mkdirSync(path.join(planning, 'phases', '01-a'), { recursive: true });
    fs.writeFileSync(
      path.join(planning, 'ROADMAP.md'),
      '# Roadmap\n\n## Phases\n\n- [ ] **Phase 1: A**\n\n### Phase 1: A\n**Goal**: x\n',
    );
    fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n');
    return dir;
  }

  function readTrail(dir) {
    const trail = path.join(dir, '.planning', '.gsd-trace.jsonl');
    if (!fs.existsSync(trail)) return [];
    return fs.readFileSync(trail, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  }

  describe('command families write the audit trail of the command project (#7891)', () => {
    for (const command of [...DROPPED, ...KEPT]) {
      const name = command.join(' ');

      test(`${name}: --cwd from another folder records one line in that project`, (t) => {
        pinEnv(t);
        const project = makeProject(t, true);
        const elsewhere = makeDir(t);

        runGsdTools([...command, '--cwd', project], elsewhere);

        assert.equal(readTrail(project).length, 1);
        assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing is written in the start folder');
      });

      test(`${name}: an audited start folder does not record for a --cwd project with audit off`, (t) => {
        pinEnv(t);
        const start = makeProject(t, true);
        const target = makeProject(t, false);

        runGsdTools([...command, '--cwd', target], start);

        assert.equal(readTrail(start).length, 0);
        assert.equal(readTrail(target).length, 0);
      });

      test(`${name}: an audited --cwd project records although the start folder has audit off`, (t) => {
        pinEnv(t);
        const start = makeProject(t, false);
        const target = makeProject(t, true);

        runGsdTools([...command, '--cwd', target], start);

        assert.equal(readTrail(start).length, 0);
        assert.equal(readTrail(target).length, 1);
      });

      test(`${name}: a run from a subfolder records in the project root`, (t) => {
        pinEnv(t);
        const project = makeProject(t, true);
        const sub = path.join(project, 'sub', 'deep');
        fs.mkdirSync(sub, { recursive: true });

        runGsdTools(command, sub);

        assert.equal(readTrail(project).length, 1);
        assert.equal(fs.existsSync(path.join(sub, '.planning')), false, 'no stray .planning folder');
      });
    }

    for (const [rootEnabled, scopedEnabled, lines] of [[false, true, 1], [true, false, 0]]) {
      test(`--ws with --cwd: the workstream audit.enabled ${scopedEnabled} decides over the root ${rootEnabled}`, (t) => {
        pinEnv(t);
        const project = makeProject(t, rootEnabled);
        const workstream = path.join(project, '.planning', 'workstreams', 'alpha');
        writeConfig(workstream, scopedEnabled);
        fs.mkdirSync(path.join(workstream, 'phases'), { recursive: true });

        runGsdTools(['phases', 'list', '--ws', 'alpha', '--cwd', project], makeDir(t));

        assert.equal(readTrail(project).length, lines);
      });
    }
  });

  describe('the audit record names the command (#7891)', () => {
    for (const command of [...DROPPED, ...KEPT]) {
      const [family, sub = 'run'] = command;
      test(`${command.join(' ')}: command is "${family} ${sub}"`, (t) => {
        pinEnv(t);
        const project = makeProject(t, true);

        runGsdTools(command, project);

        assert.deepEqual(readTrail(project).map((event) => event.command), [`${family} ${sub}`]);
      });
    }
  });

  describe('audit-open records all words except the subcommand word (#7891)', () => {
    test('audit-open --json records the flag', (t) => {
      pinEnv(t);
      const project = makeProject(t, true);

      runGsdTools(['audit-open', '--json'], project, { GSD_AUDIT_ARGS: '1' });

      assert.deepEqual(readTrail(project).map((event) => event.args), [['--json']]);
    });

    // The router with a mock audit module: a real `acknowledge` with these values stops before the record.
    const cases = [
      [['acknowledge', '--category', 'x', '--milestone', 'y'], ['--category', 'x', '--milestone', 'y']],
      [['--category', 'acknowledge', 'acknowledge', '--milestone', 'y'], ['--category', 'acknowledge', '--milestone', 'y']],
    ];
    for (const [given, recorded] of cases) {
      test(`audit-open ${given.join(' ')}`, (t) => {
        pinEnv(t);
        process.env.GSD_AUDIT_ARGS = '1';
        const project = makeProject(t, true);
        const acknowledged = [];

        routeAuditOpen({
          args: ['audit-open', ...given],
          cwd: project,
          raw: false,
          error: (message) => assert.fail(message),
          _audit: { cmdAuditAcknowledge: (_ctx, args) => acknowledged.push(args) },
        });

        assert.deepEqual(acknowledged, [['audit-open', ...given]], 'the verb still reads the whole argv');
        assert.deepEqual(readTrail(project).map((event) => event.args), [recorded]);
      });
    }
  });

  describe('GSD_AUDIT_ARGS decides whether the record holds the arguments (#7891)', () => {
    const verbs = [
      [['phases', 'list', '--type', 'plans'], ['--type', 'plans']],
      [['state', 'get', 'Status'], ['Status']],
    ];

    for (const [command, words] of verbs) {
      const name = command.join(' ');

      test(`${name}: GSD_AUDIT_ARGS=1 records the words after the subcommand`, (t) => {
        pinEnv(t);
        const project = makeProject(t, true);

        runGsdTools(command, project, { GSD_AUDIT_ARGS: '1' });

        assert.deepEqual(readTrail(project).map((event) => event.args), [words]);
      });

      for (const value of [undefined, '', '0', 'true']) {
        test(`${name}: GSD_AUDIT_ARGS=${JSON.stringify(value)} records no args`, (t) => {
          pinEnv(t);
          const project = makeProject(t, true);

          runGsdTools(command, project, value === undefined ? {} : { GSD_AUDIT_ARGS: value });

          const trail = readTrail(project);
          assert.equal(trail.length, 1);
          assert.equal('args' in trail[0], false);
        });
      }
    }

    test('a dispatch error puts the same args in the stderr line and in the trail', (t) => {
      pinEnv(t);
      const project = makeProject(t, true);

      const result = runGsdToolsCaptured(['phases', 'bogus', 'word'], project, { GSD_AUDIT_ARGS: '1' });

      const records = result.stderr.split(/\r?\n/).filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
      assert.deepEqual(records.map((record) => record.args), [['word']]);
      assert.deepEqual(readTrail(project).map((event) => event.args), [['word']]);
    });

    test('with audit off GSD_AUDIT_ARGS=1 changes no output and writes no file', (t) => {
      pinEnv(t);
      const project = makeProject(t, false);

      const without = runGsdToolsCaptured(['phases', 'list'], project);
      const withArgs = runGsdToolsCaptured(['phases', 'list'], project, { GSD_AUDIT_ARGS: '1' });

      assert.deepEqual(withArgs, without);
      assert.equal(fs.existsSync(path.join(project, '.planning', '.gsd-trace.jsonl')), false);
    });
  });
}

// ─── #7891 row 10: a router that gives no project folder does not compile ────
//
// The oracle is the TypeScript compiler driven in-process against the repo's REAL
// tsconfig.build.json strictness (the method of tests/gate-evidence.test.cjs).
{
  const { describe, test, before } = require('node:test');
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const ts = require('typescript');

  const REPO_ROOT = path.join(__dirname, '..');
  const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'router-cwd-typing');
  const CONTROL = 'ok-router-with-cwd.cts';
  const MISSING_CWD = ['bad-cjs-router-without-cwd.cts', 'bad-hub-router-without-cwd.cts'];
  const NO_ARGUMENT = 'bad-logger-without-cwd.cts';
  /** TS2345: "Argument of type ... is not assignable to parameter of type ...". */
  const TS_ARGUMENT_NOT_ASSIGNABLE = 2345;
  /** TS2554: "Expected {0} arguments, but got {1}". */
  const TS_ARGUMENT_COUNT = 2554;

  describe('cjs-command-router-adapter: the project folder is required by the type (#7891)', () => {
    const byFixture = new Map([CONTROL, ...MISSING_CWD, NO_ARGUMENT].map((name) => [name, []]));
    const foreign = [];

    before(() => {
      const readConfig = ts.readConfigFile(path.join(REPO_ROOT, 'tsconfig.build.json'), ts.sys.readFile);
      assert.equal(readConfig.error, undefined, 'tsconfig.build.json must parse');
      const parsed = ts.parseJsonConfigFileContent(readConfig.config, ts.sys, REPO_ROOT);
      assert.deepEqual(parsed.errors, [], 'tsconfig.build.json must yield usable compiler options');
      const options = { ...parsed.options, noEmit: true, rootDir: undefined, outDir: undefined, incremental: false, tsBuildInfoFile: undefined };
      const program = ts.createProgram([...byFixture.keys()].map((name) => path.join(FIXTURE_DIR, name)), options);
      for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
        const name = diagnostic.file === undefined ? null : path.basename(diagnostic.file.fileName);
        if (name !== null && byFixture.has(name)) byFixture.get(name).push(diagnostic);
        else foreign.push(`${name}:${diagnostic.code}`);
      }
    });

    test('the control, with cwd, compiles clean', () => {
      assert.deepEqual(byFixture.get(CONTROL).map((d) => d.code), []);
    });

    for (const fixture of MISSING_CWD) {
      test(`${fixture} fails with one type error that names cwd`, () => {
        const diagnostics = byFixture.get(fixture);
        assert.deepEqual(diagnostics.map((d) => d.code), [TS_ARGUMENT_NOT_ASSIGNABLE]);
        assert.match(ts.flattenDiagnosticMessageText(diagnostics[0].messageText, '\n'), /'cwd'/);
      });
    }

    test(`${NO_ARGUMENT} fails: the logger has no default folder`, () => {
      assert.deepEqual(byFixture.get(NO_ARGUMENT).map((d) => d.code), [TS_ARGUMENT_COUNT]);
    });

    test('no diagnostic originates outside the fixtures', () => {
      assert.deepEqual(foreign, []);
    });
  });
}

// #7876: an unknown verb names the version of the tools and the update command, on a line of its own.
describe('#7876 an unknown verb names the version and the update command', () => {
  const ADDITION = /^gsd-core (\S+) does not have "([^"]*)"\. If the installed text is newer than the tools, update: npx -y @opengsd\/gsd-core@latest$/;
  const UNKNOWN = 'zz-no-such';
  // Every family that has subcommands: the registry specs with a dotted verb, and the capability command
  // families. `verbUniverse()` is not enough, it has no dotted name for many families.
  // These verbs have no subcommand, they read the next word as their own argument.
  const WORD_VERBS = new Set([
    'progress', 'stats', 'extract-messages', 'generate-claude-md', 'generate-claude-profile',
    'generate-dev-preferences', 'profile-questionnaire', 'profile-sample', 'scan-sessions', 'write-profile',
  ]);
  const FAMILIES = [...new Set([
    ...Object.keys(CLI_SURFACE).filter((verb) => verb.includes('.')).map((verb) => verb.split('.')[0]),
    ...Object.keys(commandFamilies),
  ])].filter((family) => !WORD_VERBS.has(family)).sort();
  // Their first line shows the syntax or their own words, not `Available:`.
  const OWN_FIRST_LINE = new Set(['audit-uat', 'claude-orchestration', 'init', 'review', 'review-lane', 'review-scope']);
  const hasControls = (text) => [...text].some((ch) => ch !== '\n' && (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127));

  function run(t, args) {
    const project = createTempProject('gsd-7876-verb-');
    t.after(() => cleanup(project));
    return runTools(args, project);
  }

  /** The last line of `text` is the addition: it names this version and the verb. */
  function assertAddition(text, verb) {
    const match = ADDITION.exec(text.split('\n').at(-1));
    assert.ok(match, `the last line names no version and update command: ${text}`);
    assert.equal(match[1], VERSION);
    assert.ok(match[2].includes(verb), `${match[2]} does not name ${verb}`);
  }

  test('control: the registry lists the families', () => {
    for (const family of ['phase', 'worktree', 'git', 'review', 'capability', 'intel', 'audit-uat']) {
      assert.ok(FAMILIES.includes(family), `${family} is not in ${FAMILIES.join(' ')}`);
    }
  });

  for (const args of [[UNKNOWN], ['query', UNKNOWN]]) {
    test(`unknown top-level verb as ${args.join(' ')}: status 1, empty stdout, the verb, version and update command`, (t) => {
      const result = run(t, args);
      assert.equal(result.exitCode, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /zz-no-such/);
      assertAddition(result.stderr, UNKNOWN);
    });
  }

  for (const family of FAMILIES) {
    test(`unknown verb in family ${family}: status 1, the list of verbs stays first, then the version line`, (t) => {
      const result = run(t, [family, UNKNOWN]);
      assert.equal(result.exitCode, 1, result.stderr);
      assert.match(result.stderr.split('\n')[0], /^Error: (Unknown |Usage: )/);
      assert.ok(result.stderr.split('\n')[0].includes(family), result.stderr);
      if (!OWN_FIRST_LINE.has(family)) assert.match(result.stderr, /Available:/);
      assertAddition(result.stderr, UNKNOWN);
    });

    test(`hostile verb in family ${family}: no raw control character and no forged line`, (t) => {
      const result = run(t, [family, 'zz\u001b[31m\u0007\u007f\nINJECTED']);
      assert.equal(result.exitCode, 1, result.stderr);
      assert.equal(hasControls(result.stderr), false, JSON.stringify(result.stderr));
      assert.deepEqual(result.stderr.split('\n').filter((line) => line.startsWith('INJECTED')), []);
    });

    test(`unknown verb in family ${family} with --json-errors: one JSON line, sdk_unknown_command, the version line`, (t) => {
      const result = run(t, [family, UNKNOWN, '--json-errors']);
      assert.equal(result.exitCode, 1, result.stderr);
      assert.equal(result.stderr.split('\n').length, 1, result.stderr);
      const envelope = JSON.parse(result.stderr);
      assert.equal(envelope.reason, ERROR_REASON.SDK_UNKNOWN_COMMAND);
      assertAddition(envelope.message, UNKNOWN);
    });
  }

  test('unknown top-level verb with --json-errors: one JSON line, sdk_unknown_command, the version line', (t) => {
    const result = run(t, [UNKNOWN, '--json-errors']);
    assert.equal(result.exitCode, 1, result.stderr);
    assert.equal(result.stderr.split('\n').length, 1, result.stderr);
    const envelope = JSON.parse(result.stderr);
    assert.equal(envelope.reason, ERROR_REASON.SDK_UNKNOWN_COMMAND);
    assertAddition(envelope.message, UNKNOWN);
  });

  for (const [name, args] of [
    ['an unknown flag of a known verb', ['phase', 'next-decimal', '1', '--zz-undeclared']],
    ['a missing argument', ['config-get']],
    ['a family with no subcommand', ['phase']],
    ['an absent --pick field', ['state', 'json', '--pick', 'zz_absent']],
  ]) {
    test(`${name}: an error with no version-and-update line`, (t) => {
      const result = run(t, args);
      assert.notEqual(result.exitCode, 0, result.stdout);
      assert.doesNotMatch(result.stderr, /does not have|@opengsd\/gsd-core@latest/);
    });
  }

  for (const [name, verb] of [
    ['control characters', 'zz\u001b[31m\u0007\u007f'],
    ['a newline', 'zz\nINJECTED'],
    ['300 characters', 'z'.repeat(300)],
  ]) {
    test(`hostile verb text with ${name}: the version line holds it as one escaped token`, (t) => {
      const result = run(t, [verb]);
      assert.equal(result.exitCode, 1, result.stderr);
      const added = result.stderr.split('\n').filter((line) => line.includes('does not have "'));
      assert.equal(added.length, 1, result.stderr);
      assert.equal(result.stderr.split('\n').at(-1), added[0]);
      const match = ADDITION.exec(added[0]);
      assert.ok(match, added[0]);
      const controls = [...match[2]].filter((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
      assert.deepEqual(controls, []);
      // The first line prints the verb too: it stays one line without control characters.
      assert.equal(hasControls(result.stderr), false, JSON.stringify(result.stderr));
      assert.equal(result.stderr.split('\n').length, 2, result.stderr);
    });
  }
});

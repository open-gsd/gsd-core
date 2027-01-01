/**
 * Tests for config-get --default flag (#1893)
 *
 * When --default <value> is passed, config-get should return the default
 * value (exit 0) instead of erroring (exit 1) when the key is absent.
 * When the key IS present, --default should be ignored and the real value
 * returned.
 */

'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { cleanup, captureFdSync } = require('./helpers.cjs');
const { isolatedEnv, withHome } = require('./helpers/isolated-env.cjs');

/**
 * A `config-get` CLI call with a deliberately pathological 50KB key,
 * proving the call fails safely without hanging -- distinct from
 * PROBE_TIMEOUT_MS's plain-query class (15000ms) despite the shared file,
 * since this site is specifically testing pathological-input tolerance.
 */
const LONG_KEY_CLI_TIMEOUT_MS = 8000;

// In-process invocation, not execFileSync: cmdConfigGet is a pure CJS
// function reachable without spawning `node` as a child. The prior
// execFileSync(..., { timeout: 5000 }) raced a real subprocess's startup
// (full node boot + gsd-tools.cjs's large eager require graph — capability
// registry, phase/roadmap/agent/check/task routers, verify.cjs,
// cli-skew-check, findProjectRoot, etc.) against a fixed 5s wall clock, with
// no retry. Under Docker host contention that wall clock loses
// nondeterministically (ETIMEDOUT) — a test-harness race, not a product
// defect. bin/lib/config.cjs requires none of that dispatcher machinery, so
// calling cmdConfigGet directly removes the subprocess-spawn cost and the
// wall-clock race entirely: no timeout of any size can flake this.
const config = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'config.cjs'));
// io.cjs owns error()/output() and the JSON-error-mode toggle. cmdConfigGet's `error`
// is bound to io.error at load, so we drive io directly to (a) get structured stderr
// we can assert a typed `reason` on, and (b) restore the mode after each error probe.
const io = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'io.cjs'));
// ADR-3889: error() throws ExitError instead of calling process.exit()
// directly. The `runExpectError`/`runInProcessAt`/`runScopedExpectError`
// harnesses below now catch ExitError directly rather than mocking
// process.exit with a throwable sentinel — mocking process.exit no longer
// observes anything, since error() never calls it.
const { ExitError } = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'cli-exit.cjs'));
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

/**
 * cmdConfigGet's error() path (gsd-core/bin/lib/io.cjs) now throws ExitError
 * directly (ADR-3889) instead of calling process.exit(1). The harnesses below
 * catch that ExitError directly — no process.exit mock / throwable sentinel
 * is needed anymore.
 *
 * cmdConfigGet's "no config.json" branch sits inside a try/catch that used to
 * reclassify any throw NOT starting with "No config.json" as a parse failure.
 * Because an ExitError carries no message (`.message` defaults to
 * "process exit 1"), that message-sniffing check could never match it — a
 * real production bug this PR also fixes at src/config.cts (an unconditional
 * `instanceof ExitError` re-throw now guards it). The `writeCount === 1`
 * assertion in these harnesses is what would have caught it: a
 * fall-through-and-reclassify shows up as a second stderr write.
 */

/**
 * bin/lib/io.cjs's output()/error() write directly to the raw fd (1 or 2)
 * via fs.writeSync — they bypass console.log entirely, so
 * tests/helpers.cjs's captureConsole() cannot observe them (see
 * tests/io.test.cjs: "output() writes directly to fd 1"). Monkeypatch
 * fs.writeSync itself — save the original, override, restore in a finally,
 * the project's standard IO capture/fault-injection seam — to capture what
 * would have hit the fd.
 */
function captureFdWrite(fd, fn) {
  return captureFdSync(fd, fn);
}

/**
 * Parse a CLI-style config-get argv (mirrors gsd-core/bin/gsd-tools.cjs's
 * 'config-get' case: key is args[1], optional --default <value>, optional
 * --raw) into cmdConfigGet's positional params. Keeps the test bodies below
 * expressed in the same CLI-args vocabulary they always were.
 */
// #5933 note: this test-local mirror predates the shipped parser's refusal of a
// missing or `--`-led --default value, and maps a missing value to ''. It feeds
// cmdConfigGet directly and bypasses main()'s validation, so it must not be used
// to assert CLI-refused behavior; tests/default-flag.test.cjs is the authority
// for that contract.
function parseConfigGetArgs(args) {
  const rest = args.slice(1); // drop the leading 'config-get'
  let raw = false;
  let defaultValue;
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--raw') { raw = true; continue; }
    if (rest[i] === '--default') { defaultValue = rest[i + 1] ?? ''; i++; continue; }
    positional.push(rest[i]);
  }
  return { keyPath: positional[0], raw, defaultValue };
}

describe('config-get --default flag (#1893)', () => {
  let tmpDir;
  let planningDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-config-default-'));
    planningDir = path.join(tmpDir, '.planning');
    fs.mkdirSync(planningDir, { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function run(...args) {
    const { keyPath, raw, defaultValue } = parseConfigGetArgs(args);
    const out = captureFdWrite(1, () => {
      config.cmdConfigGet(stubProjectContext(tmpDir), keyPath, raw, defaultValue);
    });
    return out.trim();
  }

  function runRaw(...args) {
    return run(...args, '--raw');
  }

  function runExpectError(...args) {
    const { keyPath, raw, defaultValue } = parseConfigGetArgs(args);
    const origWriteSync = fs.writeSync;
    io.setJsonErrorMode(true); // structured stderr line lets the payload carry the reason
    let writeCount = 0;
    let stderr = '';
    fs.writeSync = (fd, ...rest) => {
      if (fd !== 2) return origWriteSync.call(fs, fd, ...rest);
      writeCount++;
      const [data, offset = 0, length] = rest;
      const chunk = Buffer.isBuffer(data)
        ? data.subarray(offset, offset + (length ?? data.length - offset)).toString('utf8')
        : String(data);
      stderr += chunk;
      return Buffer.byteLength(chunk);
    };
    const lastError = () => {
      const parts = stderr.split('\n').filter(Boolean);
      try { return JSON.parse(parts[parts.length - 1]); } catch { return {}; }
    };
    // ADR-3889: error() now throws ExitError directly (rather than calling
    // process.exit()), so the real termination contract is caught here
    // instead of via a process.exit mock.
    let exitCode;
    try {
      config.cmdConfigGet(stubProjectContext(tmpDir), keyPath, raw, defaultValue);
      assert.fail('expected cmdConfigGet to throw ExitError');
    } catch (e) {
      if (!(e instanceof ExitError)) throw e;
      exitCode = e.code;
    } finally {
      fs.writeSync = origWriteSync;
      io.setJsonErrorMode(false);
    }
    assert.ok(exitCode !== 0 && exitCode !== undefined, 'Expected non-zero exit code');
    // Faithfulness guard: error() must fire exactly once. A count of 2 means
    // the guard's ExitError was caught by a message-sniffing catch and
    // reclassified into a 2nd error() call (the exact Part-2 defect class —
    // an ExitError has no message, so `.message.startsWith(...)` conditions
    // never match it and it falls through to a wrong, generic branch).
    assert.equal(writeCount, 1, 'error() must fire exactly once');
    const payload = lastError();
    return { status: exitCode, reason: payload.reason, message: payload.message, stderr };
  }

  test('absent key without --default errors', () => {
    fs.writeFileSync(path.join(planningDir, 'config.json'), '{}');
    const { reason } = runExpectError('config-get', 'nonexistent.key', '--raw');
    assert.equal(reason, io.ERROR_REASON.CONFIG_KEY_NOT_FOUND, 'absent key must report CONFIG_KEY_NOT_FOUND');
  });

  test('absent key with --default returns default value', () => {
    fs.writeFileSync(path.join(planningDir, 'config.json'), '{}');
    const result = runRaw('config-get', 'nonexistent.key', '--default', 'fallback');
    assert.equal(result, 'fallback');
  });

  test('absent key with --default "" returns empty string', () => {
    fs.writeFileSync(path.join(planningDir, 'config.json'), '{}');
    const result = runRaw('config-get', 'nonexistent.key', '--default', '');
    assert.equal(result, '');
  });

  test('present key with --default returns real value (ignores default)', () => {
    fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({
      workflow: { discuss_mode: 'adaptive' }
    }));
    const result = runRaw('config-get', 'workflow.discuss_mode', '--default', 'ignored');
    assert.equal(result, 'adaptive');
  });

  test('nested absent key with --default returns default', () => {
    fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({
      workflow: {}
    }));
    const result = runRaw('config-get', 'workflow.deep.missing.key', '--default', 'safe');
    assert.equal(result, 'safe');
  });

  test('missing config.json with --default returns default', () => {
    // No config.json written
    const result = runRaw('config-get', 'any.key', '--default', 'no-config');
    assert.equal(result, 'no-config');
  });

  test('missing config.json without --default errors', () => {
    // No config.json written
    const { reason } = runExpectError('config-get', 'any.key', '--raw');
    assert.equal(reason, io.ERROR_REASON.CONFIG_NO_FILE, 'missing config.json must report CONFIG_NO_FILE');
  });

  test('--default works with JSON output (no --raw)', () => {
    fs.writeFileSync(path.join(planningDir, 'config.json'), '{}');
    const result = run('config-get', 'missing.key', '--default', 'json-test');
    const parsed = JSON.parse(result);
    assert.equal(parsed, 'json-test');
  });
});

// ────────────────────────────────────────────────────────────────────────
// #2256 — config-get was blind to capability-registry configSchema defaults.
//
// cmdConfigGet's three absent-key branches (no-config-file, mid-traversal
// non-object, final-undefined) only consulted the 4-key SCHEMA_DEFAULTS map
// before erroring "Key not found". The capability registry declares ~42
// configSchema defaults (e.g. workflow.security_enforcement -> true) that
// resolveConfigKey's Level 4 (capability-activation.cts) already honors at
// runtime — so `query config-get` could disagree with the runtime about the
// effective value of an absent key. Fix: cmdConfigGet now also consults
// getCapabilityConfigSchema(cwd) via a resolveSchemaDefault() helper before
// erroring.
// ────────────────────────────────────────────────────────────────────────
{
  const configSchemaMod = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'config-schema.cjs'));
  // Repo idiom for property tests (matches config-schema.property.test.cjs):
  // require the shared seeded/bounded wrapper, not bare 'fast-check', so this
  // property run is deterministic across CI (seed 42) rather than fuzzing with
  // a fresh random seed on every invocation.
  const fc = require('./helpers/fast-check-setup.cjs');

  describe('config-get registry configSchema defaults (#2256)', () => {
    let tmpDir;
    let planningDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-config-2256-'));
      planningDir = path.join(tmpDir, '.planning');
    });

    afterEach(() => {
      cleanup(tmpDir);
    });

    function run(...args) {
      const { keyPath, raw, defaultValue } = parseConfigGetArgs(args);
      const out = captureFdWrite(1, () => {
        config.cmdConfigGet(stubProjectContext(tmpDir), keyPath, raw, defaultValue);
      });
      return out.trim();
    }

    function runRaw(...args) {
      return run(...args, '--raw');
    }

    function runExpectError(...args) {
      const { keyPath, raw, defaultValue } = parseConfigGetArgs(args);
      io.setJsonErrorMode(true);
      let exitCode;
      let stderr;
      try {
        stderr = captureFdSync(2, () => {
          try {
            config.cmdConfigGet(stubProjectContext(tmpDir), keyPath, raw, defaultValue);
            assert.fail('expected cmdConfigGet to throw ExitError');
          } catch (e) {
            if (!(e instanceof ExitError)) throw e;
            exitCode = e.code;
          }
        });
      } finally {
        io.setJsonErrorMode(false);
      }
      const lines = stderr.split('\n').filter(Boolean);
      const lastError = () => {
        try { return JSON.parse(lines[lines.length - 1]); } catch { return {}; }
      };
      assert.ok(exitCode !== 0 && exitCode !== undefined, 'Expected non-zero exit code');
      assert.equal(lines.length, 1, 'error() must emit exactly one stderr line');
      const payload = lastError();
      return { status: exitCode, reason: payload.reason, message: payload.message, stderr };
    }

    // Pull the real registry defaults instead of hardcoding a guess, so this
    // test tracks the registry rather than pinning a stale snapshot of it.
    const capSchema = configSchemaMod.getCapabilityConfigSchema();
    const securityEnforcementDefault = capSchema['workflow.security_enforcement']?.default;
    const securityBlockOnDefault = capSchema['workflow.security_block_on']?.default;
    const securityAsvsLevelDefault = capSchema['workflow.security_asvs_level']?.default;

    test('primary: no config.json — registry-defaulted boolean key resolves via --raw (not "Key not found")', () => {
      // No .planning dir at all — the no-config-file branch (branch 1).
      assert.equal(fs.existsSync(planningDir), false, 'pre-check: no .planning dir');
      assert.equal(securityEnforcementDefault, true, 'pre-check: registry default for workflow.security_enforcement is true');
      const result = runRaw('config-get', 'workflow.security_enforcement');
      assert.equal(result, 'true', 'must return the registry default, not error');
    });

    test('no config.json — registry-defaulted enum key resolves to its registry default', () => {
      assert.equal(fs.existsSync(planningDir), false, 'pre-check: no .planning dir');
      assert.equal(typeof securityBlockOnDefault, 'string');
      const result = runRaw('config-get', 'workflow.security_block_on');
      assert.equal(result, securityBlockOnDefault);
    });

    test('no config.json — registry-defaulted number key resolves to its registry default', () => {
      assert.equal(fs.existsSync(planningDir), false, 'pre-check: no .planning dir');
      assert.equal(typeof securityAsvsLevelDefault, 'number');
      const result = runRaw('config-get', 'workflow.security_asvs_level');
      assert.equal(result, String(securityAsvsLevelDefault));
    });

    test('config.json exists but key is absent after full traversal — registry default still resolves (final-undefined branch)', () => {
      // keys = ['workflow', 'security_enforcement']. First segment traverses
      // into a real object ({ auto_advance: false }); the second segment is
      // simply absent from it, so the loop completes and `current` comes out
      // undefined — this is the FINAL-undefined branch (branch 3), not
      // mid-traversal (branch 2 fires only when an INTERMEDIATE segment is a
      // non-object scalar; see the dedicated mid-traversal test below).
      fs.mkdirSync(planningDir, { recursive: true });
      fs.writeFileSync(
        path.join(planningDir, 'config.json'),
        JSON.stringify({ workflow: { auto_advance: false } }),
      );
      const result = runRaw('config-get', 'workflow.security_enforcement');
      assert.equal(result, 'true');
    });

    test('config.json has a non-object intermediate segment — registry default still resolves (true mid-traversal branch)', () => {
      // keys = ['workflow', 'security_enforcement']. `workflow` itself is a
      // boolean scalar, not an object, so the SECOND loop iteration's guard
      // (`typeof current !== 'object'`) fires before any further descent —
      // this is the genuine mid-traversal branch (branch 2).
      fs.mkdirSync(planningDir, { recursive: true });
      fs.writeFileSync(
        path.join(planningDir, 'config.json'),
        JSON.stringify({ workflow: true }),
      );
      const result = runRaw('config-get', 'workflow.security_enforcement');
      assert.equal(result, 'true');
    });

    test('legacy SCHEMA_DEFAULTS key still resolves unchanged (context_window -> 200000)', () => {
      fs.mkdirSync(planningDir, { recursive: true });
      fs.writeFileSync(
        path.join(planningDir, 'config.json'),
        JSON.stringify({ workflow: { auto_advance: false } }),
      );
      const result = runRaw('config-get', 'context_window');
      assert.equal(result, '200000');
    });

    test('--default flag still wins over the registry default for an absent registry key', () => {
      const result = runRaw('config-get', 'workflow.security_enforcement', '--default', 'flag-wins');
      assert.equal(result, 'flag-wins');
    });

    test('a genuinely unknown, non-registry, non-legacy key still errors "Key not found" (rc1) when config.json exists', () => {
      // config.json must exist here: with NO config.json, cmdConfigGet's
      // no-config-file branch fires first and reports CONFIG_NO_FILE before
      // ever reaching the traversal path's CONFIG_KEY_NOT_FOUND check (see
      // the dedicated no-config-file test below for that branch). Writing a
      // config.json here routes the unknown key through the real traversal
      // path so this test actually exercises "unknown key found not
      // permissive", not "no config file yet".
      fs.mkdirSync(planningDir, { recursive: true });
      fs.writeFileSync(
        path.join(planningDir, 'config.json'),
        JSON.stringify({ workflow: { auto_advance: true } }),
      );
      const { status, reason } = runExpectError('config-get', 'nonsense.totally_made_up_key', '--raw');
      assert.equal(status, 1);
      assert.equal(reason, io.ERROR_REASON.CONFIG_KEY_NOT_FOUND, 'unknown key must not become permissive');
    });

    test('a genuinely unknown, non-registry, non-legacy key with NO config.json errors "No config.json found" (rc1)', () => {
      // Pins the actual (distinct) behavior of the no-config-file branch:
      // an unrecognized key with no config file at all legitimately reports
      // CONFIG_NO_FILE — it never reaches the CONFIG_KEY_NOT_FOUND check,
      // because that check lives in the traversal path which only runs once
      // a config object exists (or a default/schema-default short-circuits
      // first). A registry-defaulted key in this same no-file scenario
      // instead resolves its default (see the "primary" test above) — the
      // two behaviors are complementary and both worth locking in.
      assert.equal(fs.existsSync(planningDir), false, 'pre-check: no .planning dir');
      const { status, reason } = runExpectError('config-get', 'nonsense.totally_made_up_key', '--raw');
      assert.equal(status, 1);
      assert.equal(reason, io.ERROR_REASON.CONFIG_NO_FILE, 'no config file at all must report CONFIG_NO_FILE');
    });

    // ── Prototype-pollution guard: bracket-access traversal on a plain
    // object walks the JS prototype chain, so an unqualified `current[key]`
    // could resolve '__proto__' / 'constructor' / 'hasOwnProperty' to their
    // inherited Object.prototype values instead of correctly reporting them
    // absent. cmdConfigGet's traversal loop gates each descent on
    // Object.prototype.hasOwnProperty.call(current, key) precisely to close
    // this off; these tests pin that it stays closed.
    for (const protoKey of ['__proto__', 'constructor']) {
      test(`config-get ${protoKey} with no config.json errors safely (does not resolve Object.prototype/Function)`, () => {
        assert.equal(fs.existsSync(planningDir), false, 'pre-check: no .planning dir');
        const { status, reason } = runExpectError('config-get', protoKey, '--raw');
        assert.equal(status, 1);
        // No config.json at all -> the no-config-file branch fires first
        // (same as any other absent, non-registry key); the important
        // invariant is that it errors rc1 and never leaks a prototype
        // object/function representation at rc0.
        assert.equal(reason, io.ERROR_REASON.CONFIG_NO_FILE);
      });

      test(`config-get ${protoKey} with config.json present errors "Key not found" (does not walk the prototype chain)`, () => {
        fs.mkdirSync(planningDir, { recursive: true });
        fs.writeFileSync(
          path.join(planningDir, 'config.json'),
          JSON.stringify({ workflow: { auto_advance: true } }),
        );
        const { status, reason } = runExpectError('config-get', protoKey, '--raw');
        assert.equal(status, 1);
        assert.equal(reason, io.ERROR_REASON.CONFIG_KEY_NOT_FOUND,
          `${protoKey} must not resolve via the prototype chain`);
      });
    }

    test('config-get hasOwnProperty (a nested Object.prototype method name) errors "Key not found", not the inherited function', () => {
      fs.mkdirSync(planningDir, { recursive: true });
      fs.writeFileSync(
        path.join(planningDir, 'config.json'),
        JSON.stringify({ workflow: { auto_advance: true } }),
      );
      const { status, reason } = runExpectError('config-get', 'hasOwnProperty', '--raw');
      assert.equal(status, 1);
      assert.equal(reason, io.ERROR_REASON.CONFIG_KEY_NOT_FOUND);
    });

    // ── Secret-masking on the resolved-default path (finding #4). No
    // first-party registry key is both secret-named and schema-defaulted,
    // and getCapabilityConfigSchema(cwd) is not fixture-injectable from a
    // black-box test (it composes from real installed-capability discovery
    // under `cwd`, not a seam this test can substitute). The reachable,
    // faithful-to-production seam is `--default` on a secret-named key path:
    // cmdConfigGet's `hasDefault` branches sit in the exact same absent-key
    // position as the resolveSchemaDefault() branches and must apply the
    // identical isSecretKey()/maskSecret() masking — this exercises that the
    // masking invariant is real and observable at the CLI-args level, not
    // merely aspirational in the resolveSchemaDefault plumbing.
    test('secret-named key resolved via --default is masked, not echoed in plaintext', () => {
      // 'brave_search' is a real entry in SECRET_CONFIG_KEYS (src/secrets.cts) —
      // the same isSecretKey() gate emitResolvedDefault() applies.
      const result = runRaw('config-get', 'brave_search', '--default', 'sk-plaintext-should-not-leak');
      assert.notEqual(result, 'sk-plaintext-should-not-leak', 'a secret-named key must never echo its raw value');
      assert.match(result, /\*/, 'masked secret output should contain masking characters');
    });

    // ── Property test: dotted-key traversal safety contract ────────────────
    //
    // Runs cmdConfigGet fully in-process against an ISOLATED temp dir created
    // fresh for every fc run (unique mkdtemp per run body, cleaned up in a
    // finally — no shared/leaked state across runs).
    function runInProcessAt(dir, keyPath) {
      const origWriteSync = fs.writeSync;
      io.setJsonErrorMode(true);
      let stdout = '';
      let stderr = '';
      let exitCode = 0;
      let exited = false;
      fs.writeSync = (fd, ...rest) => {
        const [data, offset = 0, length] = rest;
        const chunk = Buffer.isBuffer(data)
          ? data.subarray(offset, offset + (length ?? data.length - offset)).toString('utf8')
          : String(data);
        if (fd === 1) stdout += chunk;
        else if (fd === 2) stderr += chunk;
        return Buffer.byteLength(chunk);
      };
      // ADR-3889: error() throws ExitError directly; catch it here rather
      // than mocking process.exit.
      try {
        config.cmdConfigGet(stubProjectContext(dir), keyPath, true, undefined);
      } catch (e) {
        if (!(e instanceof ExitError)) throw e;
        exited = true;
        exitCode = e.code;
      } finally {
        fs.writeSync = origWriteSync;
        io.setJsonErrorMode(false);
      }
      let reason = null;
      if (exited) {
        const parts = stderr.split('\n').filter(Boolean);
        try { reason = JSON.parse(parts[parts.length - 1]).reason; } catch { /* no structured payload */ }
      }
      return { exited, exitCode, stdout: stdout.trim(), reason };
    }

    test('property: dotted-key traversal never resolves a value sourced from the JS prototype chain', () => {
      const PROTO_MEMBER_NAMES = ['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf', 'isPrototypeOf'];
      const randomSegmentArb = fc.stringMatching(/^[a-z][a-z0-9_]{0,8}$/);
      const segmentArb = fc.oneof(fc.constantFrom(...PROTO_MEMBER_NAMES), randomSegmentArb);
      // Every generated path is FORCED to include at least one prototype-member
      // segment (interleaved with 0-4 random segments). That guarantees the
      // full dotted path can never equal a real SCHEMA_DEFAULTS or
      // capability-registry key: none of those keys have a segment literally
      // named '__proto__' / 'constructor' / etc., so equality would require
      // every segment to match, which a proto-member segment rules out. That
      // means any rc0 resolution below can ONLY be explained by a genuine
      // own-property value present in the written config.json — never by the
      // legitimate schema-default fallback, and never by the prototype chain.
      const keyPathArb = fc.tuple(
        fc.array(segmentArb, { maxLength: 2 }),
        fc.constantFrom(...PROTO_MEMBER_NAMES),
        fc.array(segmentArb, { maxLength: 2 }),
      ).map(([before, proto, after]) => [...before, proto, ...after].join('.'));

      // Own-property-gated reference traversal — mirrors src/config.cts's
      // fixed cmdConfigGet traversal loop exactly (Object.prototype.hasOwnProperty.call
      // gate at every descent), so "expected" reflects only genuinely-present
      // config data, never anything reachable only via the prototype chain.
      function safeOwnTraverse(obj, dottedPath) {
        let current = obj;
        for (const seg of dottedPath.split('.')) {
          if (current === undefined || current === null || typeof current !== 'object') return { found: false };
          if (!Object.prototype.hasOwnProperty.call(current, seg)) return { found: false };
          current = current[seg];
        }
        if (current === undefined) return { found: false };
        return { found: true, value: current };
      }

      // Leaf value planted at the end of a genuine own-property chain (see
      // "plant" below). JSON-safe scalars only — this exercises the "found"
      // branch with values of several distinct typeof()s, including the
      // `null` edge case (a real, resolvable value, distinct from "absent").
      const leafValueArb = fc.oneof(fc.boolean(), fc.integer(), fc.string({ maxLength: 20 }), fc.constant(null));

      fc.assert(
        fc.property(
          keyPathArb,
          fc.boolean(),
          leafValueArb,
          fc.object({ maxDepth: 3 }),
          (keyPath, plant, leafValue, backgroundObj) => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-proto-prop-'));
            try {
              fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });

              let configObj;
              if (plant) {
                // Deliberately construct a config object where `keyPath` IS a
                // genuine own-property chain terminating at `leafValue` — via
                // COMPUTED property syntax `{ [seg]: nested }`, which (unlike
                // `obj.__proto__ = v` / `obj['__proto__'] = v`) is NOT
                // Annex-B-special-cased and always defines a real own data
                // property, even when `seg === '__proto__'`. This is the
                // same mechanism JSON.parse uses for a literal "__proto__"
                // key in committed JSON, so it models a real project config.
                const segments = keyPath.split('.');
                let nested = leafValue;
                for (let i = segments.length - 1; i >= 0; i--) {
                  nested = { [segments[i]]: nested };
                }
                configObj = nested;
              } else {
                // Independent random object — keyPath is (overwhelmingly)
                // absent from it, exercising the safe-error side.
                configObj = backgroundObj;
              }

              const serialized = JSON.stringify(configObj ?? {});
              fs.writeFileSync(path.join(dir, '.planning', 'config.json'), serialized);
              // Reference expectation is computed from the SAME round-tripped
              // JSON cmdConfigGet itself reads back (JSON.stringify then
              // JSON.parse), so it reflects exactly what fs.readFileSync +
              // JSON.parse produced.
              const roundTripped = JSON.parse(serialized);
              const expected = safeOwnTraverse(roundTripped, keyPath);

              const result = runInProcessAt(dir, keyPath);

              if (result.exited) {
                assert.equal(result.exitCode, 1, `keyPath=${JSON.stringify(keyPath)} exited non-1`);
                assert.ok(
                  result.reason === io.ERROR_REASON.CONFIG_KEY_NOT_FOUND
                    || result.reason === io.ERROR_REASON.CONFIG_NO_FILE,
                  `keyPath=${JSON.stringify(keyPath)} errored with unexpected reason=${result.reason}`,
                );
                // A planted path must NEVER fail to resolve — if it did, that
                // would itself be a defect (own data lost/misread), distinct
                // from the prototype-leak contract but still worth pinning.
                assert.equal(plant, false, `planted own-property path ${JSON.stringify(keyPath)} unexpectedly errored`);
              } else {
                // rc0 — the guaranteed proto-member segment rules out both the
                // SCHEMA_DEFAULTS and capability-registry fallback paths, so
                // the ONLY legitimate explanation for a success here is a
                // genuine own-property value actually present in config.json.
                assert.ok(
                  expected.found,
                  `rc0 for keyPath=${JSON.stringify(keyPath)} but no own-reachable value exists in the ` +
                  `written config — possible prototype-chain leak (stdout=${JSON.stringify(result.stdout)})`,
                );
                assert.equal(result.stdout, String(expected.value));
              }
            } finally {
              cleanup(dir);
            }
          },
        ),
        // Bounded below the shared 200-run default (config-schema.property.test.cjs's
        // global fc.configureGlobal) because each run does real filesystem I/O
        // (mkdtemp + write + rm) rather than pure in-memory computation.
        { numRuns: 60 },
      );
    });

    test('absent git.protected_branches has no schema default ((none) per docs)', () => {
      fs.mkdirSync(planningDir, { recursive: true });
      fs.writeFileSync(path.join(planningDir, 'config.json'), '{}');
      const { reason } = runExpectError('config-get', 'git.protected_branches');
      assert.equal(reason, io.ERROR_REASON.CONFIG_KEY_NOT_FOUND);
      const fallback = runRaw('config-get', 'git.protected_branches', '--default', '["main"]');
      assert.equal(fallback, '["main"]');
    });
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2798-context-window-config-key.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2798-context-window-config-key (consolidation epic #1969 B3 #1972)", () => {
/**
 * Regression test for bug #2798
 *
 * `gsd-sdk query config-set context_window <n>` was rejected with
 * "Unknown config key: context_window" because context_window was missing
 * from VALID_CONFIG_KEYS in sdk/src/query/config-schema.ts.
 *
 * The fix added 'context_window' to the allowlist.
 * This test prevents future drift where the key gets accidentally removed.
 */

'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempProject, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const SDK_CLI = path.join(REPO_ROOT, 'sdk', 'dist', 'cli.js');

function runConfigSet(key, value, projectDir) {
  const argv = ['query', 'config-set', key, String(value), '--project-dir', projectDir];
  const result = runNode([SDK_CLI, ...argv], {
    env: { ...process.env, GSD_SESSION_KEY: '' },
  });
  let json = null;
  try { json = JSON.parse(result.stdout.trim()); } catch { /* ok */ }
  return { exitCode: result.exitCode, json };
}

describe('bug-2798: context_window is a valid config key', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-test-2798-');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ mode: 'balanced' })
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('config-set context_window succeeds (not rejected as unknown key)', (t) => {
    if (!fs.existsSync(SDK_CLI)) {
      t.skip('sdk/dist/cli.js not built — run `cd sdk && npm run build` to enable this integration test');
      return;
    }
    const result = runConfigSet('context_window', 1000000, tmpDir);

    assert.strictEqual(result.exitCode, 0, 'should exit 0 (key is valid)');
    assert.ok(result.json !== null, 'should emit JSON');
    assert.strictEqual(result.json?.updated, true, 'updated should be true');
    assert.strictEqual(result.json?.key, 'context_window');
  });

  test('context_window value is written to config.json', (t) => {
    if (!fs.existsSync(SDK_CLI)) {
      t.skip('sdk/dist/cli.js not built — run `cd sdk && npm run build` to enable this integration test');
      return;
    }
    runConfigSet('context_window', 500000, tmpDir);

    const config = JSON.parse(
      fs.readFileSync(path.join(tmpDir, '.planning', 'config.json'), 'utf-8')
    );
    assert.strictEqual(config.context_window, 500000, 'context_window should be persisted');
  });

  test('config-schema CJS and SDK allowlists both include context_window', (t) => {
    if (!fs.existsSync(path.join(REPO_ROOT, 'sdk', 'dist', 'query', 'config-schema.js'))) {
      t.skip('sdk/dist/query/config-schema.js not built — run `cd sdk && npm run build` to enable this integration test');
      return;
    }
    const cjsSchema = require(path.join(REPO_ROOT, 'gsd-core', 'bin', 'lib', 'config-schema.cjs'));
    const sdkSchema = require(path.join(REPO_ROOT, 'sdk', 'dist', 'query', 'config-schema.js'));

    assert.ok(
      cjsSchema.VALID_CONFIG_KEYS.has('context_window'),
      'CJS VALID_CONFIG_KEYS must include context_window'
    );
    assert.ok(
      sdkSchema.VALID_CONFIG_KEYS.has('context_window'),
      'SDK VALID_CONFIG_KEYS must include context_window'
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2943-config-get-context-window-default.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2943-config-get-context-window-default (consolidation epic #1969 B3 #1972)", () => {
/**
 * Regression test for bug #2943
 *
 * `gsd-tools.cjs config-get context_window` (and the SDK equivalent) threw
 * "Key not found: context_window" when the key was absent from config.json,
 * even though context_window has a documented schema default of 200000.
 *
 * Fix: `cmdConfigGet` in bin/lib/config.cjs now consults a SCHEMA_DEFAULTS map
 * before emitting "Key not found", so schema-defaulted keys always return the
 * default value (exit 0) when not explicitly set in the project config.
 */

'use strict';

// Migrated to typed-IR (#2974): the previous shape grepped stderr/stdout for
// "Key not found"; now the test passes `--json-errors` to gsd-tools and
// asserts on the structured `reason` code (a frozen-enum value from
// `core.cjs::ERROR_REASON`). Exit code is also a typed signal — together
// they fully discriminate the failure class.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { runNode: runNodeSeam, OUTCOME } = require('./helpers/process-seam.cjs');

const GSD_TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
const { ERROR_REASON } = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'io.cjs'));
const { cleanup } = require('./helpers.cjs');

describe('bug-2943: config-get returns schema default for context_window', () => {
  let tmpDir;
  let planningDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-test-2943-'));
    planningDir = path.join(tmpDir, '.planning');
    fs.mkdirSync(planningDir, { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /**
   * Run config-get with optional extra args. Returns { exitCode, stdout, stderr }.
   * Uses --raw so we get the plain scalar value, not JSON-wrapped.
   */
  function runConfigGet(keyPath, extraArgs = []) {
    const args = [GSD_TOOLS, 'config-get', keyPath, '--raw', '--cwd', tmpDir, ...extraArgs];
    // Windows/Node 22 under --test-concurrency=4 can starve subprocess slots when
    // sharing a wave with bug-2760-codex-install (8–15s install subtests). 15s covers
    // observed worst case (13.5s) with headroom.
    const r = runNodeSeam(args);
    // The legacy try/catch turned a timeout into exit 1 with empty output; assert
    // the outcome so a timeout or spawn failure never reads as a plain exit-code mismatch.
    assert.strictEqual(r.outcome, OUTCOME.EXITED, r.summary);
    const exitCode = r.exitCode;
    const stdout = r.stdout;
    const stderr = r.stderr;
    return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
  }

  test('returns "200000" (exit 0) when context_window absent from config.json', () => {
    // Fixture A: config with unrelated keys, no context_window
    fs.writeFileSync(
      path.join(planningDir, 'config.json'),
      JSON.stringify({ workflow: { auto_advance: false } })
    );

    const result = runConfigGet('context_window');

    assert.strictEqual(result.exitCode, 0, 'should exit 0 (schema default applied)');
    assert.strictEqual(result.stdout, '200000', 'should return schema default of 200000');
  });

  test('returns configured value when context_window is explicitly set', () => {
    // Fixture B: config has context_window: 1000000
    fs.writeFileSync(
      path.join(planningDir, 'config.json'),
      JSON.stringify({ context_window: 1000000 })
    );

    const result = runConfigGet('context_window');

    assert.strictEqual(result.exitCode, 0, 'should exit 0 for found key');
    assert.strictEqual(result.stdout, '1000000', 'should return configured value not schema default');
  });

  test('--default flag overrides schema default', () => {
    // config has context_window but we pass --default with a different value —
    // when key IS present, real value wins over any default
    fs.writeFileSync(
      path.join(planningDir, 'config.json'),
      JSON.stringify({ workflow: { auto_advance: false } })
    );

    const result = runConfigGet('context_window', ['--default', '123456']);

    assert.strictEqual(result.exitCode, 0, 'should exit 0 when --default provided');
    assert.strictEqual(result.stdout, '123456', 'should return the --default value, not schema default');
  });

  test('errors with reason=CONFIG_KEY_NOT_FOUND (exit 1) for an unknown absent key — no regression', () => {
    // An unrecognised key with no schema default still errors as before.
    // Migrated #2974: assert on the structured reason code from --json-errors,
    // not on substring presence in stderr/stdout text.
    fs.writeFileSync(
      path.join(planningDir, 'config.json'),
      JSON.stringify({ workflow: { auto_advance: false } })
    );

    const result = runConfigGet('totally_unknown_key_xyz', ['--json-errors']);

    assert.strictEqual(result.exitCode, 1, 'should exit 1 for unknown absent key');
    let parsed;
    try {
      parsed = JSON.parse(result.stderr);
    } catch (err) {
      assert.fail(`expected JSON-shaped stderr from --json-errors; got: ${JSON.stringify(result.stderr)}`);
    }
    assert.strictEqual(parsed.ok, false);
    assert.strictEqual(parsed.reason, ERROR_REASON.CONFIG_KEY_NOT_FOUND,
      `expected reason=${ERROR_REASON.CONFIG_KEY_NOT_FOUND}, got=${parsed.reason}`);
  });

  test('--default flag still works for arbitrary absent keys', () => {
    fs.writeFileSync(
      path.join(planningDir, 'config.json'),
      JSON.stringify({})
    );

    const result = runConfigGet('some.missing.key', ['--default', '200000']);

    assert.strictEqual(result.exitCode, 0, 'should exit 0 when --default supplied');
    assert.strictEqual(result.stdout, '200000', 'should return the explicit --default value');
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/feat-3593-cli-negative-config.test.cjs — consolidation epic #1969 (B6 #1975)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:feat-3593-cli-negative-config (consolidation epic #1969 B6 #1975)", () => {
/**
 * CLI negative matrix for the `config` command family (#3593).
 *
 * Exercises the 12 adversarial input categories enumerated in
 * CONTRIBUTING.md §"QA Matrix Requirements / CLI and command routing"
 * against `config-get` and `config-set`. The harness in
 * `tests/helpers/cli-negative.cjs` shapes spawnSync output into a typed
 * IR so every assertion runs on `result.reason`, `result.status`, and
 * `result.hasStackTrace` — never on stderr/stdout prose.
 *
 * Each test gets its own temp project (no shared state) so concurrent
 * runs can't observe each other's filesystem mutations. Hostile values
 * (shell metacharacters, null bytes, unicode, very long strings) reach
 * the CLI as single argv elements via spawnSync — never composed into
 * a shell string — so the test framework itself can't be the source of
 * a false positive on shell-injection assertions.
 */

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runCli } = require('./helpers/cli-negative.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');

/**
 * Universal invariants every adversarial case must satisfy when the
 * CLI is invoked with --json-errors. Bundling these in a helper keeps
 * each test focused on the case-specific reason assertion.
 */
function assertSafeFailure(result, msg = '') {
  assert.notEqual(result.status, 0, `${msg} :: expected non-zero exit`);
  assert.equal(result.signal, null, `${msg} :: must exit cleanly, not via signal`);
  assert.equal(result.hasStackTrace, false, `${msg} :: stderr must not leak a V8 stack frame`);
  assert.equal(result.ok, false, `${msg} :: JSON payload ok must be false`);
  assert.equal(typeof result.reason, 'string', `${msg} :: reason must be a string`);
  assert.notEqual(result.reason, '', `${msg} :: reason must not be empty`);
  // The harness's JSON-shape detection runs on the trimmed stderr; if we
  // got here with reason set, the payload was a valid object — that already
  // implies no rogue prose was mixed in. Re-asserting the trimmed form would
  // be redundant.
}

/**
 * Snapshot the file inventory of a directory so a later assertion can
 * prove the failing CLI invocation did NOT create or modify any file.
 */
function snapshotInventory(dir) {
  const entries = [];
  function walk(rel) {
    const abs = path.join(dir, rel);
    let stat;
    try { stat = fs.lstatSync(abs); } catch { return; }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) walk(path.join(rel, name));
    } else {
      entries.push(`${rel}\t${stat.size}\t${stat.mtimeMs}`);
    }
  }
  walk('.');
  return entries.join('\n');
}

// ─── 1. Missing required arg ────────────────────────────────────────────────

test('config-get with no key fails with a typed reason and no stack trace', (t) => {
  const projectDir = createTempProject('cli-neg-config-1-');
  t.after(() => cleanup(projectDir));
  const before = snapshotInventory(projectDir);
  const result = runCli(['config-get'], { cwd: projectDir });
  assertSafeFailure(result, 'config-get missing key');
  assert.equal(snapshotInventory(projectDir), before, 'failing read must not mutate FS');
});

test('config-set with no key fails with a typed reason', (t) => {
  const projectDir = createTempProject('cli-neg-config-2-');
  t.after(() => cleanup(projectDir));
  const result = runCli(['config-set'], { cwd: projectDir });
  assertSafeFailure(result, 'config-set missing key');
});

test('config-set with key but no value fails with a typed reason', (t) => {
  const projectDir = createTempProject('cli-neg-config-3-');
  t.after(() => cleanup(projectDir));
  const result = runCli(['config-set', 'model_profile'], { cwd: projectDir });
  assertSafeFailure(result, 'config-set missing value');
});

// ─── 2/3. Empty / whitespace arg ────────────────────────────────────────────

test('config-get with empty-string key fails safely', (t) => {
  const projectDir = createTempProject('cli-neg-config-4-');
  t.after(() => cleanup(projectDir));
  const before = snapshotInventory(projectDir);
  const result = runCli(['config-get', ''], { cwd: projectDir });
  assertSafeFailure(result, 'config-get empty key');
  assert.equal(snapshotInventory(projectDir), before, 'failing read must not mutate FS');
});

test('config-get with whitespace-only key fails safely', (t) => {
  const projectDir = createTempProject('cli-neg-config-5-');
  t.after(() => cleanup(projectDir));
  const result = runCli(['config-get', '   \t  '], { cwd: projectDir });
  assertSafeFailure(result, 'config-get whitespace key');
});

test('config-set with empty key string fails safely', (t) => {
  const projectDir = createTempProject('cli-neg-config-6-');
  t.after(() => cleanup(projectDir));
  const result = runCli(['config-set', '', 'value'], { cwd: projectDir });
  assertSafeFailure(result, 'config-set empty key');
});

// ─── 4. Duplicate flags ─────────────────────────────────────────────────────

test('--cwd specified twice does not silently use the wrong one', (t) => {
  // Make two real but distinct dirs so the test can't accidentally pass
  // because one of the paths is invalid.
  const a = createTempProject('cli-neg-config-7a-');
  const b = createTempProject('cli-neg-config-7b-');
  t.after(() => { cleanup(a); cleanup(b); });
  // No --json-errors here on purpose: --cwd is parsed before json mode is
  // applied, so we exercise both code paths by running once each.
  const result = runCli(['--cwd', a, '--cwd', b, 'config-get', 'model_profile'], { cwd: process.cwd() });
  // Either: (a) the CLI rejects duplicate --cwd with a typed reason; OR
  // (b) it commits to one of the values deterministically. The safety
  // bar is "no stack trace, no half-state mutation in EITHER dir".
  assert.equal(result.hasStackTrace, false, 'duplicate --cwd must not crash with a stack trace');
  // Neither tmp dir should have a written config since model_profile is
  // a read, not a write, and it didn't exist beforehand. Prove the read
  // didn't accidentally trigger a write side effect.
  assert.equal(fs.existsSync(path.join(a, '.planning', 'config.json')), false);
  assert.equal(fs.existsSync(path.join(b, '.planning', 'config.json')), false);
});

// ─── 5. Conflicting flags ───────────────────────────────────────────────────

test('--json-errors with --no-such-flag does not crash with a stack trace', (t) => {
  const projectDir = createTempProject('cli-neg-config-8-');
  t.after(() => cleanup(projectDir));
  const result = runCli(['--no-such-flag', 'config-get', 'model_profile'], { cwd: projectDir });
  assert.equal(result.hasStackTrace, false, 'unknown global flag must not crash with a stack trace');
  assert.notEqual(result.status, 0, 'unknown global flag must fail');
});

// ─── 6. Malformed assignment / unknown subcommand ──────────────────────────

test('config-FAKE subcommand fails with a typed reason', (t) => {
  const projectDir = createTempProject('cli-neg-config-9-');
  t.after(() => cleanup(projectDir));
  const result = runCli(['config-FAKE'], { cwd: projectDir });
  assertSafeFailure(result, 'unknown config-* command');
});

// ─── 7. Unknown subcommands at each command depth ───────────────────────────

test('config family — bare top-level "config" without a subcommand fails safely', (t) => {
  const projectDir = createTempProject('cli-neg-config-10-');
  t.after(() => cleanup(projectDir));
  const result = runCli(['config'], { cwd: projectDir });
  // Either "missing subcommand" usage or genuine no-op behavior — what we
  // pin is "no stack trace, no FS mutation".
  assert.equal(result.hasStackTrace, false);
});

// ─── 8. Values that look like flags ─────────────────────────────────────────

test('config-set value that starts with -- is treated as a value, not a flag', (t) => {
  const projectDir = createTempProject('cli-neg-config-11-');
  t.after(() => cleanup(projectDir));
  // First create a config.json so the set has a target file.
  runCli(['config-ensure-section'], { cwd: projectDir });
  const result = runCli(['config-set', 'project_code', '--weird'], { cwd: projectDir });
  // Acceptable outcomes:
  //   (a) CLI accepts --weird as the value (and persists it),
  //   (b) CLI rejects it as a usage error.
  // Either way: no stack trace, no half-written corrupt config.
  assert.equal(result.hasStackTrace, false, 'value-looking-like-a-flag must not crash');
  const configPath = path.join(projectDir, '.planning', 'config.json');
  if (fs.existsSync(configPath)) {
    // If a config exists, it must still be valid JSON — no half-write corruption.
    const raw = fs.readFileSync(configPath, 'utf-8');
    assert.doesNotThrow(() => JSON.parse(raw), 'config.json must remain parseable after a failed set');
  }
});

// ─── 9. Invalid JSON / corrupt config file ──────────────────────────────────

test('config-get against a corrupt config.json fails with a parse-failed reason', (t) => {
  const projectDir = createTempProject('cli-neg-config-12-');
  t.after(() => cleanup(projectDir));
  const configPath = path.join(projectDir, '.planning', 'config.json');
  fs.writeFileSync(configPath, '{ this is not json'); // deliberate corruption
  const originalCorrupt = fs.readFileSync(configPath, 'utf-8');
  const result = runCli(['config-get', 'model_profile'], { cwd: projectDir });
  assertSafeFailure(result, 'corrupt config.json');
  // The corrupt file must remain untouched — the CLI must not "helpfully"
  // overwrite an unparseable config in the failure path.
  assert.equal(fs.readFileSync(configPath, 'utf-8'), originalCorrupt, 'corrupt file must be preserved as-is');
  // Specific reason: CONFIG_PARSE_FAILED (or equivalent) — pin this so a
  // regression where parse failure leaks as "unknown" is caught.
  assert.match(
    result.reason,
    /^(config_parse_failed|config_no_file|config_invalid_key|usage)$/,
    `parse-failure reason must be from the typed ERROR_REASON enum (got: ${result.reason})`,
  );
});

// ─── 10. Very long arg ──────────────────────────────────────────────────────

test('config-get with a very long key (50KB) fails safely without hanging', (t) => {
  const projectDir = createTempProject('cli-neg-config-13-');
  t.after(() => cleanup(projectDir));
  const longKey = 'x'.repeat(50000);
  const result = runCli(['config-get', longKey], { cwd: projectDir, timeoutMs: LONG_KEY_CLI_TIMEOUT_MS });
  assert.equal(result.signal, null, 'long input must not trigger the harness timeout');
  assert.equal(result.hasStackTrace, false, 'long input must not crash');
  assert.notEqual(result.status, 0, 'unknown 50KB key must fail');
});

// ─── 11. Unicode / non-ASCII ────────────────────────────────────────────────

test('config-get with a Unicode key fails safely', (t) => {
  const projectDir = createTempProject('cli-neg-config-14-');
  t.after(() => cleanup(projectDir));
  const result = runCli(['config-get', 'workflow.🔥_mode'], { cwd: projectDir });
  assertSafeFailure(result, 'unicode key');
});

test('config-set with an emoji value persists or rejects without corrupting JSON', (t) => {
  const projectDir = createTempProject('cli-neg-config-15-');
  t.after(() => cleanup(projectDir));
  runCli(['config-ensure-section'], { cwd: projectDir });
  const result = runCli(['config-set', 'project_code', '🔥👾'], { cwd: projectDir });
  assert.equal(result.hasStackTrace, false);
  // If it accepted, the JSON must round-trip cleanly.
  const configPath = path.join(projectDir, '.planning', 'config.json');
  if (result.status === 0 && fs.existsSync(configPath)) {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    assert.equal(typeof parsed, 'object', 'config.json must be a valid object');
    if (parsed.project_code != null) {
      assert.equal(typeof parsed.project_code, 'string', 'project_code must remain a string');
    }
  }
});

// ─── 12. Shell metacharacters (the security-critical case) ──────────────────

const SHELL_PAYLOADS = [
  // Each one would, if shell-interpreted, create a sentinel file
  // adjacent to the project tree. Argv-based invocation must treat them
  // as opaque text.
  '$(touch ${PROJECT}/INJ-dollar-paren)',
  '`touch ${PROJECT}/INJ-backtick`',
  '; touch ${PROJECT}/INJ-semicolon;',
  '&& touch ${PROJECT}/INJ-and',
  '|| touch ${PROJECT}/INJ-or',
  '| tee ${PROJECT}/INJ-pipe',
  '> ${PROJECT}/INJ-redirect',
  // Quote-balanced payloads — these have historically broken naive
  // shell-string composition even when the rest of the code uses argv.
  '"; touch ${PROJECT}/INJ-quote;"',
  '\'; touch ${PROJECT}/INJ-quote;\'',
];

for (const payload of SHELL_PAYLOADS) {
  test(`config-get with shell-metachar key (${payload.slice(0, 25)}…) does NOT execute the payload`, (t) => {
    const projectDir = createTempProject('cli-neg-config-shell-');
    t.after(() => cleanup(projectDir));
    const resolvedPayload = payload.replace(/\$\{PROJECT\}/g, projectDir);
    const result = runCli(['config-get', resolvedPayload], { cwd: projectDir });
    // No shell interpretation: none of the INJ-* sentinel files must
    // exist after the run. Walk the project dir and assert.
    const entries = fs.readdirSync(projectDir);
    const sentinels = entries.filter((n) => n.startsWith('INJ-'));
    assert.deepEqual(sentinels, [], `shell payload must NOT create sentinel files (found: ${sentinels.join(', ')})`);
    // The CLI may exit 0 (legitimate — the metacharacter-laden key
    // simply doesn't exist in config) or non-zero (typed reason). Both
    // are acceptable as long as no payload was executed.
    assert.equal(result.hasStackTrace, false);
  });
}

// ─── Cross-cutting: --cwd points at a non-existent path ────────────────────

test('--cwd pointing at a non-existent path fails with a typed usage reason', (_t) => {
  const nonExistent = path.join(require('os').tmpdir(), 'cli-neg-no-such-dir-' + Date.now() + '-' + Math.random());
  assert.equal(fs.existsSync(nonExistent), false, 'pre-check: path must not exist');
  const result = runCli(['--cwd', nonExistent, 'config-get', 'model_profile'], { cwd: process.cwd() });
  assert.notEqual(result.status, 0);
  assert.equal(result.hasStackTrace, false);
  // gsd-tools validates --cwd up-front and emits ERROR_REASON.USAGE.
  assert.equal(result.reason, 'usage', `expected reason=usage for invalid --cwd, got: ${result.reason}`);
});

test('--cwd with an empty value fails with a typed usage reason', () => {
  const result = runCli(['--cwd', '', 'config-get', 'model_profile'], { cwd: process.cwd() });
  assert.notEqual(result.status, 0);
  assert.equal(result.hasStackTrace, false);
  assert.equal(result.reason, 'usage');
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/feat-3593-cli-negative-harness.test.cjs — consolidation epic #1969 (B6 #1975)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:feat-3593-cli-negative-harness (consolidation epic #1969 B6 #1975)", () => {
/**
 * Meta-test for the CLI negative-matrix harness (#3593).
 *
 * The harness in `tests/helpers/cli-negative.cjs` shapes spawnSync
 * results into a typed IR that adversarial-input tests consume. This
 * file pins the IR contract by exercising the harness against
 * deliberate scenarios — not as a placeholder for the real matrix tests
 * (those live in sibling feat-3593-* files) but to surface harness
 * regressions before they cascade through every matrix test.
 *
 * Tests deliberately avoid prose-matching: they assert on numeric exit
 * codes, boolean flags, and reason codes pulled from the parsed JSON
 * payload.
 */

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runCli, parseSpawnResult } = require('./helpers/cli-negative.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');

test('runCli rejects non-array argv with TypeError', () => {
  assert.throws(
    () => runCli('config-get', { cwd: '/tmp' }),
    (err) => err instanceof TypeError && /argv/.test(err.message),
  );
});

test('runCli rejects missing cwd with TypeError', () => {
  assert.throws(
    () => runCli(['config-get'], {}),
    (err) => err instanceof TypeError && /cwd/.test(err.message),
  );
});

test('runCli surfaces typed reason from a known failure path', (t) => {
  const projectDir = createTempProject('cli-neg-harness-');
  t.after(() => cleanup(projectDir));
  // Unknown command — gsd-tools emits ERROR_REASON.SDK_UNKNOWN_COMMAND or
  // USAGE depending on dispatch depth. Either is a real reason string;
  // the contract we pin here is just "the IR carries a reason from the
  // ERROR_REASON enum, never null".
  const result = runCli(['this-command-does-not-exist'], { cwd: projectDir });
  assert.notEqual(result.status, 0, 'unknown command must exit non-zero');
  assert.equal(result.ok, false, 'JSON payload must report ok=false');
  assert.equal(typeof result.reason, 'string', 'reason must be a string from ERROR_REASON');
  assert.notEqual(result.reason, null);
  assert.notEqual(result.reason, '');
  assert.equal(result.hasStackTrace, false, 'a typed failure must NOT print a V8 stack trace');
});

test('parseSpawnResult detects stack-trace leakage in stderr', () => {
  const fakeSpawn = {
    status: 1,
    signal: null,
    stdout: '',
    stderr: 'Error: boom\n    at Object.<anonymous> (/some/file.js:10:5)\n    at Module._compile\n',
    error: null,
  };
  const ir = parseSpawnResult(fakeSpawn, { jsonErrorsRequested: false });
  assert.equal(ir.hasStackTrace, true, 'stack frames in stderr must be flagged');
  assert.equal(ir.reason, null, 'non-JSON stderr leaves reason null');
});

test('parseSpawnResult does NOT match the literal word "at" in prose', () => {
  // Guard against a regex regression that would catch sentences like
  // "command failed at startup" as stack frames.
  const fakeSpawn = {
    status: 1,
    signal: null,
    stdout: '',
    stderr: 'Error: command failed at startup\nbecause no project was found.\n',
    error: null,
  };
  const ir = parseSpawnResult(fakeSpawn, { jsonErrorsRequested: false });
  assert.equal(ir.hasStackTrace, false, 'prose containing the word "at" is not a stack frame');
});

test('parseSpawnResult extracts ok/reason/message from a json-errors payload', () => {
  const payload = { ok: false, reason: 'config_invalid_key', message: 'no such key: foo' };
  const fakeSpawn = {
    status: 1,
    signal: null,
    stdout: '',
    stderr: JSON.stringify(payload) + '\n',
    error: null,
  };
  const ir = parseSpawnResult(fakeSpawn, { jsonErrorsRequested: true });
  assert.equal(ir.ok, false);
  assert.equal(ir.reason, 'config_invalid_key');
  assert.equal(ir.message, 'no such key: foo');
  assert.equal(ir.hasStackTrace, false);
});

test('parseSpawnResult ignores malformed JSON in stderr without throwing', () => {
  const fakeSpawn = {
    status: 1,
    signal: null,
    stdout: '',
    stderr: '{ ok: false, reason }', // missing quotes — invalid JSON
    error: null,
  };
  const ir = parseSpawnResult(fakeSpawn, { jsonErrorsRequested: true });
  assert.equal(ir.ok, null, 'malformed JSON must NOT promote partial data into ok');
  assert.equal(ir.reason, null);
  assert.equal(ir.message, null);
});

test('parseSpawnResult ignores JSON arrays and primitives, only accepts objects', () => {
  const cases = [
    '["ok", false]',     // array
    '"just a string"',   // primitive
    'null',              // null literal
    '42',                // number
  ];
  for (const stderr of cases) {
    const ir = parseSpawnResult(
      { status: 1, signal: null, stdout: '', stderr, error: null },
      { jsonErrorsRequested: true },
    );
    assert.equal(ir.ok, null, `non-object JSON (${stderr}) must not set ok`);
    assert.equal(ir.reason, null);
  }
});

test('runCli treats jsonErrors=false as an explicit human-formatter path', (t) => {
  const projectDir = createTempProject('cli-neg-harness-text-');
  t.after(() => cleanup(projectDir));
  const result = runCli(['this-command-does-not-exist'], { cwd: projectDir, jsonErrors: false });
  assert.notEqual(result.status, 0);
  assert.equal(result.jsonErrorsRequested, false);
  // Reason fields stay null in human-mode because stderr is prose, not JSON.
  assert.equal(result.ok, null);
  assert.equal(result.reason, null);
  // But the prose still must not include a V8 stack trace.
  assert.equal(result.hasStackTrace, false);
});
  });
}

// ─── #2702: workstream-scoped config-get inherits from root config ──────────
//
// When GSD_WORKSTREAM is set, planningDir(cwd) points at .planning/workstreams/<ws>/.
// cmdConfigGet used to read ONLY that file, so a key configured at the project root
// (.planning/config.json) but absent from the workstream's own config was reported
// "Key not found" — silently inverting boolean workflow guards. The fix adds a
// root-config inheritance rung: workstream overrides root, but root fills gaps.

describe('#2702: workstream config-get inherits from root config', () => {
  let tmpDir;
  let rootPlanningDir;
  let wsPlanningDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-config-ws-2702-'));
    rootPlanningDir = path.join(tmpDir, '.planning');
    wsPlanningDir = path.join(rootPlanningDir, 'workstreams', 'alpha');
    fs.mkdirSync(wsPlanningDir, { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // Run cmdConfigGet with GSD_WORKSTREAM scoped to 'alpha' (so planningDir → ws dir).
  function runScoped(...args) {
    const { keyPath, raw, defaultValue } = parseConfigGetArgs(args);
    const saved = process.env.GSD_WORKSTREAM;
    process.env.GSD_WORKSTREAM = 'alpha';
    let out;
    try {
      out = captureFdWrite(1, () => {
        config.cmdConfigGet(stubProjectContext(tmpDir), keyPath, raw, defaultValue);
      });
    } finally {
      if (saved === undefined) delete process.env.GSD_WORKSTREAM;
      else process.env.GSD_WORKSTREAM = saved;
    }
    return out.trim();
  }

  function runScopedExpectError(...args) {
    const { keyPath, raw, defaultValue } = parseConfigGetArgs(args);
    const saved = process.env.GSD_WORKSTREAM;
    process.env.GSD_WORKSTREAM = 'alpha';
    const origWriteSync = fs.writeSync;
    io.setJsonErrorMode(true);
    let stderr = '';
    fs.writeSync = (fd, ...rest) => {
      if (fd !== 2) return origWriteSync.call(fs, fd, ...rest);
      stderr += String(rest[0]);
      return Buffer.byteLength(String(rest[0]));
    };
    // ADR-3889: error() throws ExitError directly; catch it here rather
    // than mocking process.exit.
    let exitCode;
    try {
      config.cmdConfigGet(stubProjectContext(tmpDir), keyPath, raw, defaultValue);
      assert.fail('expected cmdConfigGet to throw ExitError');
    } catch (e) {
      if (!(e instanceof ExitError)) throw e;
      exitCode = e.code;
    } finally {
      fs.writeSync = origWriteSync;
      io.setJsonErrorMode(false);
      if (saved === undefined) delete process.env.GSD_WORKSTREAM;
      else process.env.GSD_WORKSTREAM = saved;
    }
    const parts = stderr.split('\n').filter(Boolean);
    let payload = {};
    try { payload = JSON.parse(parts[parts.length - 1]); } catch { /* human mode */ }
    return { status: exitCode, reason: payload.reason };
  }

  function writeRoot(obj) {
    fs.writeFileSync(path.join(rootPlanningDir, 'config.json'), JSON.stringify(obj));
  }
  function writeWs(obj) {
    fs.writeFileSync(path.join(wsPlanningDir, 'config.json'), JSON.stringify(obj));
  }

  test('inherits a fail-closed key (workflow.use_worktrees) from root when workstream omits it', () => {
    writeRoot({ workflow: { use_worktrees: true } });
    // workstream config exists but does NOT set the key
    writeWs({ workflow: {} });
    assert.equal(runScoped('config-get', 'workflow.use_worktrees', '--raw'), 'true');
  });

  test('inherits a fail-open key (workflow.plan_review_convergence) from root', () => {
    writeRoot({ workflow: { plan_review_convergence: true } });
    writeWs({ workflow: {} });
    assert.equal(runScoped('config-get', 'workflow.plan_review_convergence', '--raw'), 'true');
  });

  test('inherits a core key (workflow.verifier) from root', () => {
    writeRoot({ workflow: { verifier: true } });
    writeWs({ workflow: {} });
    assert.equal(runScoped('config-get', 'workflow.verifier', '--raw'), 'true');
  });

  test('reads a root leaf under a partly filled workstream object (#7417)', () => {
    writeRoot({ mempalace: { enabled: true } });
    writeWs({ mempalace: { wing: 'alpha-wing' } });
    assert.equal(runScoped('config-get', 'mempalace.enabled', '--default', 'false', '--raw'), 'true');
  });

  test('workstream config overrides root value for a key it sets', () => {
    writeRoot({ workflow: { use_worktrees: true } });
    writeWs({ workflow: { use_worktrees: false } });
    assert.equal(runScoped('config-get', 'workflow.use_worktrees', '--raw'), 'false');
  });

  test('still errors on a key absent from workstream, root, and schema', () => {
    writeWs({ workflow: {} });
    writeRoot({ workflow: {} });
    const { status, reason } = runScopedExpectError('config-get', 'workflow.totally_absent', '--raw');
    assert.notEqual(status, 0, 'a key absent everywhere must error');
    assert.equal(reason, io.ERROR_REASON.CONFIG_KEY_NOT_FOUND);
  });

  test('--default is ignored when the key is inherited from root', () => {
    writeRoot({ workflow: { use_worktrees: true } });
    writeWs({ workflow: {} });
    assert.equal(
      runScoped('config-get', 'workflow.use_worktrees', '--default', 'false', '--raw'),
      'true',
    );
  });

  test('inherits a nested fail-closed key (workflow.context_coverage_gate) from root', () => {
    writeRoot({ workflow: { context_coverage_gate: false } });
    writeWs({ workflow: {} });
    assert.equal(runScoped('config-get', 'workflow.context_coverage_gate', '--raw'), 'false');
  });

  test('scoped and unscoped reads return the same string form when workstream does not override', () => {
    writeRoot({ workflow: { use_worktrees: true } });
    writeWs({ workflow: {} });
    const scoped = runScoped('config-get', 'workflow.use_worktrees', '--raw');
    // Unscoped read: no GSD_WORKSTREAM — reads root directly.
    const unscoped = captureFdWrite(1, () => {
      config.cmdConfigGet(stubProjectContext(tmpDir), 'workflow.use_worktrees', true, undefined);
    }).trim();
    assert.equal(scoped, unscoped, 'scoped (inherited) and unscoped reads must agree');
    assert.equal(scoped, 'true');
  });

  test('unscoped config-get still reads root value (no regression when not scoped)', () => {
    writeRoot({ workflow: { use_worktrees: true } });
    const out = captureFdWrite(1, () => {
      config.cmdConfigGet(stubProjectContext(tmpDir), 'workflow.use_worktrees', true, undefined);
    }).trim();
    assert.equal(out, 'true');
  });

  test('inherits from root even when the workstream has no config.json at all', () => {
    writeRoot({ workflow: { use_worktrees: true } });
    // No writeWs — workstreams/alpha/config.json does not exist.
    assert.equal(runScoped('config-get', 'workflow.use_worktrees', '--raw'), 'true');
  });

  test('GSD_PROJECT alone (no workstream) does not trigger root inheritance — matches loadConfigResolved', () => {
    // GSD_PROJECT scopes planningDir to .planning/<project>/ but loadConfigResolved
    // gates root-reading on `if (ws)`, so a project-only read must NOT inherit root.
    // The fix gates on GSD_WORKSTREAM presence (not path inequality) to match.
    // A --default is supplied so a non-inheriting read returns a clean sentinel
    // ('not-inherited') rather than hitting the error/exit path.
    const projectPlanningDir = path.join(rootPlanningDir, 'myproj');
    fs.mkdirSync(projectPlanningDir, { recursive: true });
    fs.writeFileSync(path.join(projectPlanningDir, 'config.json'), JSON.stringify({ workflow: {} }));
    writeRoot({ workflow: { use_worktrees: true } });
    const saved = process.env.GSD_PROJECT;
    process.env.GSD_PROJECT = 'myproj';
    try {
      const out = captureFdWrite(1, () => {
        config.cmdConfigGet(stubProjectContext(tmpDir), 'workflow.use_worktrees', true, 'not-inherited');
      }).trim();
      // No workstream → no root inheritance → returns the --default sentinel, NOT root 'true'.
      assert.equal(out, 'not-inherited', 'GSD_PROJECT-only must not inherit root (matches loadConfigResolved)');
    } finally {
      if (saved === undefined) delete process.env.GSD_PROJECT;
      else process.env.GSD_PROJECT = saved;
    }
  });
});

// ────────────────────────────────────────────────────────────────────────
// #6029 (C2 of #4633): one argv parser and one encoder own config-get.
// Folded into this file per lint-test-file-count (one primary file per module).
// ────────────────────────────────────────────────────────────────────────
{
/**
 * #6029 (C2 of epic #4633, ADR-1411 Decisions 3-4): one argv parser and one
 * emission projection own the `config-get` CLI boundary.
 *
 * - `parseConfigArgValue` is the single argv value parser, shared by
 *   `config-set` and `config-get --default`.
 * - `encodeConfigValue` is the single emission projection for every
 *   `cmdConfigGet` arm (present, root-inherited, --default, schema default).
 * - JSON mode round-trips; raw mode is frozen (argv bytes for --default,
 *   `String(v)` for resolved values).
 *
 * Regressions: #4262 / #4382 (`--default '[]'` emitted the string "[]"), a
 * secret `--raw --default null` masking the four-character text "null" as
 * `****`, and `planner.stall_detection_enabled --default false` resolving true.
 *
 * In-process only; the CLI-subprocess acceptance is the next block below.
 */


const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const fc = require('./helpers/fast-check-setup.cjs');
const { cleanup, captureFdSync, createTempProject } = require('./helpers.cjs');

const LIB = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
const config = require(path.join(LIB, 'config.cjs'));
const { CONFIG_DEFAULTS } = require(path.join(LIB, 'config-loader.cjs'));
const { getCapabilityConfigSchema } = require(path.join(LIB, 'config-schema.cjs'));

/** Run cmdConfigGet in-process and return what it wrote to fd 1, minus one trailing newline. */
function runConfigGet(cwd, key, { raw = false, def } = {}) {
  return captureFdSync(1, () => config.cmdConfigGet(stubProjectContext(cwd), key, raw, def)).replace(/\n$/, '');
}

/** The strings the parser leaves as strings: a string default must be one of these to stay a string. */
const plainString = fc.string().filter((s) => config.parseConfigArgValue(s) === s);
const jsonScalar = fc.oneof(
  fc.boolean(),
  fc.constant(null),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }).filter((n) => !Object.is(n, -0)),
  plainString,
);
const jsonValue = fc.oneof(
  jsonScalar,
  fc.array(fc.oneof(fc.boolean(), fc.integer(), plainString, fc.constant(null)), { maxLength: 4 }),
  fc.dictionary(
    fc.string({ minLength: 1, maxLength: 6 }).filter((k) => k !== '__proto__'),
    fc.oneof(fc.boolean(), fc.integer(), plainString),
    // fast-check 4 emits null-prototype dictionaries by default; JSON.parse never does.
    { maxKeys: 4, noNullPrototype: true },
  ),
);

/** [argv text, value the parser must produce] — the decimal-literal boundary (owner ruling 2026-11-08). */
const PARSER_BOUNDARY = [
  [' ', ' '],
  [' 5', ' 5'],
  ['5 ', '5 '],
  ['0x10', '0x10'],
  ['0b1', '0b1'],
  ['0o7', '0o7'], ['\t5', '\t5'], ['5\r', '5\r'],
  ['1e400', '1e400'],
  ['', ''],
  ['.5', 0.5],
  ['+5', 5],
  ['5.', 5],
  ['007', 7],
  ['5.0', 5],
  ['1e3', 1000],
  ['-1', -1],
];

function writeConfig(tmp, value) {
  fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

function readStored(tmp, keyPath) {
  const parsed = JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf8'));
  return keyPath.split('.').reduce((node, key) => node[key], parsed);
}

describe('#6029: config-get emits --default as the JSON value it spells', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject('gsd-6029-');
    writeConfig(tmp, '{}');
  });
  afterEach(() => cleanup(tmp));

  test("#4262/#4382: --default '[]' emits a JSON array, not a string", () => {
    assert.deepEqual(JSON.parse(runConfigGet(tmp, 'workflow.code_review_depth_overrides', { def: '[]' })), []);
  });

  test('--default scalars and objects emit their JSON value', () => {
    assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: '5' })), 5);
    assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: 'true' })), true);
    assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: 'false' })), false);
    assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: 'null' })), null);
    assert.deepEqual(JSON.parse(runConfigGet(tmp, 'missing.key', { def: '{"a":1}' })), { a: 1 });
  });

  test('--default strings stay strings', () => {
    assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: 'abc' })), 'abc');
    assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: '' })), '');
  });

  test('unparseable --default stays a string', () => {
    assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: '[bad' })), '[bad');
    assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: 'Infinity' })), 'Infinity');
    assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: 'NaN' })), 'NaN');
  });

  test('parser boundary table: parseConfigArgValue and JSON --default agree, raw --default keeps argv text', () => {
    for (const [text, expected] of PARSER_BOUNDARY) {
      const label = JSON.stringify(text);
      assert.deepEqual(config.parseConfigArgValue(text), expected, `parser ${label}`);
      assert.deepEqual(JSON.parse(runConfigGet(tmp, 'missing.key', { def: text })), expected, `json --default ${label}`);
      assert.equal(runConfigGet(tmp, 'missing.key', { raw: true, def: text }), text, `raw --default ${label}`);
    }
  });

  test('raw --default keeps argv bytes (ADR-1411 Decision 4 freeze)', () => {
    for (const text of ['007', '5.0', '1e3', '[]', '{"a":1}', 'null', 'abc', '']) {
      assert.equal(runConfigGet(tmp, 'missing.key', { raw: true, def: text }), text, `raw --default ${JSON.stringify(text)}`);
    }
  });

  test('raw present values render as String(value), as before', () => {
    writeConfig(tmp, {
      ship: { pr_body_sections: ['a', 'b'] },
      review: { max_prompt_tokens: 200000 },
      workflow: { code_review_depth_overrides: [{ paths: ['src/'], depth: 'deep' }] },
    });
    assert.equal(runConfigGet(tmp, 'ship.pr_body_sections', { raw: true }), 'a,b');
    assert.equal(runConfigGet(tmp, 'review.max_prompt_tokens', { raw: true }), '200000');
    assert.equal(runConfigGet(tmp, 'workflow.code_review_depth_overrides', { raw: true }), '[object Object]');
  });

  test('every absent arm parses --default: no config.json, and a non-object mid-path', () => {
    fs.unlinkSync(path.join(tmp, '.planning', 'config.json'));
    assert.deepEqual(JSON.parse(runConfigGet(tmp, 'any.key', { def: '[]' })), []);
    writeConfig(tmp, { workflow: 'flat' });
    assert.deepEqual(JSON.parse(runConfigGet(tmp, 'workflow.deep.key', { def: '[1]' })), [1]);
  });

  test('present key ignores --default (#1893)', () => {
    writeConfig(tmp, { ship: { pr_body_sections: ['x'] } });
    assert.deepEqual(JSON.parse(runConfigGet(tmp, 'ship.pr_body_sections', { def: '[]' })), ['x']);
  });

  test('secret --raw --default null masks the value null as (unset)', () => {
    for (const key of ['brave_search', 'firecrawl', 'exa_search']) {
      assert.equal(runConfigGet(tmp, key, { raw: true, def: 'null' }), '(unset)', key);
      assert.equal(JSON.parse(runConfigGet(tmp, key, { def: 'null' })), '(unset)', key);
    }
  });

  test('secret --default never leaks plaintext, on either output mode', () => {
    const plaintext = 'sk-plaintext-should-not-leak';
    for (const raw of [true, false]) {
      const out = runConfigGet(tmp, 'brave_search', { raw, def: plaintext });
      assert.equal(raw ? out : JSON.parse(out), '****leak', `raw=${raw}`);
    }
  });

  test('secret present key is masked on both output modes', () => {
    writeConfig(tmp, { brave_search: 'sk-abcdefgh1234' });
    assert.equal(JSON.parse(runConfigGet(tmp, 'brave_search')), '****1234');
    assert.equal(runConfigGet(tmp, 'brave_search', { raw: true }), '****1234');
  });

  test('secret key with an object --default never contains the plaintext, on either output mode', () => {
    for (const raw of [true, false]) {
      const out = runConfigGet(tmp, 'brave_search', { raw, def: '{"a":"secretvalue"}' });
      assert.ok(!out.includes('secretvalue'), `raw=${raw}: ${out}`);
    }
  });

  test('planner.stall_detection_enabled --default false resolves like a present false', () => {
    assert.equal(JSON.parse(runConfigGet(tmp, 'planner.stall_detection_enabled', { def: 'false' })), false);
    assert.equal(runConfigGet(tmp, 'planner.stall_detection_enabled', { raw: true, def: 'false' }), 'false');
  });

  test('planner.stall_detection_enabled non-boolean --default fails safe to true (#4570)', () => {
    for (const def of ['1', 'abc', 'null']) {
      assert.equal(JSON.parse(runConfigGet(tmp, 'planner.stall_detection_enabled', { def })), true, def);
      assert.equal(runConfigGet(tmp, 'planner.stall_detection_enabled', { raw: true, def }), 'true', def);
    }
  });

  test('config-set stores exactly parseConfigArgValue(text) for a key that accepts the value class', () => {
    const cases = [
      ['hooks.secret_read_exempt', ['[]', '[".env.production"]']],
      ['context_window', ['5']],
      ['workflow.post_planning_gaps', ['true', 'false']],
      ['workflow.code_review_command', ['abc', '5', ' 5', '0x10']],
    ];
    for (const [key, texts] of cases) {
      for (const text of texts) {
        writeConfig(tmp, '{}');
        captureFdSync(1, () => config.cmdConfigSet(stubProjectContext(tmp), key, text, false));
        const stored = readStored(tmp, key);
        assert.deepEqual(stored, config.parseConfigArgValue(text), `${key} ${JSON.stringify(text)}`);
        assert.deepEqual(JSON.parse(runConfigGet(tmp, 'missing.key', { def: text })), stored, `--default ${JSON.stringify(text)}`);
      }
    }
  });

  test("config-set and --default keep ' 5' and '0x10' strings on a free-text key", () => {
    for (const text of [' 5', '0x10']) {
      writeConfig(tmp, '{}');
      captureFdSync(1, () => config.cmdConfigSet(stubProjectContext(tmp), 'workflow.code_review_command', text, false));
      assert.equal(readStored(tmp, 'workflow.code_review_command'), text);
      assert.equal(JSON.parse(runConfigGet(tmp, 'missing.key', { def: text })), text);
    }
  });

  test('config-set refuses an overflowing literal that the parser keeps as a string (#1581)', () => {
    assert.equal(config.parseConfigArgValue('1e400'), '1e400');
    writeConfig(tmp, '{}');
    assert.throws(() => captureFdSync(1, () => config.cmdConfigSet(stubProjectContext(tmp), 'context_window', '1e400', false)));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf8')), {});
  });

  test('JSON-mode round trip (fast-check): --default and present key both decode to the value', () => {
    fc.assert(fc.property(jsonValue, (v) => {
      const text = typeof v === 'string' ? v : JSON.stringify(v);
      assert.deepEqual(JSON.parse(runConfigGet(tmp, 'missing.key', { def: text })), v);
      writeConfig(tmp, { ship: { pr_body_sections: v } });
      assert.deepEqual(JSON.parse(runConfigGet(tmp, 'ship.pr_body_sections')), v);
      writeConfig(tmp, '{}');
    }), { numRuns: 60 });
  });

  test('parser inverts JSON text for every non-string JSON value (fast-check)', () => {
    fc.assert(fc.property(jsonValue.filter((v) => typeof v !== 'string'), (v) => {
      assert.deepEqual(config.parseConfigArgValue(JSON.stringify(v)), v);
    }));
  });

  test('encodeConfigValue: raw text is the source text only when the value was not transformed', () => {
    assert.deepEqual(config.encodeConfigValue('missing.key', [], '[]'), { json: [], text: '[]' });
    assert.deepEqual(config.encodeConfigValue('missing.key', [], undefined), { json: [], text: '' });
    assert.deepEqual(config.encodeConfigValue('planner.stall_detection_enabled', 'x', 'x'), { json: true, text: 'true' });
    assert.deepEqual(config.encodeConfigValue('brave_search', null, 'null'), { json: '(unset)', text: '(unset)' });
  });
});

describe('#6029: schema-default arm (#2256) emits the declared default on both output modes', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject('gsd-6029-sd-');
    writeConfig(tmp, '{}');
  });
  afterEach(() => cleanup(tmp));

  test('workflow.smart_zone_tokens (number, derived from the defaults manifest)', () => {
    const declared = CONFIG_DEFAULTS.smart_zone_tokens;
    assert.equal(typeof declared, 'number');
    assert.equal(JSON.parse(runConfigGet(tmp, 'workflow.smart_zone_tokens')), declared);
    assert.equal(runConfigGet(tmp, 'workflow.smart_zone_tokens', { raw: true }), String(declared));
  });

  test('a capability-registry key with a number default', () => {
    const entry = Object.entries(getCapabilityConfigSchema(resolveProjectContext(tmp)))
      .find(([, def]) => def && typeof def === 'object' && typeof def.default === 'number');
    assert.ok(entry, 'the capability registry declares at least one number default');
    const [key, def] = entry;
    assert.equal(JSON.parse(runConfigGet(tmp, key)), def.default);
    assert.equal(runConfigGet(tmp, key, { raw: true }), String(def.default));
  });

  test('an explicit --default outranks the schema default', () => {
    assert.equal(JSON.parse(runConfigGet(tmp, 'workflow.smart_zone_tokens', { def: '7' })), 7);
  });
});

describe('#6029: root-inherited arm (#2702) with a workstream active and no workstream config.json', () => {
  let tmp;
  let priorWorkstream;
  beforeEach(() => {
    tmp = createTempProject('gsd-6029-ws-');
    writeConfig(tmp, '{}');
    priorWorkstream = process.env.GSD_WORKSTREAM;
    process.env.GSD_WORKSTREAM = 'ws-6029';
  });
  afterEach(() => {
    if (priorWorkstream === undefined) delete process.env.GSD_WORKSTREAM;
    else process.env.GSD_WORKSTREAM = priorWorkstream;
    cleanup(tmp);
  });

  test('a root array, object and number are emitted: JSON decodes to the value, raw is String(value)', () => {
    const rootValues = { array: ['a', 'b'], object: { a: 1 }, number: 7 };
    writeConfig(tmp, { inherited: rootValues });
    for (const [name, value] of Object.entries(rootValues)) {
      const key = `inherited.${name}`;
      assert.deepEqual(JSON.parse(runConfigGet(tmp, key)), value, `json ${key}`);
      assert.equal(runConfigGet(tmp, key, { raw: true }), String(value), `raw ${key}`);
    }
  });

  test('a present root key wins over --default (#1893)', () => {
    writeConfig(tmp, { inherited: { array: ['a'] } });
    assert.deepEqual(JSON.parse(runConfigGet(tmp, 'inherited.array', { def: '[]' })), ['a']);
  });

  test('a key absent from root as well falls through to --default', () => {
    assert.deepEqual(JSON.parse(runConfigGet(tmp, 'inherited.array', { def: '[1]' })), [1]);
  });

  test('a root value round-trips through JSON mode (fast-check)', () => {
    fc.assert(fc.property(jsonValue, (v) => {
      writeConfig(tmp, { x: { y: v } });
      assert.deepEqual(JSON.parse(runConfigGet(tmp, 'x.y')), v);
    }), { numRuns: 40 });
  });
});
}

// #6029 acceptance: real CLI (folded here per lint-test-file-count).
{
/**
 * #6029 acceptance (C2 of epic #4633): the real CLI path behind
 * `/gsd-code-review`. `query config-get workflow.code_review_depth_overrides
 * --default '[]'` must hand the resolver a JSON array, not the string "[]"
 * (#4262 / #4382).
 *
 * Integration suite: it spawns the CLI subprocess and so crosses the bin entry
 * points. The in-process parser/encoder coverage is the #6029 block above.
 */


const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { cleanup, runGsdTools, createTempProject } = require('./helpers.cjs');

const LIB = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
const { resolveCodeReviewDepth } = require(path.join(LIB, 'code-review-depth.cjs'));

describe('#6029 acceptance: /gsd-code-review resolve_depth in a project with no config keys', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject('gsd-6029-cr-');
    fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), '{}');
  });
  afterEach(() => cleanup(tmp));

  test("real CLI: query config-get workflow.code_review_depth_overrides --default '[]' feeds the resolver an array", () => {
    const r = runGsdTools(['query', 'config-get', 'workflow.code_review_depth_overrides', '--default', '[]'], tmp, isolatedEnv({ home: tmp }));
    assert.equal(r.success, true, r.error);
    const overrides = JSON.parse(r.output);
    assert.ok(Array.isArray(overrides), `expected an array, got ${JSON.stringify(overrides)}`);
    const depth = resolveCodeReviewDepth({ flagDepth: '', configDepth: '', overrides, files: ['src/a.ts'], repoRoot: tmp });
    assert.equal(depth.ok, true, JSON.stringify(depth));
  });
});
}

// ─── folded: #5470 loader-aliased keys ───────────────────────────────────────
/**
 * #5470: the loader reads 21 keys from two spellings, the flat key and its
 * nested `<section>.<field>` alias (`CONFIG_KEY_ALIASES` in
 * src/config-loader.cts), and each entry says how config-get answers it.
 * `commit_docs` and `search_gitignored` are routed through the loader: both
 * spellings print the value the runtime resolves. Before the fix config-get
 * walked the literal path, so `config-get commit_docs` after `config-set
 * planning.commit_docs false` was "Key not found" and the workflow gates'
 * `|| echo "true"` fallback committed `.planning/`. The other entries stay on
 * config-get's key resolver, where ADR-5057 retires top-level aliases, and each
 * spelling reads only itself. The discovery test derives the alias set from
 * what the loader does, so a key it starts reading from a second spelling
 * without a table entry, and so without a classification, fails here.
 */
{
  const { describe, test, beforeEach, afterEach } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { cleanup, createTempGitProject, captureFdSync, isolateConfigReadEnv } = require('./helpers.cjs');
  const configCli = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'config.cjs'));
  const { loadConfig, CONFIG_KEY_ALIASES } = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'config-loader.cjs'));
  const { VALID_CONFIG_KEYS } = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'config-schema.cjs'));

  const SENTINEL = 'sentinel-5470';

  function readPath(obj, dotted) {
    // Own keys only, so a path such as `constructor` reads undefined rather than
    // a prototype member.
    return dotted.split('.').reduce(
      (cur, seg) => (cur !== null && typeof cur === 'object' && Object.hasOwn(cur, seg) ? cur[seg] : undefined),
      obj,
    );
  }

  /** Every path of depth 1 or 2 in `obj` whose value is `value`. */
  function pathsHolding(obj, value) {
    const found = [];
    for (const [k, v] of Object.entries(obj)) {
      if (v === value) found.push(k);
      else if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v)) if (v2 === value) found.push(`${k}.${k2}`);
      }
    }
    return found;
  }

  describe('#5470: config-get answers each loader-aliased key as its table entry says', () => {
    let tmpDir;
    let isolation;
    let silencedStderr;

    // A value inherited from the developer's shell or git config would point
    // every case elsewhere: see isolateConfigReadEnv.
    beforeEach((t) => {
      isolation = isolateConfigReadEnv();
      tmpDir = createTempGitProject();
      // The loader warns once per unknown top-level key; the discovery tests
      // write such keys on purpose.
      silencedStderr = t.mock.method(process.stderr, 'write', () => true);
    });
    afterEach(() => {
      isolation.restore();
      silencedStderr.mock.restore();
      cleanup(tmpDir);
    });

    function writeConfig(cfg) {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify(cfg));
    }

    function configGet(keyPath, defaultValue) {
      return captureFdSync(1, () => configCli.cmdConfigGet(stubProjectContext(tmpDir), keyPath, true, defaultValue)).trim();
    }

    function runtimeValue(alias) {
      return readPath(loadConfig(stubProjectContext(tmpDir), { persist: false }), alias.resolvedAt);
    }

    test('the table names 21 aliases, each with a distinct flat and nested spelling', () => {
      assert.equal(CONFIG_KEY_ALIASES.length, 21);
      const spellings = CONFIG_KEY_ALIASES.flatMap((a) => [a.key, `${a.section}.${a.field}`]);
      assert.equal(new Set(spellings).size, 42);
    });

    const ROUTED = CONFIG_KEY_ALIASES.filter((a) => a.configGet === 'loader');
    const RESOLVER = CONFIG_KEY_ALIASES.filter((a) => a.configGet === 'resolver');

    test('config-get routes commit_docs and search_gitignored through the loader, and no other entry', () => {
      assert.deepEqual(ROUTED.map((a) => a.key).sort(), ['commit_docs', 'search_gitignored']);
      assert.equal(ROUTED.length + RESOLVER.length, CONFIG_KEY_ALIASES.length, 'every entry is classified');
    });

    // The values each entry is written with. The loader keeps only a boolean
    // for `parallelization`, so it is written with booleans; every other entry
    // passes a string through unchanged.
    function probeValues(alias) {
      return alias.key === 'parallelization'
        ? { single: false, flat: false, nested: true }
        : { single: SENTINEL, flat: `${SENTINEL}-flat`, nested: `${SENTINEL}-nested` };
    }

    for (const alias of ROUTED) {
      const nestedKey = `${alias.section}.${alias.field}`;
      const v = probeValues(alias);
      const placements = {
        'flat only': [{ [alias.key]: v.single }, [v.single]],
        'nested only': [{ [alias.section]: { [alias.field]: v.single } }, [v.single]],
      };
      // The loader reads the flat key first.
      placements['both, with different values'] = [
        { [alias.key]: v.flat, [alias.section]: { [alias.field]: v.nested } },
        [v.flat],
      ];
      for (const [label, [cfg, written]] of Object.entries(placements)) {
        test(`${alias.key} / ${nestedKey}, ${label}: both spellings read the runtime value`, () => {
          writeConfig(cfg);
          const runtime = runtimeValue(alias);
          // A written value reached the runtime, so the comparison below is
          // not two reads of a default.
          assert.ok(written.includes(runtime), `runtime ${alias.resolvedAt} = ${JSON.stringify(runtime)}`);
          assert.equal(configGet(alias.key), String(runtime));
          assert.equal(configGet(nestedKey), String(runtime));
        });
      }

      test(`${alias.key} / ${nestedKey}, empty config: the runtime value, and --default never outranks it`, () => {
        writeConfig({});
        const runtime = runtimeValue(alias);
        // Both routed keys have a CONFIG_DEFAULTS value, so the loader always resolves one.
        assert.notStrictEqual(runtime, undefined);
        assert.equal(configGet(alias.key), String(runtime));
        assert.equal(configGet(nestedKey), String(runtime));
        assert.equal(configGet(alias.key, 'fallback-5470'), String(runtime), '--default never outranks a resolved value');
      });

      // The literal walk finds a null under one spelling only.
      for (const [label, cfg] of [
        ['flat', { [alias.key]: null }],
        ['nested', { [alias.section]: { [alias.field]: null } }],
      ]) {
        test(`${alias.key} / ${nestedKey} written as null (${label}): both spellings print the runtime value`, () => {
          writeConfig(cfg);
          const runtime = runtimeValue(alias);
          assert.notEqual(runtime, undefined);
          assert.equal(configGet(alias.key, 'fallback-5470'), String(runtime));
          assert.equal(configGet(nestedKey, 'fallback-5470'), String(runtime));
        });
      }
    }

    // ADR-5057 (Phase 6): config-get's key resolver is the authority for gate
    // config, and a top-level alias it rejects stays rejected, so `check
    // auto-mode` answers what config-get answers. A file whose only top-level
    // key is the setting cannot hold the other spelling (`parallelization`).
    // `planning.sub_repos` is the one exception: the gates read the older key `sub_repos` too, so config-get does.
    for (const alias of RESOLVER) {
      const nestedKey = `${alias.section}.${alias.field}`;
      const v = probeValues(alias);
      test(`${alias.key} / ${nestedKey}: left on config-get's resolver, each spelling reads only itself`, () => {
        writeConfig({ [alias.key]: v.single });
        assert.equal(configGet(alias.key), String(v.single));
        if (alias.key !== alias.section) {
          assert.equal(configGet(nestedKey, 'fallback-5470'), alias.key === 'sub_repos' ? String(v.single) : 'fallback-5470');
          writeConfig({ [alias.section]: { [alias.field]: v.single } });
          assert.equal(configGet(nestedKey), String(v.single));
          assert.equal(configGet(alias.key, 'fallback-5470'), 'fallback-5470');
        }
      });
    }

    test('discovery: the settings the loader reads from more than one spelling are exactly the table', () => {
      // Candidate spellings: every schema key, its last segment as a flat key,
      // every key the loader publishes (flat and under each section), and the
      // table's own spellings. The schema list alone misses aliases validated
      // elsewhere (`workflow.research` is not in VALID_CONFIG_KEYS). This is a
      // cross-check over known names; a second spelling under a name none of
      // these produce is kept out by `_baseConfig`'s one-spelling `get`, which
      // does not compile with a nested alias.
      const sections = new Set([...VALID_CONFIG_KEYS].filter((k) => k.includes('.')).map((k) => k.split('.')[0]));
      writeConfig({});
      const published = Object.keys(loadConfig(stubProjectContext(tmpDir), { persist: false }));
      const spellings = new Set();
      for (const k of VALID_CONFIG_KEYS) {
        if (k.split('.').length <= 2) spellings.add(k);
        spellings.add(k.split('.').pop());
      }
      for (const k of published) {
        spellings.add(k);
        for (const section of sections) spellings.add(`${section}.${k}`);
      }
      for (const a of CONFIG_KEY_ALIASES) {
        spellings.add(a.key);
        spellings.add(`${a.section}.${a.field}`);
        sections.add(a.section);
      }
      // A section the loader passes through raw echoes whatever is written
      // into it; a value found there is an echo, not a read.
      writeConfig(Object.fromEntries([...sections].map((section) => [section, { probe_5470: 1 }])));
      const loaded = loadConfig(stubProjectContext(tmpDir), { persist: false });
      const echoed = new Set([...sections].filter((section) => readPath(loaded, `${section}.probe_5470`) === 1));
      assert.ok(echoed.has('planning'), 'positive control: the raw planning section is detected as an echo');

      // Probe with a string, a number and both booleans: a read that keeps
      // only one type (`parallelization` keeps booleans) drops the others
      // unseen. A boolean counts only where it changed the value from the
      // empty config's.
      writeConfig({});
      const baseline = loadConfig(stubProjectContext(tmpDir), { persist: false });
      const readersOf = new Map();
      for (const spelling of spellings) {
        const [head, tail] = spelling.split('.');
        for (const probe of [SENTINEL, 5470.5, true, false]) {
          if (tail === undefined && sections.has(head) && typeof probe !== 'boolean') continue; // a section, not a setting
          writeConfig(tail === undefined ? { [head]: probe } : { [head]: { [tail]: probe } });
          for (const at of pathsHolding(loadConfig(stubProjectContext(tmpDir), { persist: false }), probe)) {
            if (at.includes('.') && echoed.has(at.split('.')[0])) continue;
            if (typeof probe === 'boolean' && readPath(baseline, at) === probe) continue;
            if (!readersOf.has(at)) readersOf.set(at, new Set());
            readersOf.get(at).add(spelling);
          }
        }
      }
      const discovered = [...readersOf]
        .filter(([, readers]) => readers.size > 1)
        .map(([at, readers]) => `${at} <- ${[...readers].sort().join(' | ')}`)
        .sort();
      const tabled = CONFIG_KEY_ALIASES
        .map((a) => `${a.resolvedAt} <- ${[a.key, `${a.section}.${a.field}`].sort().join(' | ')}`)
        .sort();
      assert.deepEqual(discovered, tabled);
    });
  });
}

// #7876: a shipped block takes its default from the verb, not from `|| echo`. Each row holds a key, the literal
// that a shipped text gives for it, and what an unset key reads where that is not the literal.
describe('#7876 config-get --default gives each shipped literal and nothing else changes', () => {
  const SHIPPED_LITERALS = [
    ['brave_search', 'null', '(unset)'],
    ['commit_docs', 'true'],
    ['context_window', '200000'],
    ['exa_search', 'null', '(unset)'],
    ['executor.stall_detect_interval_minutes', '5'],
    ['executor.stall_threshold_minutes', '10'],
    ['features.global_learnings', 'false'],
    ['features.graduation', 'true'],
    ['features.graduation_threshold', '3'],
    ['features.graduation_window', '5'],
    ['firecrawl', 'null', '(unset)'],
    ['granularity', 'standard'],
    ['mode', 'interactive'],
    ['model_policy', '{}'],
    ['phase_id_convention', 'sequential'],
    ['planner.stall_detect_interval_minutes', '5'],
    ['planner.stall_detection_enabled', 'true'],
    ['planner.stall_threshold_minutes', '10'],
    ['planning.chunked_parallel', 'false'],
    ['project_code', ''],
    ['response_language', ''],
    ['review.default_reviewers', ''],
    ['review.parallel_lanes', 'false'],
    ['runtime', 'claude'],
    ['search_gitignored', 'false'],
    ['ship.pr_body_sections', '[]'],
    ['workflow._auto_chain_active', 'false'],
    ['workflow.ai_integration_phase', 'true'],
    ['workflow.auto_advance', 'false'],
    ['workflow.build_command', ''],
    ['workflow.code_review', 'true'],
    ['workflow.code_review_command', ''],
    ['workflow.code_review_depth_overrides', '[]'],
    ['workflow.code_review_point', 'execute:post'],
    ['workflow.compact_content', 'false'],
    ['workflow.context_coverage_gate', 'true'],
    ['workflow.cross_ai_command', ''],
    ['workflow.cross_ai_execution', 'false'],
    ['workflow.cross_ai_timeout', '300'],
    ['workflow.discuss_mode', 'discuss'],
    ['workflow.human_verify_mode', 'end-of-phase'],
    ['workflow.inline_plan_threshold', '2'],
    ['workflow.live_dom_uat', 'false'],
    ['workflow.mvp_mode', 'false'],
    ['workflow.node_repair', 'true'],
    ['workflow.plan_bounce_passes', '2'],
    ['workflow.plan_chunked', 'false'],
    ['workflow.plan_review_convergence', 'false'],
    ['workflow.security_asvs_level', '1'],
    ['workflow.security_block_on', 'high'],
    ['workflow.skip_discuss', 'false'],
    ['workflow.specless_probe_fallback', 'true'],
    ['workflow.test_command', ''],
    ['workflow.test_gate_timeout', '600'],
    ['workflow.ui_interaction_capture', 'false'],
    ['workflow.ui_phase', 'true'],
    ['workflow.use_worktrees', 'true'],
    ['workflow.worktree_skip_hooks', 'false'],
  ];
  // A secret key shows the end of its value only.
  const SECRET = new Set(['brave_search', 'exa_search', 'firecrawl']);
  // A boolean setting that reads as on for each stored value except false: the set case stores false.
  const SET_VALUE = { 'planner.stall_detection_enabled': false };

  const nested = (key, value) => key.split('.').reduceRight((inner, part) => ({ [part]: inner }), value);

  /** What `config-get <key> [--default <value>] --raw` prints in a project whose config.json holds `config`. */
  function read(t, key, defaultValue, { config: stored, planning = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7876-default-'));
    t.after(() => cleanup(dir));
    withHome(t, dir);
    const project = path.join(dir, 'project');
    fs.mkdirSync(planning ? path.join(project, '.planning') : project, { recursive: true });
    if (stored !== undefined) fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify(stored));
    return captureFdWrite(1, () => config.cmdConfigGet(stubProjectContext(project), key, true, defaultValue)).trim();
  }

  for (const [key, literal, unset = literal] of SHIPPED_LITERALS) {
    for (const [state, options] of [
      ['unset', { config: {} }],
      ['no config.json', {}],
      ['no .planning/', { planning: false }],
    ]) {
      test(`${key}, ${state}: --default ${JSON.stringify(literal)} reads ${JSON.stringify(unset)}`, (t) => {
        assert.equal(read(t, key, literal, options), unset);
      });
    }
    test(`${key}, set: the stored value, not the default`, (t) => {
      const value = Object.hasOwn(SET_VALUE, key) ? SET_VALUE[key] : 'zz-set-value';
      assert.notEqual(String(value), literal);
      const printed = SECRET.has(key) ? '****alue' : String(value);
      assert.equal(read(t, key, literal, { config: nested(key, value) }), printed);
    });
  }

  for (const key of ['workflow.use_worktrees', 'workflow.test_command', 'project_code']) {
    for (const [value, printed] of [['', ''], [null, 'null']]) {
      test(`${key} set to ${JSON.stringify(value)}: the default does not replace it`, (t) => {
        assert.equal(read(t, key, 'zz-default', { config: nested(key, value) }), printed);
      });
    }
  }

  test('workflow.code_review_depth unset, read as shipped without --default: the schema default "standard"', (t) => {
    assert.equal(read(t, 'workflow.code_review_depth', undefined, { config: {} }), 'standard');
  });

  test('workflow.code_review_depth set to "": it reads as ""', (t) => {
    assert.equal(read(t, 'workflow.code_review_depth', undefined, { config: nested('workflow.code_review_depth', '') }), '');
  });
});

/**
 * GSD Tools Tests - --default flag value validation (#5933)
 *
 * The top-level `--default <value>` parser in gsd-tools.cjs must refuse a
 * missing or `--`-prefixed value BEFORE it removes tokens from argv,
 * matching the validation `--pick`, `--cwd` and `--project-dir` already
 * apply. Before the fix, `migrate-config --default --dry-run` consumed
 * `--dry-run` as the default value, so the mutation route never saw the
 * flag the caller passed; the same parser is shared by every verb, so a
 * swallowed flag could reach a writing command as ordinary data.
 *
 * Negative space: the explicit empty form the workflows use
 * (`config-get <key> --raw --default ""`, 41 call sites in 34 workflow files)
 * and single-dash values (`--default -5`) must keep working.
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { runCli } = require('./helpers/cli-negative.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');

describe('--default value validation (#5933)', () => {
  test('config-get refuses a --default value that starts with --', () => {
    const tmpDir = createTempProject();
    try {
      const result = runCli(
        ['config-get', 'nonexistent.key', '--default', '--dry-run', '--raw'],
        { cwd: tmpDir },
      );
      assert.notStrictEqual(result.status, 0, 'a dash-led --default value must exit non-zero');
      assert.equal(result.reason, ERROR_REASON.USAGE, 'the refusal must be a typed usage error');
      assert.match(result.message, /Missing value for --default/);
      assert.equal(result.hasStackTrace, false, 'the refusal must not leak a stack trace');
    } finally {
      cleanup(tmpDir);
    }
  });

  test('a verb that does not take --default still refuses a dash-led value', () => {
    // The parser is shared by every verb and runs before command routing:
    // a swallowed flag never reaches the verb at all. generate-slug is a
    // pure compute verb — pre-fix this exited 0 with the slug, proving
    // --dry-run vanished from argv before any route could see it.
    const result = runGsdTools(['generate-slug', 'test', '--default', '--dry-run']);
    assert.strictEqual(result.success, false, '--dry-run must not be swallowed as a default value');
    assert.match(result.error, /Missing value for --default/);
  });

  test('config-get refuses a trailing --default with no value', () => {
    const tmpDir = createTempProject();
    try {
      const result = runCli(['config-get', 'nonexistent.key', '--default'], { cwd: tmpDir });
      assert.notStrictEqual(result.status, 0, 'a valueless --default must exit non-zero');
      assert.equal(result.reason, ERROR_REASON.USAGE);
      assert.match(result.message, /Missing value for --default/);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('an explicit empty --default value still returns the empty string', () => {
    // Workflow call sites (~15 files) use `config-get <key> --raw --default ""`;
    // an explicit empty string is a real default, not a missing value.
    const tmpDir = createTempProject();
    try {
      const result = runCli(['config-get', 'nonexistent.key', '--default', '', '--raw'], { cwd: tmpDir });
      assert.strictEqual(result.status, 0, `explicit empty default must exit 0; stderr: ${JSON.stringify(result.stderr)}`);
      assert.strictEqual(result.stdout.trim(), '');
    } finally {
      cleanup(tmpDir);
    }
  });

  test('a single-dash --default value is accepted', () => {
    // Boundary of the rule: only the `--` prefix is refused, matching
    // --pick/--cwd. `-5` is a legitimate default value.
    const tmpDir = createTempProject();
    try {
      const result = runCli(['config-get', 'nonexistent.key', '--default', '-5', '--raw'], { cwd: tmpDir });
      assert.strictEqual(result.status, 0, `single-dash default must exit 0; stderr: ${JSON.stringify(result.stderr)}`);
      assert.strictEqual(result.stdout.trim(), '-5');
    } finally {
      cleanup(tmpDir);
    }
  });

  test('a normal --default value still returns it', () => {
    const tmpDir = createTempProject();
    try {
      const result = runCli(['config-get', 'nonexistent.key', '--default', 'fallback', '--raw'], { cwd: tmpDir });
      assert.strictEqual(result.status, 0);
      assert.strictEqual(result.stdout.trim(), 'fallback');
    } finally {
      cleanup(tmpDir);
    }
  });

  test('the issue mutation repro stays refused and never writes', () => {
    // Issue #5933's exact repro: `migrate-config --default --dry-run`.
    // The scoped #5403 guard refuses --default for the three config
    // mutation verbs; this pins the end-to-end safety property (non-zero
    // exit, config.json untouched) independent of which guard fires.
    const tmpDir = createTempProject();
    try {
      const configPath = path.join(tmpDir, '.planning', 'config.json');
      fs.writeFileSync(configPath, JSON.stringify({ depth: 'comprehensive' }));
      const before = fs.readFileSync(configPath);
      const result = runCli(['migrate-config', '--default', '--dry-run'], { cwd: tmpDir });
      assert.notStrictEqual(result.status, 0, 'the repro must exit non-zero');
      assert.equal(
        fs.readFileSync(configPath).equals(before),
        true,
        'a refused mutation must not write config.json',
      );
    } finally {
      cleanup(tmpDir);
    }
  });
});

describe('--default value validation property (#5933)', () => {
  const fc = require('./helpers/fast-check-setup.cjs');

  test('property: a --default value is accepted exactly when it does not start with --', () => {
    const tmpDir = createTempProject();
    try {
      // Both sides of the rule are named so every seed exercises them: the
      // `--`-led side includes tokens the global extractors consume
      // themselves (--raw, --cwd, --pick, --default, --json-errors) next to
      // plain dash-led tokens (--dry-run, --x), and the accepted side
      // includes the explicit empty form and single-dash values. Random
      // strings fuzz both sides: '--' + any suffix must be refused, any
      // other token must be accepted and echoed. Control characters are
      // filtered out: GSD_TEST_CLI_MODE=process would hand them to a spawned
      // child where they add nothing but spawn noise.
      const DASH_LED_TOKENS = [
        '--', '--x', '--dry-run', '--raw', '--cwd', '--pick', '--default',
        '--json-errors', '--help', '--project-dir',
      ];
      const PLAIN_TOKENS = ['', 'x', '-', '-5', 'fallback', 'a b', 'nonexistent.key', 'query'];
      const token = fc.oneof(
        fc.constantFrom(...DASH_LED_TOKENS),
        fc.constantFrom(...PLAIN_TOKENS),
        fc
          .string({ minLength: 0, maxLength: 10 })
          .map((t) => '--' + t)
          // eslint-disable-next-line no-control-regex -- #5933: same control-char filter as the accepted side; control bytes would add spawn noise, not coverage
          .filter((t) => !/[\u0000-\u001f\u007f]/.test(t)),
        fc
          .string({ minLength: 0, maxLength: 12 })
          .map((t) => t.trim())
          // eslint-disable-next-line no-control-regex -- #5933: the filter excludes control chars from generated tokens so a spawned-child mode never sees them; the rule under test is the `--` prefix, not control characters
          .filter((t) => !t.startsWith('--') && !/[\u0000-\u001f\u007f]/.test(t)),
      );
      fc.assert(fc.property(token, (t) => {
        const result = runGsdTools(['config-get', 'nonexistent.key', '--default', t, '--raw'], tmpDir);
        if (t.startsWith('--')) {
          assert.strictEqual(
            result.success,
            false,
            `--default ${JSON.stringify(t)} must be refused, got output ${JSON.stringify(result.output)}`,
          );
        } else {
          assert.strictEqual(
            result.success,
            true,
            `--default ${JSON.stringify(t)} must be accepted, got error ${JSON.stringify(result.error)}`,
          );
          assert.strictEqual(result.output, t, 'the accepted value must echo back unchanged');
        }
      }), { numRuns: 60 });
    } finally {
      cleanup(tmpDir);
    }
  });
});

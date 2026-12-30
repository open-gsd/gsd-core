/**
 * #5178 — the runtime refuses a `query` name that it does not have. The shipped
 * texts that name a query are read by lint-shipped-contract R1 (#6053).
 * The oracle here is the runtime itself: a bare `query <name> --json-errors`
 * probe, decided by the reason of the typed error envelope.
 */

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');

/**
 * Parse the `--json-errors` envelope a failed `query` writes to stderr (the last
 * non-empty line). Returns { ok: true, envelope } or { ok: false, detail }.
 */
function parseErrorEnvelope(stderr) {
  const lines = splitLines(stderr || '').filter((l) => l.trim() !== '');
  const last = lines.length > 0 ? lines[lines.length - 1] : '';
  try {
    return { ok: true, envelope: JSON.parse(last) };
  } catch {
    return { ok: false, detail: (last || '(no output)').slice(0, 160) };
  }
}

/** Run one `query <name...> --json-errors` probe in an isolated project. */
function probe(nameParts, project, env) {
  return runNode([TOOLS, 'query', ...nameParts, '--json-errors'], { cwd: project, env });
}

describe('query names resolve in the runtime (#5178)', () => {
  for (const family of ['phase', 'claude-orchestration', 'review-scope', 'review-lane']) {
    test(`an unknown ${family} subcommand fails with reason sdk_unknown_command`, (t) => {
      const project = createTempProject('gsd-5178-family-');
      t.after(() => cleanup(project));
      const env = isolatedEnv({ home: project });
      const parts = family === 'phase' ? ['phase.zz-not-a-subcommand'] : [family, 'zz-not-a-subcommand'];
      const result = probe(parts, project, env);
      const parsed = parseErrorEnvelope(result.stderr);
      assert.equal(parsed.ok, true, `no parseable envelope: ${parsed.detail}`);
      assert.equal(parsed.envelope.reason, ERROR_REASON.SDK_UNKNOWN_COMMAND);
    });
  }

  test('a bare phase query with no subcommand fails with reason sdk_missing_arg', (t) => {
    const project = createTempProject('gsd-5178-family-');
    t.after(() => cleanup(project));
    const env = isolatedEnv({ home: project });
    const result = probe(['phase'], project, env);
    const parsed = parseErrorEnvelope(result.stderr);
    assert.equal(parsed.ok, true, `no parseable envelope: ${parsed.detail}`);
    assert.equal(parsed.envelope.reason, ERROR_REASON.SDK_MISSING_ARG);
  });

  test('phase.scaffold fails with reason sdk_unknown_command', (t) => {
    const project = createTempProject('gsd-5178-family-');
    t.after(() => cleanup(project));
    const env = isolatedEnv({ home: project });
    const result = probe(['phase.scaffold'], project, env);
    const parsed = parseErrorEnvelope(result.stderr);
    assert.equal(parsed.ok, true, `no parseable envelope: ${parsed.detail}`);
    assert.equal(parsed.envelope.reason, ERROR_REASON.SDK_UNKNOWN_COMMAND);
  });

  function writeFixturePlan(project) {
    const planDir = path.join(project, '.planning', 'phases', '01-example');
    fs.mkdirSync(planDir, { recursive: true });
    const plan = path.join(planDir, '01-01-PLAN.md');
    fs.writeFileSync(plan, [
      '---', 'phase: 1', 'plan: 1', 'must_haves:', '  truths: ["x"]',
      'files_modified: ["src/a.js"]', '---', '# Plan', '',
    ].join('\n'));
    return plan;
  }

  for (const [field, check] of [
    ['must_haves', (p) => assert.deepStrictEqual(p.must_haves.truths, ['x'])],
    ['files_modified', (p) => assert.deepStrictEqual(p.files_modified, ['src/a.js'])],
  ]) {
    test(`the plan checker's frontmatter.get returns ${field} for a fixture plan`, (t) => {
      const project = createTempProject('gsd-5178-fm-');
      t.after(() => cleanup(project));
      const plan = writeFixturePlan(project);
      const env = isolatedEnv({ home: project });
      const r = runNode([TOOLS, 'query', 'frontmatter.get', plan, field], { cwd: project, env });
      assert.equal(r.exitCode, 0, `frontmatter.get failed:\n${r.stdout}\n${r.stderr}`);
      check(JSON.parse(r.stdout));
    });
  }
});

/**
 * #5178 — every query name documented in agents/, workflows/ and commands/
 * resolves in the runtime. The sdk-seam retirement (11918dcc3, chore(#191))
 * deleted query handlers without updating the agent prose that documented
 * them. The static registries are not a sound oracle: verbUniverse()/
 * isCovered()/the CLI-SURFACE manifest omit 15 documented family-routed names
 * that resolve at runtime (verified by probe), so the oracle is the runtime
 * itself — each distinct documented name is probed with a bare `query <name>`:
 * an Unknown-command-shaped error is a violation; a usage/argument error or
 * JSON output proves resolution; a timeout is "cannot classify", never a pass.
 * Extraction reads fenced blocks and backtick spans only (the repo's convention
 * for command references), so prose like "gsd-tools query into a display" is
 * not an invocation and placeholders never match the name character class.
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

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const SCAN_ROOTS = ['agents', path.join('gsd-core', 'workflows'), path.join('commands', 'gsd')];

// A documented invocation: `gsd_run query <name>` / `gsd-tools query <name>`.
// The name character class excludes `<`, `$`, `"` and spaces, so placeholders
// and the following argument never join the capture.
const CALL_RE = /\b(?:gsd_run|gsd-tools)\s+query\s+([A-Za-z0-9][A-Za-z0-9._-]*)/g;

/** Every documented query name in one markdown text, in first-seen order. */
function extractQueryNames(text) {
  const names = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^```/.test(line.trim())) { inFence = !inFence; continue; }
    const spans = inFence ? [line] : [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    for (const span of spans) {
      CALL_RE.lastIndex = 0;
      let m;
      while ((m = CALL_RE.exec(span)) !== null) {
        if (!names.includes(m[1])) names.push(m[1]);
      }
    }
  }
  return names;
}

/** name -> [{file, line}] across the three shipped doc surfaces, line-accurate. */
function scanShippedDocs() {
  const sites = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.md')) continue;
      const rel = path.relative(ROOT, full);
      const text = fs.readFileSync(full, 'utf8');
      let inFence = false;
      splitLines(text).forEach((line, i) => {
        if (/^```/.test(line.trim())) { inFence = !inFence; return; }
        const spans = inFence ? [line] : [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        for (const span of spans) {
          CALL_RE.lastIndex = 0;
          let m;
          while ((m = CALL_RE.exec(span)) !== null) {
            if (!sites.has(m[1])) sites.set(m[1], []);
            sites.get(m[1]).push({ file: rel, line: i + 1 });
          }
        }
      });
    }
  };
  for (const root of SCAN_ROOTS) {
    const full = path.join(ROOT, root);
    if (fs.existsSync(full)) walk(full);
  }
  return sites;
}

/**
 * Classify a bare `query <name>` probe. The runtime answers an unregistered
 * name with an Unknown-command-shaped error (per family router: "Unknown
 * command: X", "Unknown phase subcommand. Available: …", or the structured
 * SDK_UNKNOWN_COMMAND reason). Anything else — usage and argument errors,
 * JSON output, exit 0 — proves the name resolved. A timeout proves nothing
 * either way and is never a pass.
 */
function classifyProbe(result) {
  if (result.timedOut) return { kind: 'cannot-classify', detail: 'probe timed out (seam backstop)' };
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  if (/Unknown command|Unknown \w+ subcommand|SDK_UNKNOWN_COMMAND/.test(output)) {
    const firstLine = output.split('\n').map((l) => l.trim()).find(Boolean) || '(no output)';
    return { kind: 'unresolved', detail: firstLine.slice(0, 160) };
  }
  return { kind: 'resolved', detail: `exit ${result.exitCode}` };
}

describe('documented query names resolve in the runtime (#5178)', () => {
  test('every query name documented in agents, workflows and commands resolves', (t) => {
    const documented = scanShippedDocs();
    // Anti-vacuity: a broken scan or extraction that finds almost nothing must
    // fail, never pass by absence (the same posture as the shipped-command
    // guards' "cannot read its own input" rule).
    assert.ok(documented.size > 100,
      `the scan found only ${documented.size} documented query names — the extraction or the scan roots broke`);
    const project = createTempProject('gsd-5178-probe-');
    t.after(() => cleanup(project));
    const env = isolatedEnv({ home: project });
    const violations = [];
    for (const [name, nameSites] of documented) {
      const verdict = classifyProbe(runNode([TOOLS, 'query', name], { cwd: project, env }));
      if (verdict.kind !== 'resolved') {
        const site = nameSites[0];
        violations.push(`${name} documented at ${site.file}:${site.line} — ${verdict.kind}: ${verdict.detail}`);
      }
    }
    assert.equal(violations.length, 0,
      `documented query names that do not resolve in the runtime:\n  ${violations.join('\n  ')}`);
  });

  test("the plan checker's frontmatter.get returns must_haves for a fixture plan", (t) => {
    const project = createTempProject('gsd-5178-fm-');
    t.after(() => cleanup(project));
    const planDir = path.join(project, '.planning', 'phases', '01-example');
    fs.mkdirSync(planDir, { recursive: true });
    const plan = path.join(planDir, '01-01-PLAN.md');
    fs.writeFileSync(plan, [
      '---', 'phase: 1', 'plan: 1', 'must_haves:', '  truths: ["x"]',
      'files_modified: ["src/a.js"]', '---', '# Plan', '',
    ].join('\n'));
    const env = isolatedEnv({ home: project });
    const r = runNode([TOOLS, 'query', 'frontmatter.get', plan, 'must_haves'], { cwd: project, env });
    assert.equal(r.exitCode, 0, `frontmatter.get failed:\n${r.stdout}\n${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.deepStrictEqual(parsed.must_haves.truths, ['x']);
  });

  test("the plan checker's frontmatter.get returns files_modified for a fixture plan", (t) => {
    const project = createTempProject('gsd-5178-fm2-');
    t.after(() => cleanup(project));
    const planDir = path.join(project, '.planning', 'phases', '01-example');
    fs.mkdirSync(planDir, { recursive: true });
    const plan = path.join(planDir, '01-01-PLAN.md');
    fs.writeFileSync(plan, [
      '---', 'phase: 1', 'plan: 1', 'must_haves:', '  truths: ["x"]',
      'files_modified: ["src/a.js"]', '---', '# Plan', '',
    ].join('\n'));
    const env = isolatedEnv({ home: project });
    const r = runNode([TOOLS, 'query', 'frontmatter.get', plan, 'files_modified'], { cwd: project, env });
    assert.equal(r.exitCode, 0, `frontmatter.get failed:\n${r.stdout}\n${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.deepStrictEqual(parsed.files_modified, ['src/a.js']);
  });

  test('extraction reads invocations from fences and backticks, not prose or placeholders', () => {
    const sample = [
      'Format the JSON output from gsd-tools query into a human-readable display.',
      'Run `gsd_run query phase.list-plans 1` to list the plans.',
      '```bash',
      'gsd_run query verify.plan-structure "$PLAN_PATH"',
      'gsd_run query <verb>',
      'gsd_run query "$CMD"',
      '```',
    ].join('\n');
    assert.deepStrictEqual(extractQueryNames(sample), ['phase.list-plans', 'verify.plan-structure']);
  });

  test('the probe classifier fails only Unknown-command-shaped output, never a usage error', () => {
    assert.equal(classifyProbe({ timedOut: false, exitCode: 1, stdout: '', stderr: 'Error: Unknown command: plan — did you mean: "plan task-structure"?' }).kind, 'unresolved');
    assert.equal(classifyProbe({ timedOut: false, exitCode: 1, stdout: '', stderr: 'Error: Unknown phase subcommand. Available: add, complete' }).kind, 'unresolved');
    assert.equal(classifyProbe({ timedOut: false, exitCode: 1, stdout: '', stderr: 'Error: --heading required for verification.append-audit' }).kind, 'resolved');
    assert.equal(classifyProbe({ timedOut: false, exitCode: 0, stdout: '{"ok":true}', stderr: '' }).kind, 'resolved');
    assert.equal(classifyProbe({ timedOut: true, exitCode: null, stdout: '', stderr: '' }).kind, 'cannot-classify');
  });
});
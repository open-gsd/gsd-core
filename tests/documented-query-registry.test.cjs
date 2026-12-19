/**
 * #5178 — every query name documented in agents/, workflows/ and commands/
 * resolves in the runtime. The static registries are not a sound oracle, so the
 * oracle is the runtime itself: each distinct documented name is probed with a
 * bare `query <name> --json-errors`, and the typed error envelope decides.
 * An envelope whose `reason` is `sdk_unknown_command` (ERROR_REASON.SDK_UNKNOWN_COMMAND)
 * is a violation; any other envelope reason (usage, missing argument), exit 0, or
 * a non-zero exit with the command's own JSON result on stdout (a check that ran
 * and failed, such as `executor.guard`'s exit 42) proves the name resolved; a
 * timeout or an unparseable envelope with no such result is "cannot classify",
 * never a pass.
 * Extraction reads fenced blocks and backtick spans only (the repo's convention
 * for command references), so prose like "gsd-tools query into a display" is
 * not an invocation and placeholders never match the name character class.
 */

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { createTempProject, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const SCAN_ROOTS = ['agents', path.join('gsd-core', 'workflows'), path.join('commands', 'gsd')];

// The scan must find more than 100 distinct documented names; fewer means the
// extraction or the scan roots broke, and the test must fail rather than pass by absence.
const MIN_DOCUMENTED_NAMES = 101;

/** True when a scan found too few names to be a real scan. */
function scanIsVacuous(size) {
  return size < MIN_DOCUMENTED_NAMES;
}

// A documented invocation: `gsd_run query <name>` / `gsd-tools query <name>`.
// The name is a dotted canonical (phase.list-plans) or a flat verb
// (config-get). When the first token carries no dot, a following bare word
// is the space-form subcommand (query milestone release-tags) — the
// runtime's alias shape — and joins the command; a dotted first token, a
// flag, a variable, a quote or a placeholder never does. The name character
// class excludes `<`, `$`, `"` and spaces, so placeholders never join it.
const CALL_RE = /\b(?:gsd_run|gsd-tools)\s+query\s+([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s+([A-Za-z][A-Za-z0-9_-]*))?/g;

/** The command name a CALL_RE match denotes: the head token, plus a following
 *  bare word when the head carries no dot (the runtime's space-form alias). */
function commandNameOf(m) {
  const head = m[1];
  if (m[2] !== undefined && !head.includes('.')) return `${head} ${m[2]}`;
  return head;
}

/** Every documented query invocation in one markdown text: [{ name, line }], line is 1-based. */
function extractQueryCalls(text) {
  const calls = [];
  let inFence = false;
  splitLines(text).forEach((line, i) => {
    if (/^```/.test(line.trim())) { inFence = !inFence; return; }
    const spans = inFence ? [line] : [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    for (const span of spans) {
      CALL_RE.lastIndex = 0;
      let m;
      while ((m = CALL_RE.exec(span)) !== null) {
        calls.push({ name: commandNameOf(m), line: i + 1 });
      }
    }
  });
  return calls;
}

/** Every distinct documented query name in one markdown text, in first-seen order. */
function extractQueryNames(text) {
  return [...new Set(extractQueryCalls(text).map((c) => c.name))];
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
      // allow-test-rule: source-text-is-the-product (#5178) — the shipped agent/workflow/command prompt text is the product this test checks.
      const text = fs.readFileSync(full, 'utf8');
      for (const { name, line } of extractQueryCalls(text)) {
        if (!sites.has(name)) sites.set(name, []);
        sites.get(name).push({ file: rel, line });
      }
    }
  };
  for (const root of SCAN_ROOTS) {
    const full = path.join(ROOT, root);
    if (fs.existsSync(full)) walk(full);
  }
  return sites;
}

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

/** The command's own JSON result on stdout: an object carrying a boolean `ok`. */
function hasJsonResult(stdout) {
  try {
    const parsed = JSON.parse(stdout || '');
    return parsed !== null && typeof parsed === 'object' && typeof parsed.ok === 'boolean';
  } catch {
    return false;
  }
}

/**
 * Classify a bare `query <name> --json-errors` probe by its typed envelope.
 * `sdk_unknown_command` means the name is not registered; any other reason,
 * exit 0, or a failure that printed the command's JSON result on stdout means
 * the name resolved; a timeout or any other non-JSON failure proves nothing.
 */
function classifyProbe(result) {
  if (result.timedOut) return { kind: 'cannot-classify', detail: 'probe timed out (seam backstop)' };
  if (result.exitCode === 0) return { kind: 'resolved', detail: 'exit 0' };
  const parsed = parseErrorEnvelope(result.stderr);
  if (!parsed.ok) {
    if (hasJsonResult(result.stdout)) return { kind: 'resolved', detail: `exit ${result.exitCode} with a JSON result` };
    return { kind: 'cannot-classify', detail: parsed.detail };
  }
  const { envelope } = parsed;
  if (envelope && envelope.reason === ERROR_REASON.SDK_UNKNOWN_COMMAND) {
    return { kind: 'unresolved', detail: String(envelope.message).slice(0, 160) };
  }
  return { kind: 'resolved', detail: `reason ${envelope && envelope.reason}` };
}

/** Run one `query <name...> --json-errors` probe in an isolated project. */
function probe(nameParts, project, env) {
  return runNode([TOOLS, 'query', ...nameParts, '--json-errors'], { cwd: project, env });
}

describe('documented query names resolve in the runtime (#5178)', () => {
  test('every query name documented in agents, workflows and commands resolves', (t) => {
    const documented = scanShippedDocs();
    assert.ok(!scanIsVacuous(documented.size),
      `the scan found only ${documented.size} documented query names — the extraction or the scan roots broke`);
    const project = createTempProject('gsd-5178-probe-');
    t.after(() => cleanup(project));
    const env = isolatedEnv({ home: project });
    const violations = [];
    for (const [name, nameSites] of documented) {
      const verdict = classifyProbe(probe(name.split(' '), project, env));
      if (verdict.kind !== 'resolved') {
        const site = nameSites[0];
        violations.push(`${name} documented at ${site.file}:${site.line} — ${verdict.kind}: ${verdict.detail}`);
      }
    }
    assert.equal(violations.length, 0,
      `documented query names that do not resolve in the runtime:\n  ${violations.join('\n  ')}`);
  });

  test('the anti-vacuity bound holds at limit-1, limit and limit+1', () => {
    assert.equal(scanIsVacuous(100), true);
    assert.equal(scanIsVacuous(101), false);
    assert.equal(scanIsVacuous(102), false);
  });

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

  test('extraction reads invocations from fences and backticks, not prose or placeholders', () => {
    const sample = [
      'Format the JSON output from gsd-tools query into a human-readable display.',
      'Run `gsd_run query phase.list-plans 1` to list the plans.',
      '```bash',
      'gsd_run query verify.plan-structure "$PLAN_PATH"',
      'gsd_run query milestone release-tags --map "$M"',
      'gsd_run query <verb>',
      'gsd_run query "$CMD"',
      '```',
    ].join('\n');
    assert.deepStrictEqual(extractQueryNames(sample),
      ['phase.list-plans', 'verify.plan-structure', 'milestone release-tags']);
    assert.deepStrictEqual(extractQueryCalls(sample).map((c) => c.line), [2, 4, 5]);
  });

  test('the probe classifier fails only sdk_unknown_command envelopes, never other reasons', () => {
    const envelope = (reason, message) => JSON.stringify({ ok: false, reason, message });
    assert.equal(classifyProbe({ timedOut: false, exitCode: 1, stdout: '', stderr: envelope(ERROR_REASON.SDK_UNKNOWN_COMMAND, 'Unknown command: zz') }).kind, 'unresolved');
    assert.equal(classifyProbe({ timedOut: false, exitCode: 1, stdout: '', stderr: envelope(ERROR_REASON.USAGE, 'Usage: x') }).kind, 'resolved');
    assert.equal(classifyProbe({ timedOut: false, exitCode: 0, stdout: '{"ok":true}', stderr: '' }).kind, 'resolved');
    assert.equal(classifyProbe({ timedOut: true, exitCode: null, stdout: '', stderr: '' }).kind, 'cannot-classify');
    assert.equal(classifyProbe({ timedOut: false, exitCode: 1, stdout: '', stderr: 'not json at all' }).kind, 'cannot-classify');
    // A check that ran and failed: plain stderr, the command's own result on stdout.
    assert.equal(classifyProbe({ timedOut: false, exitCode: 42, stdout: '{"ok":false,"checks":[]}', stderr: 'FATAL: x\nRefusing to continue' }).kind, 'resolved');
    assert.equal(classifyProbe({ timedOut: false, exitCode: 42, stdout: '{"checks":[]}', stderr: 'FATAL: x' }).kind, 'cannot-classify');
    assert.equal(classifyProbe({ timedOut: false, exitCode: 1, stdout: 'not json', stderr: 'FATAL: x' }).kind, 'cannot-classify');
    assert.equal(classifyProbe({ timedOut: false, exitCode: 1, stdout: '{"ok":false}', stderr: envelope(ERROR_REASON.SDK_UNKNOWN_COMMAND, 'Unknown command: zz') }).kind, 'unresolved');
  });

  describe('extraction properties', () => {
    const nameArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}(\.[a-z][a-z0-9-]{0,10})$/);

    test('a backticked invocation yields exactly its name', () => {
      fc.assert(fc.property(nameArb, (name) => {
        assert.deepStrictEqual(extractQueryNames('Run `gsd_run query ' + name + ' --x` now.'), [name]);
      }));
    });

    test('a dotless head plus a bare word yields the space-form name', () => {
      const wordArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/);
      fc.assert(fc.property(wordArb, wordArb, (head, sub) => {
        assert.deepStrictEqual(
          extractQueryNames('Run `gsd_run query ' + head + ' ' + sub + ' --x` now.'),
          [head + ' ' + sub]);
      }));
    });

    test('a fenced invocation yields exactly its name', () => {
      fc.assert(fc.property(nameArb, (name) => {
        const text = ['```bash', `gsd-tools query ${name} "$ARG"`, '```'].join('\n');
        assert.deepStrictEqual(extractQueryNames(text), [name]);
      }));
    });

    test('an unfenced, unbackticked prose invocation yields nothing', () => {
      const noBacktick = fc.string().filter((s) => !s.includes('`'));
      fc.assert(fc.property(noBacktick, (s) => {
        assert.deepStrictEqual(extractQueryNames('gsd_run query <' + s + '>'), []);
      }));
    });
  });
});

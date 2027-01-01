'use strict';

/**
 * U2 — in-process GateVerdict tests for `check decision-coverage-verify` (#5139, epic #5056, ADR-5057 §4).
 *
 * FAILING-FIRST (RED): `gsd-core/bin/lib/gate-decision-coverage-verify.cjs` does not exist yet, so this file
 * fails at require time on origin/next. The module must export
 * `evaluateDecisionCoverageVerify({ projectDir, args })` where `args` is the argv AFTER the verb, returning a
 * GateVerdict ({ outcome, block, payload }) for every arm that prints a payload today and a
 * GateUsageFailure ({ failure: { code, message } }) for every arm that calls `error()` today.
 *
 * Every payload below was captured by EXECUTING the pre-move router (`gsd-tools check decision-coverage-verify`)
 * on origin/next in a fixture project; the tests compare the deep value AND the serialized key
 * order (stdout is byte-identical only if the payload's insertion order is preserved). One text is
 * newer: the note in U2h's message about commits that could not be determined (#7317).
 * `outcome`/`block` are the new GateVerdict fields; their mapping from today's payload is
 * recorded per case (see 50-test-matrix.md, API contract).
 *
 * Each case also asserts the gate never writes to process.stdout / process.stderr: only the
 * router formats output (design D2).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempProject, createTempGitProject, cleanup } = require('./helpers.cjs');
const { tempRootAliases, canonicalizeTempPaths } = require('./helpers/path-compare.cjs');

const gate = require('../gsd-core/bin/lib/gate-decision-coverage-verify.cjs');
const { isGateUsageFailure } = require('../gsd-core/bin/lib/gate-verdict.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

function w(dir, rel, content) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

const h = { w };

const CASES = [
  {
    id: 'U2a',
    title: 'disabled by nested config -> skip, blocking false',
    setup(dir, h) {
      h.w(dir, '.planning/config.json', '{"workflow":{"context_coverage_gate":false}}');
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'skip',
    block: false,
    expected() {
      return {
        skipped: true,
        blocking: false,
        reason: 'workflow.context_coverage_gate is false',
        total: 0,
        honored: 0,
        not_honored: [],
        message: 'Decision coverage gate disabled by config.',
      };
    },
  },
  {
    id: 'U2b',
    title: 'CONTEXT.md absent -> skip',
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-01-PLAN.md', '# p\n');
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'skip',
    block: false,
    expected() {
      return {
        skipped: true,
        blocking: false,
        reason: 'CONTEXT.md missing',
        total: 0,
        honored: 0,
        not_honored: [],
        message: 'No CONTEXT.md - nothing to check.',
      };
    },
  },
  {
    id: 'U2c',
    title: 'no context argument -> skip (CONTEXT.md missing)',
    args() { return ['.planning/phases/01-x']; },
    outcome: 'skip',
    block: false,
    expected() {
      return {
        skipped: true,
        blocking: false,
        reason: 'CONTEXT.md missing',
        total: 0,
        honored: 0,
        not_honored: [],
        message: 'No CONTEXT.md - nothing to check.',
      };
    },
  },
  {
    id: 'U2d',
    title: 'partial parse -> could-not-parse advisory, total counts extracted decisions',
    stderrPrefix: 'parseDecisions:',
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '- **D4x-01:** malformed id', '</decisions>', ''].join('\n'));
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'advisory',
    block: false,
    expected() {
      return {
        skipped: false,
        blocking: false,
        reason: 'could-not-parse',
        total: 1,
        honored: 0,
        not_honored: [],
        message: 'Decision coverage verify (warning): decisions could not be fully parsed — one or more decision lines are not in a form the gate reads (a `- **D-NN ...**` bullet missing its `:` or ` — ` separator or with a phase prefix that is not a digit run, or a decision written as a heading, a plain, starred or numbered bullet, a bare bold line, or with a glyph before its id). Rewrite them as `- **D-NN:** text` in the CONTEXT.md decisions block.',
      };
    },
  },
  {
    id: 'U2e',
    title: 'full miss parse -> could-not-parse advisory, total 0',
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **DEC-01:** Unsupported id grammar', '</decisions>', ''].join('\n'));
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'advisory',
    block: false,
    expected() {
      return {
        skipped: false,
        blocking: false,
        reason: 'could-not-parse',
        total: 0,
        honored: 0,
        not_honored: [],
        message: 'Decision coverage verify (warning): could not parse decisions — possible format mismatch. Check the formatting of the CONTEXT.md decisions block (accepted forms: `- **D-NN:** text`, `- **D4-NN:** text` (phase-prefixed), `- **D-NN — title** body`).',
      };
    },
  },
  {
    id: 'U2f',
    title: 'no trackable decisions -> skip',
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', '# Phase\n\nNothing decision-shaped here.\n');
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'skip',
    block: false,
    expected() {
      return {
        skipped: true,
        blocking: false,
        reason: 'no trackable decisions',
        total: 0,
        honored: 0,
        not_honored: [],
        message: 'No trackable decisions in CONTEXT.md.',
      };
    },
  },
  {
    id: 'U2g',
    title: 'decision honored in a plan -> honored, not blocking',
    git: true,
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n'));
      h.w(dir, '.planning/phases/01-x/01-01-PLAN.md', '<objective>Honor D-01</objective>\n');
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'pass',
    block: false,
    expected() {
      return {
        skipped: false,
        blocking: false,
        total: 1,
        honored: 1,
        not_honored: [],
        message: 'All trackable CONTEXT.md decisions are honored by shipped artifacts.',
      };
    },
  },
  {
    id: 'U2h',
    title: 'decision never referenced -> not_honored, still blocking:false',
    git: true,
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n'));
      h.w(dir, '.planning/phases/01-x/01-01-PLAN.md', '<objective>Unrelated work</objective>\n');
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'advisory',
    block: false,
    expected() {
      return {
        skipped: false,
        blocking: false,
        total: 1,
        honored: 0,
        not_honored: [
          {
            id: 'D-01',
            text: 'Use PostgreSQL for the primary datastore layer',
            category: '',
          },
        ],
        message: '### Decision Coverage (warning)\n\n1 decision(s) not found in shipped artifacts:\n\n- **D-01** (uncategorized): Use PostgreSQL for the primary datastore layer\n\nThis is a soft warning - verification status is unchanged.\n\nThe phase\'s commits could not be determined (no-summary:no-phase-start-anchor), so evidence in them was not seen.',
      };
    },
  },
  {
    id: 'U2i',
    title: 'decision honored only via a SUMMARY files_modified file',
    git: true,
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n'));
      h.w(dir, '.planning/phases/01-x/01-01-PLAN.md', '<objective>Unrelated work</objective>\n');
      h.w(dir, '.planning/phases/01-x/01-01-SUMMARY.md', ['---', 'files_modified:', '  - src/store.js', '---', 'Done.', ''].join('\n'));
      h.w(dir, 'src/store.js', '// implements D-01\n');
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'pass',
    block: false,
    expected() {
      return {
        skipped: false,
        blocking: false,
        total: 1,
        honored: 1,
        not_honored: [],
        message: 'All trackable CONTEXT.md decisions are honored by shipped artifacts.',
      };
    },
  },
  {
    id: 'U2j',
    title: 'phase dir escaping the project root is a usage failure',
    args() { return ['../outside', '.planning/phases/01-x/01-CONTEXT.md']; },
    usage: { code: 'usage', message: 'path escapes its allowed directory: ../outside' },
  },
  {
    // #5170: CONTEXT.md that exists but cannot be read used to be extracted as '' text and answered
    // "no trackable decisions" (a skip). The gate stays advisory (block:false); the OUTCOME is
    // `unreadable`, so the exit status is UNAVAILABLE.
    id: 'U2k',
    title: 'CONTEXT.md that cannot be read -> unreadable outcome (advisory, block:false), never "no trackable decisions" (read failure injected)',
    git: true,
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n'));
      const real = fs.readFileSync;
      fs.readFileSync = function (p, ...rest) {
        if (String(p).endsWith('01-CONTEXT.md')) {
          const err = new Error('EACCES: simulated read failure');
          err.code = 'EACCES';
          throw err;
        }
        return real.call(fs, p, ...rest);
      };
      return function restore() { fs.readFileSync = real; };
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'unreadable',
    block: false,
    expected(dir, real) {
      const readError = `${real}/.planning/phases/01-x/01-CONTEXT.md: EACCES`;
      return {
        skipped: false,
        blocking: false,
        reason: 'unreadable evidence',
        total: null,
        honored: null,
        not_honored: [],
        readError,
        message: `Decision coverage verify (warning): could not read its evidence (${readError}); no decision was checked.`,
      };
    },
  },
  {
    // A listed `files_modified` file that cannot be read is not a file that fails to honor the decision.
    id: 'U2l',
    title: 'a SUMMARY files_modified file that cannot be read -> unreadable outcome, not "not honored" (read failure injected)',
    git: true,
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n'));
      h.w(dir, '.planning/phases/01-x/01-01-PLAN.md', '<objective>Unrelated work</objective>\n');
      h.w(dir, '.planning/phases/01-x/01-01-SUMMARY.md', ['---', 'files_modified:', '  - src/store.js', '---', 'Done.', ''].join('\n'));
      h.w(dir, 'src/store.js', '// implements D-01\n');
      // The listed file is read by `openSync` and `readSync` (the bounded reader), so the failure is put there.
      const { openSync, readSync } = fs;
      const listed = new Set();
      fs.openSync = function (p, ...rest) {
        const fd = openSync.call(fs, p, ...rest);
        if (String(p).endsWith('store.js')) listed.add(fd);
        else listed.delete(fd);
        return fd;
      };
      fs.readSync = function (fd, ...rest) {
        if (listed.has(fd)) {
          const err = new Error('EIO: simulated read failure');
          err.code = 'EIO';
          throw err;
        }
        return readSync.call(fs, fd, ...rest);
      };
      return function restore() { Object.assign(fs, { openSync, readSync }); };
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'unreadable',
    block: false,
    expected(dir, real) {
      const readError = `${real}/src/store.js: EIO`;
      return {
        skipped: false,
        blocking: false,
        reason: 'unreadable evidence',
        total: null,
        honored: null,
        not_honored: [],
        readError,
        message: `Decision coverage verify (warning): could not read its evidence (${readError}); no decision was checked.`,
      };
    },
  },
  {
    // #4939: mirror of the plan gate. Verify stays advisory, but a phase-dir argument that names no directory
    // scanned nothing, so no decision may be reported "not honored".
    id: 'U2o',
    title: 'phase dir that does not exist -> advisory, reason "phase directory not found", null totals (#4939)',
    git: true,
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n'));
    },
    args() { return ['1', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'advisory',
    block: false,
    expected() {
      return {
        skipped: false,
        blocking: false,
        reason: 'phase directory not found',
        total: null,
        honored: null,
        not_honored: [],
        message: 'Decision coverage verify (warning): the phase directory "1" does not exist, so no plans or summaries were scanned. Pass the phase DIRECTORY (e.g. .planning/phases/01-slug), not the phase number.',
      };
    },
  },
  {
    id: 'U2p',
    title: 'a FILE in the phase-dir slot -> advisory, reason "phase path is not a directory", null totals (#4939)',
    git: true,
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n'));
    },
    args() { return ['.planning/phases/01-x/01-CONTEXT.md', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'advisory',
    block: false,
    expected() {
      return {
        skipped: false,
        blocking: false,
        reason: 'phase path is not a directory',
        total: null,
        honored: null,
        not_honored: [],
        message: 'Decision coverage verify (warning): the phase directory ".planning/phases/01-x/01-CONTEXT.md" is a file, not a directory, so no plans or summaries were scanned. Pass the phase DIRECTORY (e.g. .planning/phases/01-slug), not the phase number.',
      };
    },
  },
  {
    id: 'U2q',
    title: 'phase dir whose stat fails with EACCES -> unreadable outcome, reason "phase directory unreadable" (stat failure injected, #4939)',
    git: true,
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n'));
      const real = fs.statSync;
      fs.statSync = function (p, ...rest) {
        if (String(p).endsWith('01-x')) {
          const err = new Error('EACCES: simulated stat failure');
          err.code = 'EACCES';
          throw err;
        }
        return real.call(fs, p, ...rest);
      };
      return function restore() { fs.statSync = real; };
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'unreadable',
    block: false,
    expected() {
      return {
        skipped: false,
        blocking: false,
        reason: 'phase directory unreadable',
        total: null,
        honored: null,
        not_honored: [],
        message: 'Decision coverage verify (warning): the phase directory ".planning/phases/01-x" could not be read (EACCES), so no plans or summaries were scanned. Check that the directory is readable.',
      };
    },
  },
  {
    id: 'U2r',
    title: 'phase dir that holds no PLAN or SUMMARY file -> advisory, reason "phase directory holds no plans", null totals (#4939)',
    git: true,
    setup(dir, h) {
      h.w(dir, '.planning/phases/01-x/01-CONTEXT.md', ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n'));
    },
    args() { return ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md']; },
    outcome: 'advisory',
    block: false,
    expected() {
      return {
        skipped: false,
        blocking: false,
        reason: 'phase directory holds no plans',
        total: null,
        honored: null,
        not_honored: [],
        message: 'Decision coverage verify (warning): the phase directory ".planning/phases/01-x" holds no PLAN or SUMMARY files, so nothing was scanned. Pass the phase DIRECTORY that holds the plans (e.g. .planning/phases/01-slug), not the phase number.',
      };
    },
  },
];

function run(c) {
  const dir = c.git ? createTempGitProject('gate-u2-') : createTempProject('gate-u2-');
  const real = fs.realpathSync(dir);
  const aliases = tempRootAliases(dir);
  const writes = [];
  const outWrite = process.stdout.write;
  const errWrite = process.stderr.write;
  let restore;
  let result;
  try {
    restore = c.setup ? c.setup(dir, h) : undefined;
    process.stdout.write = (chunk) => {
      writes.push({ stream: 'stdout', chunk: String(chunk) });
      return true;
    };
    process.stderr.write = (chunk) => {
      writes.push({ stream: 'stderr', chunk: String(chunk) });
      return true;
    };
    result = gate.evaluateDecisionCoverageVerify({ ctx: resolveProjectContext(dir), args: c.args(dir) });
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
    if (typeof restore === 'function') restore();
    cleanup(dir);
  }
  return { result, writes, dir, real, aliases };
}

describe('U2 evaluateDecisionCoverageVerify', () => {
  for (const c of CASES) {
    test(`${c.id}: ${c.title}`, () => {
      const { result, writes, dir, real, aliases } = run(c);
      const unexpected = writes.filter(
        (w) => !(c.stderrPrefix && w.stream === 'stderr' && w.chunk.startsWith(c.stderrPrefix)),
      );
      assert.deepStrictEqual(unexpected, [], 'a gate module must not write to stdout/stderr');
      if (c.usage) {
        assert.equal(isGateUsageFailure(result), true);
        assert.deepStrictEqual(result, { failure: { code: c.usage.code, message: c.usage.message } });
        return;
      }
      assert.equal(isGateUsageFailure(result), false);
      assert.equal(result.outcome, c.outcome);
      assert.equal(result.block, c.block);
      const expected = canonicalizeTempPaths(c.expected(dir, real), aliases);
      const actual = canonicalizeTempPaths(result.payload, aliases);
      assert.deepStrictEqual(actual, expected);
      assert.equal(JSON.stringify(actual), JSON.stringify(expected), 'payload key order is part of the contract');
    });
  }
});

describe('U3 tracker-resolved task content (#5317)', () => {
  const tcr = require('../gsd-core/bin/lib/task-content-resolution.cjs');
  const CTX = ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '</decisions>', ''].join('\n');
  const content = (action) => ({ action, verify: null, acceptanceCriteria: [], readFirst: [], done: null });
  const TRACKED = '<task type="auto" tracker-id="beads:X-1">\n<action>stub</action>\n</task>\n';

  function evalWith(plan, deps) {
    const dir = createTempGitProject('gate-u3-');
    try {
      w(dir, '.planning/phases/01-x/01-CONTEXT.md', CTX);
      w(dir, '.planning/phases/01-x/01-01-PLAN.md', plan);
      return gate.evaluateDecisionCoverageVerify({
        ctx: resolveProjectContext(dir),
        args: ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md'],
        deps,
      });
    } finally {
      cleanup(dir);
    }
  }
  const stub = (r) => ({ loadCapabilities: () => [], resolveTaskContentFn: () => r });

  test('a: decision cited only in resolver text is honored', () => {
    const r = evalWith(TRACKED, stub({ kind: 'resolved', content: content('D-01: use postgres') }));
    assert.equal(r.outcome, 'pass');
    assert.equal(r.payload.honored, 1);
    assert.equal(r.block, false);
  });

  const errors = {
    ambiguous: () => new tcr.ResolverAmbiguousError('beads', ['a', 'b']),
    failed: () => new tcr.ResolverFailedError('bd', 1, 'boom'),
    timeout: () => new tcr.ResolverTimeoutError('bd', 10),
    malformed: () => new tcr.ResolverMalformedOutputError('bd', 'bad json', 'x'),
  };
  for (const [name, make] of Object.entries(errors)) {
    test(`b: ${name} resolver error -> unreadable, never honored`, () => {
      const r = evalWith(TRACKED, { loadCapabilities: () => [], resolveTaskContentFn: () => { throw make(); } });
      assert.equal(r.outcome, 'unreadable');
      assert.equal(r.block, false);
      assert.match(r.payload.readError, /^beads:X-1: /);
      assert.equal(r.payload.honored, null);
    });
  }

  for (const kind of ['not-applicable', 'empty']) {
    test(`c: ${kind} adds nothing`, () => {
      const r = evalWith(TRACKED, stub({ kind }));
      assert.equal(r.outcome, 'advisory');
      assert.equal(r.payload.honored, 0);
    });
  }

  test('d: non-Resolver error propagates', () => {
    assert.throws(
      () => evalWith(TRACKED, { loadCapabilities: () => [], resolveTaskContentFn: () => { throw new TypeError('bug'); } }),
      TypeError,
    );
  });

  test('e: plan without tracker-id never calls the stub', () => {
    let calls = 0;
    const r = evalWith('<objective>Unrelated</objective>\n', {
      loadCapabilities: () => { calls++; return []; },
      resolveTaskContentFn: () => { calls++; return { kind: 'resolved', content: content('D-01') }; },
    });
    assert.equal(calls, 0);
    assert.equal(r.outcome, 'advisory');
  });

  test('f: throwing capability registry -> unreadable, no throw', () => {
    const r = evalWith(TRACKED, { loadCapabilities: () => { throw new Error('boom'); }, resolveTaskContentFn: () => ({ kind: 'resolved', content: content('D-01') }) });
    assert.equal(r.outcome, 'unreadable');
    assert.match(r.payload.readError, /capability registry unreadable/);
  });

  test('g: tracker-id= only in prose/fence -> deps never called, same as no deps', () => {
    const plan = 'prose tracker-id="beads:X-1"\n```\n<task tracker-id="beads:X-2">\n```\n';
    let calls = 0;
    const deps = { loadCapabilities: () => { calls++; return []; }, resolveTaskContentFn: () => { calls++; return { kind: 'no-resolver' }; } };
    const withDeps = evalWith(plan, deps);
    assert.equal(calls, 0);
    assert.deepStrictEqual(withDeps, evalWith(plan, undefined));
  });

  test('h: same trackerId twice resolves once', () => {
    let calls = 0;
    const r = evalWith(TRACKED + TRACKED, { loadCapabilities: () => [], resolveTaskContentFn: () => { calls++; return { kind: 'resolved', content: content('D-01') }; } });
    assert.equal(calls, 1);
    assert.equal(r.payload.honored, 1);
  });

  test('i: D-01 only inside a fenced block of resolved text is not honored', () => {
    const r = evalWith(TRACKED, stub({ kind: 'resolved', content: content('intro\n```\nD-01: fenced\n```\n') }));
    assert.equal(r.payload.honored, 0);
    assert.equal(r.outcome, 'advisory');
  });

  test('j: checkpoint task with tracker-id never reaches the resolver', () => {
    let calls = 0;
    evalWith('<task type="checkpoint:human-verify" tracker-id="beads:X-9">\n<action>stub</action>\n</task>\n', {
      loadCapabilities: () => { calls++; return []; },
      resolveTaskContentFn: () => { calls++; return { kind: 'resolved', content: content('D-01') }; },
    });
    assert.equal(calls, 0);
  });

  const full = (over) => ({ kind: 'resolved', content: { action: null, verify: null, acceptanceCriteria: [], readFirst: [], done: null, ...over } });
  const FIELDS = {
    verify: { verify: 'D-01 check' },
    acceptanceCriteria: { acceptanceCriteria: ['D-01 holds'] },
    readFirst: { readFirst: ['D-01 notes'] },
    done: { done: 'D-01 done' },
  };
  for (const [field, over] of Object.entries(FIELDS)) {
    test(`k: decision cited only in resolver ${field} is honored`, () => {
      const r = evalWith(TRACKED, stub(full(over)));
      assert.equal(r.outcome, 'pass');
      assert.equal(r.payload.honored, 1);
    });
  }

  test('l: multi-plan phase keeps resolver text and inline citations aligned', (t) => {
    const ctx2 = ['<decisions>', '- **D-01:** Use PostgreSQL for the primary datastore layer', '- **D-02:** Use Redis for the session cache layer', '</decisions>', ''].join('\n');
    const dir = createTempGitProject('gate-u3l-');
    t.after(() => cleanup(dir));
    w(dir, '.planning/phases/01-x/01-CONTEXT.md', ctx2);
    w(dir, '.planning/phases/01-x/01-01-PLAN.md', '<objective>Honor D-02</objective>\n');
    w(dir, '.planning/phases/01-x/01-02-PLAN.md', TRACKED);
    const r = gate.evaluateDecisionCoverageVerify({
      ctx: resolveProjectContext(dir),
      args: ['.planning/phases/01-x', '.planning/phases/01-x/01-CONTEXT.md'],
      deps: stub({ kind: 'resolved', content: content('D-01: use postgres') }),
    });
    assert.equal(r.payload.honored, 2);
    assert.equal(r.outcome, 'pass');
  });

  test('n: tracker id "-" or holding control chars is rejected by the seam before any resolver', () => {
    for (const bad of ['beads:--flag', 'beads: -x', 'beads:X\u0001']) {
      const r = evalWith(TRACKED.replace('beads:X-1', bad), { loadCapabilities: () => [] });
      assert.equal(r.outcome, 'unreadable');
      assert.match(r.payload.readError, /tracker-id rejected/);
    }
  });

  test('o: aggregate budget exhausted -> unreadable before the next spawn', () => {
    const support = require('../gsd-core/bin/lib/decision-coverage-support.cjs');
    let t = 0, calls = 0;
    const r = evalWith(TRACKED.replace('beads:X-1', 'beads:A-1') + TRACKED.replace('beads:X-1', 'beads:B-1'), {
      now: () => (t += support.TRACKER_RESOLVE_BUDGET_MS * 0.6),
      loadCapabilities: () => [],
      resolveTaskContentFn: () => { calls++; return { kind: 'resolved', content: content('D-01') }; },
    });
    assert.equal(calls, 1);
    assert.equal(r.outcome, 'unreadable');
    assert.match(r.payload.readError, /aggregate budget/);
  });

  test('p: budget boundary — spawn clamped to an integer remainder; elapsed >= budget (incl. fractional) rejected', () => {
    const B = require('../gsd-core/bin/lib/decision-coverage-support.cjs').TRACKER_RESOLVE_BUDGET_MS;
    for (const [elapsed, remaining] of [[B - 1.5, 1], [B - 1, 1], [B - 0.5, null], [B, null], [B + 1, null]]) {
      const ticks = [0, elapsed], seen = []; let k = 0;
      const r = evalWith(TRACKED, { now: () => ticks[Math.min(k++, 1)], loadCapabilities: () => [], resolveTaskContentFn: (i) => { seen.push(i.timeoutOverrideMs); return { kind: 'resolved', content: content('D-01') }; } });
      if (remaining === null) {
        assert.equal(r.outcome, 'unreadable');
        assert.deepStrictEqual(seen, []);
      } else {
        assert.equal(r.outcome, 'pass');
        assert.deepStrictEqual(seen, [remaining]);
      }
    }
  });

  const INLINE_TRACKED = '<objective>Honor D-01</objective>\n' + TRACKED;
  for (const kind of ['not-applicable', 'no-resolver', 'empty']) {
    test(`m: ${kind} retains inline citation next to a tracker stub task`, () => {
      const r = evalWith(INLINE_TRACKED, stub({ kind }));
      assert.equal(r.outcome, 'pass');
      assert.equal(r.payload.honored, 1);
    });
  }

  test('q: case/space variant TRACKER-ID still reaches the resolver', () => {
    const calls = [];
    const r = evalWith('<task type="auto" TRACKER-ID = "beads:X-1">\n<action>stub</action>\n</task>\n', {
      loadCapabilities: () => [],
      resolveTaskContentFn: (i) => { calls.push(i); return { kind: 'resolved', content: content('D-01') }; },
    });
    assert.equal(calls.length, 1);
    assert.equal(r.payload.honored, 1);
  });

  test('r: default loader with unknown prefix (first-party beads resolver exists) -> no-resolver arm, no throw', () => {
    const unknown = (x) => x.replace('beads:X-1', 'nosuchtracker:X-1');
    assert.equal(evalWith(unknown(INLINE_TRACKED), undefined).payload.honored, 1);
    const r = evalWith(unknown(TRACKED), undefined);
    assert.equal(r.outcome, 'unreadable');
    assert.match(r.payload.readError, /no task-content resolver installed/);
  });
});

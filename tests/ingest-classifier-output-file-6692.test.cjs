// allow-test-rule: source-text-is-the-product agent .md instruction surface see #1205
// The ingest-docs spawn contract and the gsd-doc-classifier definitions ARE the deployed behavior (#6692): the
// classifier used to be told to name its output with a SHA-256 prefix it has no tool to compute, so parallel
// classifiers invented differing names. The orchestrator now computes the name and passes it as OUTPUT_FILE.
'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { extractBashBlockContaining } = require('./helpers/pr-branch-filter.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const ROOT = path.join(__dirname, '..');
const INGEST = path.join(ROOT, 'gsd-core', 'workflows', 'ingest-docs.md');
const CLASSIFIERS = {
  full: path.join(ROOT, 'agents', 'gsd-doc-classifier.md'),
  compact: path.join(ROOT, 'agents', 'gsd-doc-classifier.compact.md'),
  pi: path.join(ROOT, 'pi', 'package-agents', 'gsd-doc-classifier.md'),
};

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

/** Run the orchestrator's shipped naming step with `paths` on stdin; returns { path -> output filename }. */
function outputTable(paths) {
  const block = extractBashBlockContaining(read(INGEST), 'classifier_output_table');
  const r = runHook('-c', [block], { interpreter: 'bash', input: paths.join('\n') + '\n', timeoutMs: PROBE_TIMEOUT_MS });
  assert.equal(r.exitCode, 0, r.stderr);
  const rows = r.stdout.split('\n').filter(Boolean).map((l) => l.split('\t'));
  assert.equal(rows.length, paths.length, 'one row per input path');
  return new Map(rows);
}

const expectedName = (slug, posixPath) => `${slug}-${crypto.createHash('sha256').update(posixPath).digest('hex').slice(0, 8)}.json`;

describe('#6692 the orchestrator names each classifier output file', () => {
  test('the name is <slug>-<first 8 hex of SHA-256 of the path>.json (golden, recomputed independently)', () => {
    const p = '/repo/docs/adr/0001-use-postgres.md';
    assert.equal(outputTable([p]).get(p), expectedName('0001-use-postgres', p));
  });

  test('the shipped naming program carries no backslash, which a Windows argv round-trip rewrites inside node -e text', () => {
    const block = extractBashBlockContaining(read(INGEST), 'classifier_output_table');
    assert.equal(block.includes('\\'), false, 'a backslash in the node -e program broke the merge-group Windows lane (#6692)');
  });

  test('CRLF-terminated stdin lines get the same names as LF-terminated ones', () => {
    const block = extractBashBlockContaining(read(INGEST), 'classifier_output_table');
    const p = '/repo/docs/crlf/spec.md';
    const r = runHook('-c', [block], { interpreter: 'bash', input: `${p}\r\n`, timeoutMs: PROBE_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout.trim(), `${p}\t${expectedName('spec', p)}`);
  });

  test('two same-basename documents in different folders get distinct names', () => {
    const a = '/repo/docs/a/README.md';
    const b = '/repo/docs/b/README.md';
    const t = outputTable([a, b]);
    assert.notEqual(t.get(a), t.get(b));
    assert.equal(t.get(a), expectedName('README', a));
  });

  test('the mapping is deterministic across runs and independent of the other paths in the batch', () => {
    const p = '/repo/docs/x/spec.md';
    assert.equal(outputTable([p]).get(p), outputTable(['/other/y.md', p]).get(p));
  });

  test('the slug is the filename without its last extension, non-alphanumerics replaced by a hyphen', () => {
    const p = '/repo/docs/My Design (v2).final.md';
    assert.equal(outputTable([p]).get(p), expectedName('My-Design--v2--final', p));
  });

  test('a dotfile with no stem still gets a non-empty slug', () => {
    const p = '/repo/docs/.md';
    assert.equal(outputTable([p]).get(p), expectedName('doc', p));
  });

  test('a Windows path hashes and slugs like its POSIX form', () => {
    const win = 'C:\\repo\\docs\\README.md';
    assert.equal(outputTable([win]).get(win), expectedName('README', 'C:/repo/docs/README.md'));
  });

  test('a path with a single quote or a space is passed through intact', () => {
    const a = "/repo/it's here/spec.md";
    const b = '/repo/it s here/spec.md';
    const t = outputTable([a, b]);
    assert.notEqual(t.get(a), t.get(b));
    assert.equal(t.get(a), expectedName('spec', a));
  });

  test('property: distinct paths never share a name; the same path always gets the same name', () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.stringMatching(/^\/[a-z]{1,6}\/[a-z0-9 ]{1,6}\/(README|spec|index)\.md$/), { minLength: 2, maxLength: 5 }), (paths) => {
        const first = outputTable(paths);
        const second = outputTable([...paths].reverse());
        return new Set(first.values()).size === paths.length && paths.every((p) => first.get(p) === second.get(p));
      }),
      { numRuns: 15 },
    );
  });
});

describe('#6692 the spawn contract and every classifier copy agree on OUTPUT_FILE', () => {
  test('the ingest-docs per-spawn fields list an orchestrator-computed OUTPUT_FILE', () => {
    assert.match(read(INGEST), /^- `OUTPUT_FILE` — .*classifier_output_table/m);
  });

  test('the OUTPUT_DIR spawn field is unchanged', () => {
    assert.match(read(INGEST), /^- `OUTPUT_DIR` — `\{intel_dir\}\/classifications`/m);
  });

  for (const [name, file] of Object.entries(CLASSIFIERS)) {
    test(`${name}: lists OUTPUT_FILE as an input, writes to it, and computes no hash`, () => {
      const text = read(file);
      const inputs = text.slice(text.indexOf('parse_input'), text.indexOf('heuristic_classification'));
      assert.match(inputs, /`OUTPUT_FILE`/, 'OUTPUT_FILE must be one of the prompt inputs');
      const write = text.slice(text.indexOf('name="write_output"'));
      assert.match(write, /exactly the `OUTPUT_FILE` path/);
      assert.match(write, /never derive, compute or alter a file name/);
      assert.doesNotMatch(text, /SHA-256|source_hash/i);
      assert.match(text, /written, at OUTPUT_FILE/);
    });
  }
});

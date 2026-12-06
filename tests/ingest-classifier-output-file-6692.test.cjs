// allow-test-rule: source-text-is-the-product agent .md instruction surface see #1205
// The ingest-docs spawn contract and the gsd-doc-classifier definitions ARE the deployed behavior (#6692): the
// classifier used to be told to name its output with a SHA-256 prefix it has no tool to compute, so parallel
// classifiers invented differing names. The orchestrator now computes the name and passes it as OUTPUT_FILE.
'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fc = require('fast-check');

const { extractBashBlockContaining } = require('./helpers/pr-branch-filter.cjs');

const ROOT = path.join(__dirname, '..');
const INGEST = path.join(ROOT, 'gsd-core', 'workflows', 'ingest-docs.md');
const CLASSIFIERS = {
  full: path.join(ROOT, 'agents', 'gsd-doc-classifier.md'),
  compact: path.join(ROOT, 'agents', 'gsd-doc-classifier.compact.md'),
  pi: path.join(ROOT, 'pi', 'package-agents', 'gsd-doc-classifier.md'),
};

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

/** Run the orchestrator's shipped naming function for each path; returns the names in order. */
function outputNames(paths) {
  const block = extractBashBlockContaining(read(INGEST), 'classifier_output_file');
  const script = `${block}\nfor p in "$@"; do classifier_output_file "$p"; done`;
  const r = spawnSync('bash', ['-c', script, 'bash', ...paths], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter(Boolean);
}

describe('#6692 the orchestrator names each classifier output file', () => {
  test('two same-basename documents in different folders get distinct names', () => {
    const [a, b] = outputNames(['/repo/docs/a/README.md', '/repo/docs/b/README.md']);
    assert.notEqual(a, b);
    assert.match(a, /^README-[0-9a-f]{8}\.json$/);
    assert.match(b, /^README-[0-9a-f]{8}\.json$/);
  });

  test('the name is deterministic across runs', () => {
    const p = '/repo/docs/adr/0001-use-postgres.md';
    assert.deepEqual(outputNames([p]), outputNames([p]));
  });

  test('the slug is the filename without extension with non-alphanumerics replaced by a hyphen', () => {
    const [n] = outputNames(['/repo/docs/My Design (v2).final.md']);
    assert.match(n, /^My-Design--v2--final-[0-9a-f]{8}\.json$/);
  });

  test('a path with a single quote or a space is passed through intact', () => {
    const [a, b] = outputNames(["/repo/it's here/spec.md", '/repo/it s here/spec.md']);
    assert.notEqual(a, b);
  });

  test('property: distinct paths never share a name, equal paths always do', () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.stringMatching(/^\/[a-z]{1,6}\/[a-z]{1,6}\/README\.md$/), { minLength: 2, maxLength: 4 }), (paths) => {
        const names = outputNames(paths);
        return new Set(names).size === paths.length;
      }),
      { numRuns: 15 },
    );
  });
});

describe('#6692 the spawn contract and every classifier copy agree on OUTPUT_FILE', () => {
  test('the ingest-docs per-spawn fields list an orchestrator-computed OUTPUT_FILE', () => {
    assert.match(read(INGEST), /^- `OUTPUT_FILE` — .*classifier_output_file/m);
  });

  test('the OUTPUT_DIR spawn field is unchanged', () => {
    assert.match(read(INGEST), /^- `OUTPUT_DIR` — `\{intel_dir\}\/classifications`/m);
  });

  for (const [name, file] of Object.entries(CLASSIFIERS)) {
    test(`${name}: writes to the supplied OUTPUT_FILE and computes no hash`, () => {
      const text = read(file);
      assert.match(text, /OUTPUT_FILE/);
      assert.doesNotMatch(text, /SHA-256|source_hash/i);
      assert.match(text, /never (?:derive|compute)/i);
    });
  }
});

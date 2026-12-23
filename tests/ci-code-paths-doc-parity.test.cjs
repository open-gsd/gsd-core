// #6981: docs/branch-protection.md lists the paths scripts/ci-test-scope.cjs treats as code.
'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const scope = require('../scripts/ci-test-scope.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const DOC = path.join(__dirname, '..', 'docs', 'branch-protection.md');
const CI_YAML_GLOBS = ['.github/**/*.yml', '.github/**/*.yaml'];

function section() {
  const text = splitLines(fs.readFileSync(DOC, 'utf8')).join('\n');
  const start = text.indexOf('### Canonical code-paths list');
  assert.notEqual(start, -1, 'section not found');
  const end = text.indexOf('\n### ', start + 4);
  return text.slice(start, end === -1 ? undefined : end);
}

// Fenced blocks of the section: [product code, CI YAML].
function blocks() {
  const lines = splitLines(section());
  return scanFencedBlocks(lines).map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).filter(Boolean));
}

const sample = (glob) => glob.replace('**/*', 'a/b').replace('**', 'a/b').replace('*', '.x');

function toRegExp(glob) {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*\*|\*/g, (s) => (s === '**' ? '.*' : '[^/]*'))}$`);
}

describe('canonical code-paths list (#6981)', () => {
  test('the section holds a product list and a CI YAML list', () => {
    const [product = [], ciYaml = []] = blocks();
    assert.ok(product.length > 0, 'product list is empty');
    assert.ok(ciYaml.length > 0, 'CI YAML list is missing');
  });

  test('every product prefix and file of the classifier is listed', () => {
    const [product] = blocks();
    const expected = [...scope.PRODUCT_PREFIXES.map((p) => `${p}**`), ...scope.PRODUCT_FILES, 'tsconfig*.json'];
    assert.deepEqual([...product].sort(), expected.sort());
  });

  test('every listed product path is product code', () => {
    const [product] = blocks();
    for (const glob of product) {
      assert.equal(scope.classify([sample(glob)]).product_changed, true, glob);
    }
  });

  test('CI YAML is listed on its own and is code but not product code', () => {
    const [, ciYaml] = blocks();
    assert.deepEqual(ciYaml, CI_YAML_GLOBS);
    for (const glob of ciYaml) {
      const result = scope.classify([sample(glob)]);
      assert.equal(result.code_changed, true, glob);
      assert.equal(result.product_changed, false, glob);
    }
  });

  test('every data-log exception is named in the section', () => {
    for (const file of scope.DATA_LOG_FILES) {
      assert.ok(section().includes(`\`${file}\``), file);
      assert.equal(scope.classify([file]).code_changed, false, file);
    }
  });

  test('property: a path matches the product list exactly when classify() calls it product code', () => {
    const [product] = blocks();
    const patterns = product.map(toRegExp);
    const heads = [...product.map((g) => sample(g)), 'docs/', '.changeset/', '.github/', 'tsconfig', 'other/', ''];
    const tail = fc.constantFrom('', '.cjs', '.json', '.md', '/x.cts', '/x.yml');
    fc.assert(fc.property(fc.constantFrom(...heads), tail, (head, end) => {
      const file = `${head}${end}`;
      fc.pre(file !== '' && !scope.DATA_LOG_FILES.has(file));
      assert.equal(scope.classify([file]).product_changed, patterns.some((re) => re.test(file)), file);
    }));
  });
});

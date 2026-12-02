'use strict';

// Regression for #5427: a PR body resolves a relative href against /pull/N, so it 404s. Every
// link in a PR template is absolute, except `?template=` links (maintainer ruling on #5427).
// A link to CONTRIBUTING.md carries an anchor that names a real heading there.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { slugify } = require('../scripts/gen-features.cjs');
const { tokenizeHeadings } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const ROOT = path.join(__dirname, '..');
const GITHUB_DIR = path.join(ROOT, '.github');
const TEMPLATE_DIR = path.join(GITHUB_DIR, 'PULL_REQUEST_TEMPLATE');
const TEMPLATES = [
  path.join(GITHUB_DIR, 'pull_request_template.md'),
  ...fs.readdirSync(TEMPLATE_DIR).map((name) => path.join(TEMPLATE_DIR, name)),
];
const CONTRIBUTING = 'https://github.com/open-gsd/gsd-core/blob/next/CONTRIBUTING.md';

// Inline `[t](dest)`, `href="dest"` and a reference definition `[t]: dest`.
const DESTINATIONS = [
  /\]\(\s*<?([^)\s>]*)/g,
  /\bhref\s*=\s*["']?([^"'\s>]*)/gi,
  /^[ \t>]*\[[^\]]+\]:\s*<?([^\s>]*)/gm,
];
const destinationsOf = (md) => DESTINATIONS.flatMap((re) => [...md.matchAll(re)].map((m) => m[1]));
const isRelative = (dest) => !/^[a-z][a-z0-9+.-]*:/i.test(dest)
  && !dest.startsWith('?template=') && !dest.startsWith('#');

describe('relative link classification (#5427)', () => {
  test('flags every relative form and spares the allowed ones', () => {
    const md = '[a](../CONTRIBUTING.md) [b](sub/x.md "t") <a href="../x.md">\n[c]: ../y.md\n'
      + '[d]: <../z.md>\n> [e]: ../w.md\n[f](?x=1) [g](?template) [h](?TEMPLATE=x)\n'
      + '[i](?template=fix.md) [j](https://x.test/y) [k](#top)';
    assert.deepEqual(destinationsOf(md).filter(isRelative).sort(), [
      '../CONTRIBUTING.md', '../w.md', '../x.md', '../y.md', '../z.md',
      '?TEMPLATE=x', '?template', '?x=1', 'sub/x.md',
    ]);
  });
});

describe('PR template links (#5427)', () => {
  const headings = new Set(tokenizeHeadings(
    fs.readFileSync(path.join(ROOT, 'CONTRIBUTING.md'), 'utf8'),
  ).map(({ text }) => slugify(text)));
  const anchorsOf = (md) => destinationsOf(md)
    .filter((dest) => dest.startsWith(`${CONTRIBUTING}#`))
    .map((dest) => dest.slice(CONTRIBUTING.length + 1));

  for (const file of TEMPLATES) {
    const name = path.relative(ROOT, file);
    const md = fs.readFileSync(file, 'utf8');
    test(`${name} has no relative link`, () => {
      assert.deepEqual(destinationsOf(md).filter(isRelative), []);
    });
    test(`${name} anchors name a CONTRIBUTING.md heading`, () => {
      assert.deepEqual(anchorsOf(md).filter((anchor) => !headings.has(anchor)), []);
    });
  }

  test('feature and enhancement link the Documentation Updates anchor', () => {
    for (const name of ['feature.md', 'enhancement.md']) {
      const md = fs.readFileSync(path.join(TEMPLATE_DIR, name), 'utf8');
      assert.deepEqual(anchorsOf(md), ['documentation-updates--update-the-relevant-docs'], name);
    }
  });
});

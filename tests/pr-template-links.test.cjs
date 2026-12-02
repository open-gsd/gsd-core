'use strict';

// Regression for #5427: a PR body resolves a relative href against /pull/N, so it 404s. Every
// link in a PR template is absolute, except `?template=` links (maintainer ruling on #5427).
// A link to CONTRIBUTING.md carries an anchor that names a real heading there.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { slugify } = require('../scripts/gen-features.cjs');
const { extractLinks, maskCode } = require('../scripts/gen-adr-index.cjs');
const { tokenizeHeadings } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const ROOT = path.join(__dirname, '..');
const GITHUB_DIR = path.join(ROOT, '.github');
const TEMPLATE_DIR = path.join(GITHUB_DIR, 'PULL_REQUEST_TEMPLATE');
const CONTRIBUTING = 'https://github.com/open-gsd/gsd-core/blob/next/CONTRIBUTING.md';

// Read in the tests, so a missing template or guide fails one named test, not the whole file.
const templates = () => [
  path.join(GITHUB_DIR, 'pull_request_template.md'),
  ...fs.readdirSync(TEMPLATE_DIR).map((name) => path.join(TEMPLATE_DIR, name)),
].map((file) => ({ name: path.relative(ROOT, file), md: fs.readFileSync(file, 'utf8') }));

// Inline links come from the one owner (`extractLinks`); `href=`/`src=`/`srcset=` and reference definitions
// `[t]: dest` are the forms it does not read.
const OTHER_DESTINATIONS = [
  /\b(?:href|src|srcset)\s*=\s*["']?([^"'\s>]*)/gi,
  /^[ \t>]*\[[^\]]+\]:\s*<?([^\s>]*)/gm,
];
const destinationsOf = (md) => [
  ...extractLinks(md).map(({ target }) => target.trim().replace(/^<?([^\s>]*).*$/, '$1')),
  ...OTHER_DESTINATIONS.flatMap((re) => [...maskCode(md).matchAll(re)].map((m) => m[1])),
];
const isRelative = (dest) => !/^[a-z][a-z0-9+.-]*:/i.test(dest)
  && !dest.startsWith('?template=') && !dest.startsWith('#');
const anchorsOf = (md) => destinationsOf(md)
  .filter((dest) => dest.startsWith(`${CONTRIBUTING}#`))
  .map((dest) => dest.slice(CONTRIBUTING.length + 1));

describe('relative link classification (#5427)', () => {
  test('flags every relative form and spares the allowed ones', () => {
    const md = '[a](../CONTRIBUTING.md) [b](sub/x.md "t") <a href="../x.md">\n'
      + '<img src="../i.png"> <source srcset="../s.png">\n'
      + '[c]: ../y.md\n[d]: <../z.md>\n> [e]: ../w.md\n[f](?x=1) [g](?template) [h](?TEMPLATE=x)\n'
      + '[i](?template=fix.md) [j](https://x.test/y) [k](#top) `[l](../code.md)`';
    assert.deepEqual(destinationsOf(md).filter(isRelative).sort(), [
      '../CONTRIBUTING.md', '../i.png', '../s.png', '../w.md', '../x.md', '../y.md', '../z.md',
      '?TEMPLATE=x', '?template', '?x=1', 'sub/x.md',
    ]);
  });
});

describe('PR template links (#5427)', () => {
  test('no template has a relative link', () => {
    const relative = templates()
      .map(({ name, md }) => [name, destinationsOf(md).filter(isRelative)])
      .filter(([, dests]) => dests.length);
    assert.deepEqual(relative, []);
  });

  test('CONTRIBUTING.md anchors in templates name a real heading', () => {
    const headings = new Set(tokenizeHeadings(
      fs.readFileSync(path.join(ROOT, 'CONTRIBUTING.md'), 'utf8'),
    ).map(({ text }) => slugify(text)));
    const unknown = templates()
      .map(({ name, md }) => [name, anchorsOf(md).filter((anchor) => !headings.has(anchor))])
      .filter(([, anchors]) => anchors.length);
    assert.deepEqual(unknown, []);
  });

  test('feature and enhancement link the Documentation Updates anchor', () => {
    for (const name of ['feature.md', 'enhancement.md']) {
      const md = fs.readFileSync(path.join(TEMPLATE_DIR, name), 'utf8');
      assert.deepEqual(anchorsOf(md), ['documentation-updates--update-the-relevant-docs'], name);
    }
  });
});

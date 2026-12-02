'use strict';

// Regression for #5427: the guard is `scripts/lint-pr-template-links.cjs` (ADR-6315 section 5:
// a check that only reads repo content is a lint). This file drives its detector with in-memory
// fixtures and runs its `main()` over the shipped templates through the module's public API.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const {
  destinationsOf, findTemplateLinkViolations, main,
} = require('../scripts/lint-pr-template-links.cjs');

const BLOB = 'https://github.com/open-gsd/gsd-core/blob';
const CONTRIBUTING = '# Guide\n\n## Changesets\n\n## Changesets\n';
const check = (md) => findTemplateLinkViolations([{ name: 't.md', md }], CONTRIBUTING);
const kinds = (md) => check(md).map(({ kind, dest }) => [kind, dest]);

describe('PR template links (#5427)', () => {
  test('the shipped templates hold no relative link and no dead CONTRIBUTING.md anchor', () => {
    assert.equal(main(), 0);
  });

  test('absolute links, ?template= links and valid anchors pass', () => {
    const md = [
      `[a](${BLOB}/next/CONTRIBUTING.md#changesets)`,
      `[b](${BLOB}/next/CONTRIBUTING.md#changesets-1)`,
      `[c](${BLOB}/next/CONTRIBUTING.md#)`,
      '[d](?template=feature.md)',
    ].join(' ');
    assert.deepEqual(check(md), []);
  });

  test('flags a relative link in every link form', () => {
    const md = [
      '[a](CONTRIBUTING.md)',
      '<a href="docs/a.md">b</a>',
      '<img src=img/a.png>',
      '<img srcset="x.png 1x, y.png 2x">',
      '<img srcset=z.png>',
      '[ref]: docs/ref.md',
      '[frag](#section)',
      '[paren](docs/x(1).md)',
    ].join('\n');
    assert.deepEqual(
      kinds(md).map(([, dest]) => dest).sort(),
      ['#section', 'CONTRIBUTING.md', 'docs/a.md', 'docs/ref.md', 'docs/x(1).md', 'img/a.png',
        'x.png', 'y.png', 'z.png'],
    );
  });

  test('ignores links inside code', () => {
    assert.deepEqual(check('`[a](x.md)`\n\n```\n[b](y.md)\n```\n'), []);
  });

  test('flags a CONTRIBUTING.md anchor with no heading, at any ref', () => {
    const md = `[a](${BLOB}/next/CONTRIBUTING.md#nope) [b](${BLOB}/v2/CONTRIBUTING.md#gone)`;
    assert.deepEqual(kinds(md), [['dead-anchor', 'nope'], ['dead-anchor', 'gone']]);
  });

  test('property: a relative path is read from each link form, and not from code', () => {
    const forms = [
      (p) => `[t](${p})`,
      (p) => `<a href="${p}">t</a>`,
      (p) => `<img src="${p}">`,
      (p) => `<img srcset="${p} 1x">`,
      (p) => `[t]: ${p}`,
    ];
    fc.assert(fc.property(
      fc.stringMatching(/^[a-z]{1,8}\/[a-z]{1,8}\.md$/),
      fc.constantFrom(...forms),
      (p, form) => {
        assert.ok(destinationsOf(form(p)).includes(p));
        assert.deepEqual(destinationsOf(`\`${form(p)}\``), []);
      },
    ));
  });
});

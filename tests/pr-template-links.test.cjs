'use strict';

// Regression for #5427: the guard is `scripts/lint-pr-template-links.cjs` (ADR-6315 section 5:
// a check that only reads repo content is a lint). This file drives its detector with in-memory
// fixtures. The negative fixtures are lines of the PR templates on `next` before the fix, the
// ones the #5427 report names. The property forms are the link syntaxes of CommonMark 0.31
// (inline link, reference definition) and the HTML 5 `href`, `src` and `srcset` attributes.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const {
  destinationsOf, findTemplateLinkViolations,
} = require('../scripts/lint-pr-template-links.cjs');

const BLOB = 'https://github.com/open-gsd/gsd-core/blob/next/CONTRIBUTING.md';
const DOCS = 'Documentation Updates — Update the relevant docs';
const CONTRIBUTING = `# Guide\n\n## ${DOCS}\n\n## Changesets\n\n## Changesets\n`;
const check = (md) => findTemplateLinkViolations([{ name: 't.md', md }], CONTRIBUTING);
const kinds = (md) => check(md).map(({ kind, dest }) => [kind, dest]);

// Verbatim from .github/PULL_REQUEST_TEMPLATE/{feature,enhancement}.md and
// .github/pull_request_template.md on `next`, before the #5427 fix.
const BASE_TEMPLATE_LINES = [
  '> See [CONTRIBUTING.md → Documentation Updates]'
    + '(../../CONTRIBUTING.md#documentation-updates-update-the-relevant-docs).',
  '> **No draft PRs.** Draft PRs are automatically closed.'
    + ' See [CONTRIBUTING.md](../CONTRIBUTING.md).',
  'See [CONTRIBUTING.md](../CONTRIBUTING.md) for the full process.',
];

describe('PR template links (#5427)', () => {
  test('flags every relative link the templates on next held', () => {
    assert.deepEqual(
      kinds(BASE_TEMPLATE_LINES.join('\n')).filter(([kind]) => kind === 'relative')
        .map(([, dest]) => dest),
      [
        '../../CONTRIBUTING.md#documentation-updates-update-the-relevant-docs',
        '../CONTRIBUTING.md',
      ],
    );
  });

  test('absolute links, ?template= links and valid anchors pass', () => {
    const md = [
      `[a](${BLOB}#documentation-updates--update-the-relevant-docs)`,
      `[b](${BLOB}#changesets-1)`,
      `[c](${BLOB}#)`,
      `[d](${BLOB}#L274)`,
      `[x](${BLOB}#L10-L12)`,
      '[e](?template=feature.md)',
    ].join(' ');
    assert.deepEqual(check(md), []);
  });

  test('a footnote or a bare label line is prose, not a reference definition', () => {
    assert.deepEqual(check('[^1]: See the guide\n[t]:\nnext line'), []);
    assert.deepEqual(kinds('[t]: ../x.md'), [['relative', '../x.md']]);
  });

  test('flags the anchor the templates on next used, at any ref', () => {
    const md = `[a](${BLOB}#documentation-updates-update-the-relevant-docs)`
      + ' [b](https://github.com/open-gsd/gsd-core/blob/v2/CONTRIBUTING.md#gone)';
    assert.deepEqual(kinds(md), [
      ['dead-anchor', 'documentation-updates-update-the-relevant-docs'],
      ['dead-anchor', 'gone'],
    ]);
    assert.deepEqual(kinds(`[y](${BLOB}#L10x)`), [['dead-anchor', 'L10x']]);
  });

  test('ignores links inside code', () => {
    assert.deepEqual(check('`[a](x.md)`\n\n```\n[b](y.md)\n```\n'), []);
  });

  test('property: a relative path is read from each link form, and not from code', () => {
    const forms = [
      (p) => `[t](${p})`,
      (p) => `<a href="${p}">t</a>`,
      (p) => `<img src="${p}">`,
      (p) => `<img srcset="${p} 1x">`,
      (p) => `<img srcset=${p}>`,
      (p) => `[t]: ${p}`,
      (p) => `[t](${p}(1))`,
    ];
    fc.assert(fc.property(
      fc.stringMatching(/^[a-z]{1,8}\/[a-z]{1,8}$/),
      fc.constantFrom(...forms),
      (p, form) => {
        assert.ok(destinationsOf(form(p)).some((dest) => dest.startsWith(p)));
        assert.deepEqual(destinationsOf(`\`${form(p)}\``), []);
      },
    ), { seed: 5427, numRuns: 100, verbose: true });
  });

  test('boundary: a destination is read up to its length limit and cut there', () => {
    const limits = [
      [2048, (p) => `[t](${p})`],
      [2048, (p) => `<a href="${p}">t</a>`],
      [2048, (p) => `[t]: ${p}`],
      [8192, (p) => `<img srcset="${p} 1x">`],
    ];
    for (const [limit, form] of limits) {
      for (const n of [limit - 1, limit, limit + 1]) {
        const read = destinationsOf(form('a'.repeat(n)));
        assert.ok(read.includes('a'.repeat(Math.min(n, limit))), `${form('x')} n=${n}`);
        assert.ok(read.every((dest) => dest.length <= limit));
      }
    }
  });

  test('boundary: the whitespace, indent and label limits of the link forms', () => {
    const forms = [
      [16, (n) => `<a href${' '.repeat(n)}="../x.md">t</a>`],
      [64, (n) => `${' '.repeat(n)}[t]: ../x.md`],
      [2048, (n) => `[${'a'.repeat(n)}]: ../x.md`],
    ];
    for (const [limit, form] of forms) {
      for (const n of [limit - 1, limit, limit + 1]) {
        assert.deepEqual(destinationsOf(form(n)), n <= limit ? ['../x.md'] : [], `${limit} n=${n}`);
      }
    }
  });

  test('boundary: the ref is matched up to 255 characters, the anchor up to the cap', () => {
    const link = (ref, anchor) =>
      `[t](https://github.com/open-gsd/gsd-core/blob/${ref}/CONTRIBUTING.md#${anchor})`;
    for (const n of [254, 255]) {
      assert.deepEqual(
        kinds(link('r'.repeat(n), 'gone')),
        [['dead-anchor', 'gone']],
        `ref n=${n}`,
      );
    }
    assert.deepEqual(kinds(link('r'.repeat(256), 'gone')), [], 'ref n=256');
    const room = 2048 - `${BLOB}#`.length;
    for (const n of [room - 1, room, room + 1]) {
      const found = kinds(link('next', 'a'.repeat(n)));
      assert.equal(found.length, 1, `anchor n=${n}`);
      assert.equal(found[0][0], 'dead-anchor');
      assert.equal(found[0][1], 'a'.repeat(Math.min(n, room)));
    }
  });
});

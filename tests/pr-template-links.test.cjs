'use strict';

// Regression for #5427: the guard is `scripts/lint-pr-template-links.cjs` (ADR-6315 section 5:
// a check that only reads repo content is a lint). This file drives its detector with in-memory
// fixtures. The negative fixtures are lines of the PR templates on `next` before the fix, the
// ones the #5427 report names.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const { findTemplateLinkViolations } = require('../scripts/lint-pr-template-links.cjs');
const { slugify } = require('../scripts/gen-features.cjs');

const BLOB = 'https://github.com/open-gsd/gsd-core/blob/next/CONTRIBUTING.md';
const DOCS = 'Documentation Updates — Update the relevant docs';
const CONTRIBUTING = `# Guide\n\n## ${DOCS}\n\n## Changesets\n\n## Changesets\n`;
const check = (md) => findTemplateLinkViolations([{ name: 't.md', md }], CONTRIBUTING);
const kinds = (md) => check(md).map(({ kind, dest }) => [kind, dest]);
const FC = { seed: 5427, numRuns: 200 };

// Texts whose slugs collide with each other and with the `-1`, `-2` duplicate suffixes.
const headingList = fc.array(
  fc.constantFrom('Setup', 'setup', 'Setup 1', 'setup-1', 'Setup 1 1', 'Setup 2', 'Tests'),
  { minLength: 1, maxLength: 8 },
);

const word = fc.stringMatching(/^[a-z0-9_.=-]{0,12}$/);
const absoluteDest = fc.oneof(
  fc.tuple(fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9+.-]{0,20}$/), word)
    .map(([scheme, rest]) => `${scheme}:${rest}`),
  word.map((name) => `?template=${name}`),
);
// No `:` before the first `/`, `?` or `#`, and no `?template=` prefix.
const relativeDest = fc.oneof(
  fc.stringMatching(/^[a-zA-Z0-9_./#?=-]{1,24}$/).filter((d) => !d.startsWith('?template=')),
  fc.tuple(fc.constantFrom('/', './', '../', '#', '?q=', '1', '_'), word, word)
    .map(([head, a, b]) => `${head}${a}:${b}`),
);

// Verbatim from .github/PULL_REQUEST_TEMPLATE/{feature,enhancement}.md and
// .github/pull_request_template.md on `next`, before the #5427 fix.
const BASE_TEMPLATE_LINES = [
  '> See [CONTRIBUTING.md → Documentation Updates]'
    + '(../../CONTRIBUTING.md#documentation-updates-update-the-relevant-docs).',
  '> **No draft PRs.** Draft PRs are automatically closed.'
    + ' Only open a PR when your code is complete, tests pass, and the correct template is used.'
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
      '[e](?template=feature.md)',
    ].join(' ');
    assert.deepEqual(check(md), []);
  });

  test('flags the anchor the templates on next used, at any ref', () => {
    const md = `[a](${BLOB}#documentation-updates-update-the-relevant-docs)`
      + ' [b](https://github.com/open-gsd/gsd-core/blob/v2/CONTRIBUTING.md#gone)'
      + ' [c](https://github.com/open-gsd/gsd-core/blob/feat/x/CONTRIBUTING.md#gone-too)';
    assert.deepEqual(kinds(md), [
      ['dead-anchor', 'documentation-updates-update-the-relevant-docs'],
      ['dead-anchor', 'gone'],
      ['dead-anchor', 'gone-too'],
    ]);
  });

  test('ignores links inside code', () => {
    assert.deepEqual(check('`[a](x.md)`\n\n```\n[b](y.md)\n```\n'), []);
  });

  test('flags a relative link in every form a PR body renders', () => {
    for (const md of [
      '> See [CONTRIBUTING.md →\n> Documentation Updates](../x.md).',
      '[![i](https://x/y.png)](../x.md)',
      '[see [here]](../x.md)',
      '[a](../x.md "Guide (full)")',
      '[a][c]\n\n[c]: ../x.md',
      '<a href="../x.md">a</a>',
      '<img alt="i" src=../x.md>',
    ]) {
      assert.deepEqual(kinds(md), [['relative', '../x.md']], md);
    }
  });

  test('ignores links in HTML comments and quoted fences', () => {
    assert.deepEqual(check('<!-- [a](x.md)\n[b](y.md) -->\n\n> ```\n> [c](z.md)\n> ```\n'), []);
  });

  test('boundary: ref matches up to 255 characters, anchor up to the destination cap', () => {
    const link = (ref, anchor) =>
      `[t](https://github.com/open-gsd/gsd-core/blob/${ref}/CONTRIBUTING.md#${anchor})`;
    for (const n of [254, 255]) {
      assert.deepEqual(kinds(link('r'.repeat(n), 'gone')), [['dead-anchor', 'gone']]);
    }
    assert.deepEqual(kinds(link('r'.repeat(256), 'gone')), []);
    const room = 2048 - `${BLOB}#`.length;
    for (const n of [room - 1, room, room + 1]) {
      assert.deepEqual(
        kinds(link('next', 'a'.repeat(n))),
        [['dead-anchor', 'a'.repeat(Math.min(n, room))]],
      );
    }
  });

  test('boundary: a comment body is masked up to 65536 characters', () => {
    const comment = (n) => `<!--${'[a](x.md)'.padEnd(n, ' ')}-->`;
    for (const n of [65535, 65536]) assert.deepEqual(check(comment(n)), []);
    assert.deepEqual(kinds(comment(65537)), [['relative', 'x.md']]);
  });

  test('lint:ci runs the lint, so a relative template link fails CI', () => {
    const { scripts } = require('../package.json');
    assert.match(scripts['lint:ci'], /node scripts\/lint-pr-template-links\.cjs/);
  });

  test('boundary: a scheme is up to 65 characters; a longer prefix is a relative path', () => {
    for (const n of [64, 65]) {
      assert.deepEqual(kinds(`[t](${'a'.repeat(n)}:x)`), []);
    }
    assert.deepEqual(kinds(`[t](${'a'.repeat(66)}:x)`), [['relative', `${'a'.repeat(66)}:x`]]);
  });

  // GitHub gives every heading its own anchor: its slug, or the slug with a numeric suffix.
  test('property: each heading gets one anchor of its own, any other one is flagged', () => {
    fc.assert(fc.property(headingList, (texts) => {
      const bases = texts.map((text) => slugify(text));
      const candidates = [...new Set(['gone', ...bases.flatMap(
        (base) => [base, ...texts.map((_, n) => `${base}-${n + 1}`)],
      )])];
      const md = candidates.map((slug) => `[a](${BLOB}#${slug})`).join(' ');
      const contributing = texts.map((text) => `## ${text}\n`).join('\n');
      const flagged = new Set(
        findTemplateLinkViolations([{ name: 't.md', md }], contributing).map((v) => v.dest),
      );
      const accepted = candidates.filter((slug) => !flagged.has(slug));
      assert.equal(accepted.length, texts.length);
      assert.deepEqual(bases.filter((base) => flagged.has(base)), []);
      assert.ok(flagged.has('gone'));
    }), FC);
  });

  test('property: a scheme or ?template= link passes, any other destination is relative', () => {
    fc.assert(fc.property(absoluteDest, relativeDest, (absolute, relative) => {
      assert.deepEqual(kinds(`[a](${absolute}) [r](${relative})`), [['relative', relative]]);
    }), FC);
  });
});

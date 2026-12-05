'use strict';

// Regression for #5427: the guard is `scripts/lint-pr-template-links.cjs` (ADR-6315 section 5:
// a check that only reads repo content is a lint). This file drives its detector with in-memory
// fixtures. The negative fixtures are lines of the PR templates on `next` before the fix, the
// ones the #5427 report names.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { findTemplateLinkViolations } = require('../scripts/lint-pr-template-links.cjs');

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
      + ' [b](https://github.com/open-gsd/gsd-core/blob/v2/CONTRIBUTING.md#gone)';
    assert.deepEqual(kinds(md), [
      ['dead-anchor', 'documentation-updates-update-the-relevant-docs'],
      ['dead-anchor', 'gone'],
    ]);
  });

  test('ignores links inside code', () => {
    assert.deepEqual(check('`[a](x.md)`\n\n```\n[b](y.md)\n```\n'), []);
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
});

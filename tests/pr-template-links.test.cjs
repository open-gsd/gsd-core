'use strict';

// Regression for #5427: the guard is `scripts/lint-pr-template-links.cjs` (ADR-6315 §5: a check
// that only reads repo content is a lint). This file drives its detector with in-memory fixtures.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { findTemplateLinkViolations } = require('../scripts/lint-pr-template-links.cjs');

const BLOB = 'https://github.com/open-gsd/gsd-core/blob';
const CONTRIBUTING = '# Guide\n\n## Changesets\n';
const check = (md, contributing = CONTRIBUTING) => findTemplateLinkViolations([{ name: 't.md', md }], contributing);
const kinds = (md) => check(md).map(({ kind, dest }) => [kind, dest]);

describe('PR template links (#5427)', () => {
  test('absolute links and ?template= links pass', () => {
    assert.deepEqual(check(`[a](${BLOB}/next/CONTRIBUTING.md#changesets) [b](?template=feature.md)`), []);
  });

  test('flags a relative link in every link form', () => {
    const md = [
      '[a](CONTRIBUTING.md)',
      '<a href="docs/a.md">b</a>',
      '<img src=img/a.png>',
      '<img srcset="x.png 1x, y.png 2x">',
      '[ref]: docs/ref.md',
      '[frag](#section)',
    ].join('\n');
    assert.deepEqual(kinds(md).map(([, dest]) => dest).sort(),
      ['#section', 'CONTRIBUTING.md', 'docs/a.md', 'docs/ref.md', 'img/a.png', 'x.png', 'y.png']);
  });

  test('ignores links inside code', () => {
    assert.deepEqual(check('`[a](x.md)`\n\n```\n[b](y.md)\n```\n'), []);
  });

  test('flags a CONTRIBUTING.md anchor with no heading, at any ref', () => {
    assert.deepEqual(kinds(`[a](${BLOB}/next/CONTRIBUTING.md#nope) [b](${BLOB}/v2/CONTRIBUTING.md#gone)`),
      [['dead-anchor', 'nope'], ['dead-anchor', 'gone']]);
  });
});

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

  test('reports a link in a code span and in a fence (#7217)', () => {
    assert.deepEqual(
      kinds('`[a](x.md)`\n\n```\n[b](y.md)\n```\n'),
      [['relative', 'x.md'], ['relative', 'y.md']],
    );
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

  test('ignores links in HTML comments, and reports a link in a quoted fence (#7217)', () => {
    assert.deepEqual(kinds('<!-- [a](x.md)\n[b](y.md) -->\n\n> ```\n> [c](z.md)\n> ```\n'), [['relative', 'z.md']]);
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

  // The guard hides only a comment that opens a line, while no earlier line holds `<` or may open a fence.
  // Each expected value below was rendered with `gh api markdown -f mode=gfm` on 2026-12-16 UTC (#7217).
  test('a comment separates the text on either side of it (#7217)', () => {
    assert.deepEqual(check('[a]<!-- -->(x.md)'), []);
  });

  test('a link next to a mid-line comment is reported as GitHub renders it (#7217)', () => {
    const z = [['relative', 'z.md']];
    for (const [md, expected] of [
      ['x <!--> [c](z.md) -->', z],
      ['x <!---> [c](z.md) -->', z],
      ['x <!-- [c](z.md) --->', z],
      ['x <!-- a\n# [c](z.md)\n-->', z],
      ['x <!-- a\n\n[c](z.md)\n\n-->', z],
      ['x <!-- a\r\n\r\n[c](z.md)\r\n\r\n-->', z],
      ['x <!<!---->-- [b](y.md) --> z', [['relative', 'y.md']]],
      ['<!-- a --->\n[c](z.md)\n<!-- b -->', z],
      ['<!-- a\n\n[c](z.md)\n\n-->', []],
      ['   <!-- [c](z.md) -->', []],
    ]) {
      assert.deepEqual(kinds(md), expected, JSON.stringify(md));
    }
  });

  test('boundary: a comment that opens a line and ends at --!> is hidden up to 65536 characters (#7217)', () => {
    const comment = (n) => `<!--${'[a](x.md)'.padEnd(n, ' ')}--!>`;
    for (const n of [65535, 65536]) assert.deepEqual(check(comment(n)), []);
    assert.deepEqual(kinds(comment(65537)), [['relative', 'x.md']]);
  });

  test('property: a comment that opens a line hides up to its end, and a mid-line comment hides nothing (#7217)', () => {
    const body = fc.stringMatching(/^[a-z <>![\]-]{0,24}$/)
      .filter((b) => !/^-?>/.test(b) && !b.includes('-->') && !b.includes('--!>') && !b.endsWith('-'));
    fc.assert(fc.property(body, body, relativeDest, (text, tail, relative) => {
      assert.deepEqual(kinds(`[a]<!--${text}-->(${relative})`), []);
      assert.deepEqual(kinds(`x <!--${text}--> [r](${relative})`), [['relative', relative]]);
      assert.deepEqual(kinds(`x <!--${text} [r](${relative}) -->`), [['relative', relative]]);
      assert.deepEqual(kinds(`<!--${text} [r](${relative}) ${tail}-->`), []);
      assert.deepEqual(kinds(`<!--${text}-->\n[r](${relative})`), [['relative', relative]]);
    }), FC);
  });

  // Rows where the guard reports exactly the links GitHub renders (`gh api markdown -f mode=gfm`, 2026-12-16 UTC).
  test('reports exactly the links GitHub renders around comments, code and blocks (#7217)', () => {
    const z = [['relative', 'z.md']];
    for (const [md, expected] of [
      ['x <!-- a\n> [c](z.md)\n-->', z],
      ['- x\n\n  <!-- a\n\n[c](z.md)\n\n-->', []],
      ['- x\n\n  <!-- a\n\n  [c](z.md)\n\n  -->', []],
      ['- x <!-- a\n- [c](z.md) -->', z],
      ['x\n    <!-- a --> [c](z.md)', z],
      ['<!---> a\n[c](z.md)\n-->', z],
      ['   <!-- a\n\n[c](z.md)\n\n-->', []],
      ['<!-- a\r\n\r\n[c](z.md)\r\n\r\n-->', []],
      ['x\n2. <!-- a --> [c](z.md)', z],
      ['x \\<!-- [c](z.md) -->', z],
      ['x <span title="<!--"> [c](z.md) -->', z],
      ['x `<!--` [c](z.md) -->', z],
      ['x <!-- `a --> [c](z.md) `', z],
      ['x `a\n<!--` [c](z.md) -->', []],
      ['[a](x<!--y) [c](z.md) -->', [['relative', 'x<!--y'], ['relative', 'z.md']]],
      ['[a](y.md "<!--") [c](z.md) -->', [['relative', 'y.md'], ['relative', 'z.md']]],
      ['x <!-- a ---> b --> [c](z.md)', z],
      ['<!-- a\n```\n-->\n[c](z.md)', z],
      ['```\n<!-- a\n```\n[c](z.md)\n-->', z],
      ['x <!-- a\n| b |\n|---|\n[c](z.md) -->', z],
      ['| <!-- a | [c](z.md) --> |\n|---|---|', z],
      ['x <!-- a\n===\n[c](z.md) -->', z],
      ['x <!-- a\n# [c](z.md) -->', z],
      ['x <!-- a\n* [c](z.md) -->', z],
      ['``` a`b\n[c](z.md)', z],
      ['> ```\n[c](z.md)', z],
      ['> ```\n> x\n[c](z.md)\n> ```', z],
      ['> > ```\n> [c](z.md)', z],
      ['- a\n  ```\n  x\n[c](z.md)', z],
      ['- a\n  ```\n  x <!-- y\nz [c](z.md) -->', z],
      ['- a\n  ```\n  x `y\nz [c](z.md) `', z],
      ['    x <!-- a\n[c](z.md) -->', z],
      ['    x `a\n[c](z.md) `', z],
      ['| a |\n|---|\n<!-- y\n[t](r1.md) -->\n[u](r2.md)', [['relative', 'r2.md']]],
      ['<!-- a\r[t](r1.md)\r-->\r[u](r2.md)', [['relative', 'r2.md']]],
      ['x\n<!-- a\n[t](r1.md)\n-->', []],
      ['- a\n<!-- b\n[t](r1.md)\n-->', []],
    ]) {
      assert.deepEqual(kinds(md), expected, JSON.stringify(md));
    }
  });

  // Rows where GitHub hides at least one link the guard reports: a comment that does not open a line, a code
  // span, a fence, or anything after a line holding `<` or a possible fence. The guard never hides a link
  // GitHub renders, so it may only report more.
  test('where the grammar is unsure, the guard reports a link rather than hide it (#7217)', () => {
    const z = [['relative', 'z.md']];
    for (const [md, expected] of [
      ['> x <!-- a\n[c](z.md) -->', z],
      ['x <!-- a\n    - b [c](z.md) -->', z],
      ['x <!-- a\n2. b [c](z.md) -->', z],
      ['x <!-- a\n    ===\n[c](z.md) -->', z],
      ['x <!-- a\n<div>\n[c](z.md) -->', z],
      ['x <!-- a\n<span> [c](z.md) -->', z],
      ['x <!-- a\n[r]: y.md\n[c](z.md) -->', [['relative', 'z.md'], ['relative', 'y.md']]],
      ['1. x\n2. <!-- a --> [c](z.md)', z],
      ['  ```\nx\n[c](z.md)\n```', z],
      ['<div><!-- a\n\n[c](z.md)\n\n--></div>', z],
      ['    x [c](z.md)', z],
      ['x <!-- a\n```\n[c](z.md)\n```\n-->', z],
      ['```\n> [c](z.md)\n```', z],
      ['- a\n\n  ```\n\n  [c](z.md)\n  ```', z],
      ['- ```\n  [a](a.md)\n  ```\n  [b](b.md)', [['relative', 'a.md'], ['relative', 'b.md']]],
      [' ```\n[a](a.md)\n```\n[b](b.md)', [['relative', 'a.md'], ['relative', 'b.md']]],
      ['```\nx\n```\n<!-- [c](z.md) -->', z],
      ['x <!-- a\n    [b](b.md) -->', [['relative', 'b.md']]],
      ['x <!-- a -- [c](z.md) -->', z],
      ['x <!-- a -- [b](y.md) --> [c](z.md)', [['relative', 'y.md'], ['relative', 'z.md']]],
      ['> <!-- a\n\n[c](z.md)\n\n-->', z],
      ['> <!-- a\n[c](z.md)\n-->', z],
      ['> x <!-- a\n> [c](z.md)\n> -->', z],
      ['x <!-- a\n[c](z.md)\n-->', z],
      ['x <!-- a\r\n[c](z.md)\r\n-->', z],
      ['- x <!-- a\n  [c](z.md)\n  -->', z],
      ['- <!-- a\n[c](z.md)\n-->', z],
      ['x\n  <!-- a --> [c](z.md)', z],
      ['<!-- a --> [c](z.md)', z],
      ['<!--> [c](z.md) -->', z],
      ['<div>\n<!-- a\n\n[c](z.md)\n\n-->', z],
      ['x\n1. <!-- a --> [c](z.md)', z],
      ['x $<!--$ [c](z.md) -->', z],
      ['x <!-- a ---> [c](z.md) -->', z],
      ['<!-- a --!> <a href="r1.md">x</a> -->\n[u](r2.md)', [['relative', 'r2.md'], ['relative', 'r1.md']]],
      ['<!-- a --> <a href="r1.md">x</a>', [['relative', 'r1.md']]],
      ['<? a\n<!-- ?>\n[t](r1.md)\n-->[t](r2.md)', [['relative', 'r1.md'], ['relative', 'r2.md']]],
      ['<http://a/`> [t](r1.md) `', [['relative', 'r1.md']]],
      ['[a](b(<!--)) [t](r1.md) -->', [['relative', 'b(<!--'], ['relative', 'r1.md']]],
      [`${'- '.repeat(17)}\`\`\`\n<!-- a\n\`\`\`\n[c](z.md)\n-->`, z],
      ['x ``` y\n<!-- a [c](z.md) -->', z],
      ['x ~~~ y\n<!-- a [c](z.md) -->', z],
    ]) {
      assert.deepEqual(kinds(md), expected, JSON.stringify(md));
    }
  });

  // Every relative link GitHub renders for each input (`gh api markdown -f mode=gfm`, 2026-12-16 UTC) is among
  // the expected values; the guard may report more, as it reads every form a link can take (#7217).
  test('reads a link in every form GitHub renders it (#7217)', () => {
    const r1 = [['relative', 'r1.md']];
    for (const [md, expected] of [
      ['- [r]: r1.md\n\n[r]', r1],
      ['1. [r]: r1.md\n\n[r]', r1],
      ['> - [r]: r1.md\n\n> [r]', r1],
      ['- a\n\n    [r]: r1.md\n\n  [r]', r1],
      ['> [r]:\n> r1.md\n\n[r]', r1],
      ['<a title="a>b" href="r1.md">x</a>', r1],
      ["<a title='a>b' href='r1.md'>x</a>", r1],
      ['<a title="a<b" href="r1.md">x</a>', r1],
      ['<a/href="r1.md">x</a>', r1],
      [`<a title="${'x'.repeat(2100)}" href="r1.md">x</a>`, r1],
      [
        '<picture><source srcset="r1.md 2x, r2.md 1x"><img src="r3.md"></picture>',
        [['relative', 'r1.md'], ['relative', 'r2.md'], ['relative', 'r3.md']],
      ],
      ['<img srcset="r4.md, r5.md 2x" src="r6.md">', [['relative', 'r4.md'], ['relative', 'r5.md'], ['relative', 'r6.md']]],
      ['x href=r7.md y', [['relative', 'r7.md']]],
      ['[a\nb]: r1.md\n\n[x][a b]', r1],
      ['[a\\]b]: r1.md\n\n[x][a\\]b]', r1],
      ['> [a\n> b]: r1.md\n\n[x][a b]', r1],
      ['[r]:\r\nr1.md\r\n\r\n[x][r]', r1],
      ['[r]:\rr1.md\r\r[x][r]', r1],
      ['[r]:\u000br1.md\n\n[x][r]', r1],
      ['[r]: r1.md\n\n[x][r]', r1],
      ['[r]:\fr1.md\n\n[x][r]', r1],
      ['<blockquote cite=r1.md>x</blockquote>', r1],
      ['<q cite="r1.md">x</q>', r1],
      ['<del cite="r1.md">x</del>', r1],
      ['<a href=\fr1.md>x</a>', r1],
      ['<a href=\r\n"r1.md">x</a>', r1],
      ['<a HREF = "r1.md">x</a>', r1],
      ['> [a](\n> r1.md)', r1],
      ['[a](\r\nr1.md)', r1],
      ['<img srcset="data:image/png;base64,AAA 1x, r1.md 2x">', r1],
      ['<img srcset="r1.md,, r2.md 2x">', [['relative', 'r1.md'], ['relative', 'r2.md']]],
      ['<img srcset="r1.md (a,b) 2x, r2.md">', [['relative', 'r1.md'], ['relative', 'r2.md']]],
      ['[^a]: r1.md\n\n[x][^a] y[^a]', []],
      ['[^a b]: r1.md\n\n[x][^a b]', r1],
      ['[^a\tb]: r1.md\n\n[x][^a\tb]', r1],
      ['[^a\nb]: r1.md\n\n[x][^a b]', r1],
      ['[^]: r1.md\n\n[^]', r1],
      ['[a\\[^b]: r1.md\n\n[a\\[^b]', r1],
      ['[\\[^]: r1.md\n\n[\\[^]', r1],
      ['[a]: [r1.md]\n\n[a]', [['relative', '[r1.md]']]],
      ['[a]: <[r1.md]>\n\n[a]', [['relative', '[r1.md]']]],
      ['[a]: <]r1.md>\n\n[a]', [['relative', ']r1.md']]],
      ['[a]([r1.md])', [['relative', '[r1.md]']]],
      ['[t](< foo>)', [['relative', 'foo']]],
      ['[t](<\tfoo>)', [['relative', 'foo']]],
      ['![i](< foo.png>)', [['relative', 'foo.png']]],
      ['[t](\\[foo)', [['relative', '[foo']]],
      ['[t](foo\\))', [['relative', 'foo)']]],
      ['[r]: \\[foo\n\n[r]', [['relative', '[foo']]],
      ['[a](>x)', [['relative', '>x']]],
      ['[a](>>x)', [['relative', '>>x']]],
      ['[a](x>y)', [['relative', 'x>y']]],
      ['[a]: >x\n\n[a]', [['relative', '>x']]],
    ]) {
      assert.deepEqual(kinds(md), expected, JSON.stringify(md));
    }
  });

  test('boundary: a destination is read up to 2048 characters, and a longer one is still reported (#7217)', () => {
    for (const n of [2047, 2048, 2049]) {
      const dest = 'd'.repeat(n);
      for (const md of [`[a](${dest})`, `[r]: ${dest}\n\n[r]`, `<a href=${dest}>x</a>`]) {
        assert.deepEqual(kinds(md), [['relative', dest.slice(0, 2048)]], `${n} ${md.slice(0, 8)}`);
      }
    }
  });

  test('boundary: a footnote label is skipped up to 999 characters after the caret (#7217)', () => {
    for (const n of [998, 999]) assert.deepEqual(check(`[^${'a'.repeat(n)}]: r1.md`), []);
    assert.deepEqual(kinds(`[^${'a'.repeat(1000)}]: r1.md`), [['relative', 'r1.md']]);
  });

  test('property: any whitespace, and quote markers after a line break, between a link marker and its destination are skipped (#7217)', () => {
    const gap = fc.array(fc.constantFrom(' ', '\t', '\n', '\r\n', '\r', '\n>', '\n> ', '\r\n> ', '\u000b', '\f', ' '), { maxLength: 12 })
      .map((parts) => parts.join(''));
    const space = gap.map((g) => g.replaceAll('>', ''));
    fc.assert(fc.property(gap, space, relativeDest, (g, s, relative) => {
      for (const md of [`[a](${g}${relative})`, `[r]:${g}${relative}`, `<a href${s}=${s}"${relative}">x</a>`]) {
        assert.ok(kinds(md).some(([, dest]) => dest === relative), JSON.stringify(md));
      }
    }), FC);
  });

  test('property: every URL of a srcset is reported, whatever its descriptors and separators (#7217)', () => {
    const candidate = fc.tuple(relativeDest, fc.constantFrom('', ' 1x', ' 2x', ' 100w', ' (a,b) 2x'));
    fc.assert(fc.property(fc.array(candidate, { minLength: 1, maxLength: 5 }), fc.constantFrom(', ', ',\n', ' , ', ',, '),
      (candidates, separator) => {
        const md = `<img srcset="${candidates.map(([url, d]) => url + d).join(separator)}">`;
        const reported = kinds(md).map(([, dest]) => dest);
        for (const [url] of candidates) assert.ok(reported.includes(url), JSON.stringify(md));
      }), FC);
  });

  test('lint:ci runs the lint, so a relative template link fails CI', () => {
    const { scripts } = require('../package.json');
    assert.match(scripts['lint:ci:checks'], /node scripts\/lint-pr-template-links\.cjs/);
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

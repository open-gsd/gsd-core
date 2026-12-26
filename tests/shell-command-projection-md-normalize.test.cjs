// allow-test-rule: source-text-is-the-product (#3854)
// Asserts the markdown write-normalizer's blank-line policy through the
// exported seam (normalizeContent / platformWriteSync) — no source grepping.

/**
 * Tight-list preservation in markdown write normalization — shell-command-projection-md-normalize.test.cjs
 *
 * #3854: `phase.complete` (any .md write, really) injected one blank line
 * before every bullet that follows a multi-line item's indented continuation
 * line — converting tight markdown lists to loose ones (61 injected blanks on
 * the reporter's real ROADMAP; tight and loose lists render differently, so
 * it was a rendering change plus huge diff noise, not just whitespace).
 *
 * Root cause: `_normalizeMd`'s "separate a list from a preceding paragraph"
 * rule inserted a blank before a bullet whose previous line "wasn't a bullet"
 * — but an indented CONTINUATION line of the previous item also "isn't a
 * bullet". The mirror-image after-a-bullet rule already guards against
 * indented next lines; the before-a-bullet rule must too.
 *
 * These tests pin both directions: tight lists stay tight through the write
 * seam. #4725 (maintainer brief on the issue) removed the paragraph→list
 * half of the old "separate a list from a preceding paragraph" rule: the
 * pass re-normalizes whole documents, so the inserted blank reflowed
 * untouched prose — a paragraph→list transition is now preserved
 * byte-identical. Heading→list and list→prose separations are OTHER rules'
 * transitions and still happen (pinned below).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const fs = require('fs');
const os = require('node:os');
const path = require('path');
const { normalizeContent, platformWriteSync } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { cleanup } = require('./helpers.cjs');

const MD = 'roadmap.md';

describe('#3854: write normalization preserves tight multi-line lists', () => {
  test('a bullet following a multi-line item\'s continuation gets NO injected blank', () => {
    const tight = [
      '# Roadmap v1.0',
      '',
      '- **RC-1 — first rule** whose text wraps onto',
      '  a continuation line',
      '- **RC-2 — second rule** also wrapping onto',
      '  its continuation line',
      '- **RC-3 — third rule** single line',
      '',
    ].join('\n');
    const { content } = normalizeContent(MD, tight);
    assert.ok(
      !content.includes('a continuation line\n\n- **RC-2'),
      'no blank may be injected between a wrapped item\'s last continuation and the next item (tight list stays tight)'
    );
    assert.ok(
      !content.includes('its continuation line\n\n- **RC-3'),
      'same for every following item'
    );
    assert.strictEqual(
      content.split('\n').filter((l) => l.trim() === '').length,
      tight.split('\n').filter((l) => l.trim() === '').length,
      'blank-line count must round-trip unchanged'
    );
  });

  test('numbered tight multi-line lists are preserved too', () => {
    const tight = [
      '1. First rule with a wrapped',
      '   continuation line',
      '2. Second rule',
    ].join('\n') + '\n';
    const { content } = normalizeContent(MD, tight);
    assert.ok(
      !content.includes('continuation line\n\n2.'),
      'no blank between a wrapped numbered item\'s continuation and the next item'
    );
  });

  test('#4725: the paragraph→list transition is preserved byte-identical (no separating blank)', () => {
    // Supersedes the pre-#4725 pin that the separation "STILL happens": the
    // inserted blank reflowed untouched prose on every full-file .md write.
    const doc = 'A lead-in paragraph.\n- first item\n';
    const { content } = normalizeContent(MD, doc);
    assert.strictEqual(
      content,
      doc,
      'a list following a paragraph stays byte-identical — no separating blank'
    );
  });

  test('heading/list separations are unchanged (regression pin on the rule\'s purpose)', () => {
    const doc = '## Section\n- item\n';
    const { content } = normalizeContent(MD, doc);
    assert.ok(content.includes('## Section\n\n- item'), 'heading→list keeps its blank');
  });

  test('normalization is idempotent on a tight list (no one-shot growth, no compounding)', () => {
    const tight = '- a\n  wrapped continuation\n- b\n';
    const once = normalizeContent(MD, tight).content;
    const twice = normalizeContent(MD, once).content;
    assert.strictEqual(once, twice, 'second pass must be a no-op');
    assert.strictEqual(once, tight, 'and the first pass must not have grown the document');
  });

  test('the write seam (platformWriteSync) lands the same bytes — end-to-end guard', () => {
    const osTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3854-'));
    try {
      const target = path.join(osTmp, 'ROADMAP.md');
      const tight = '# Roadmap v1.0\n\n- item one wraps\n  continuation one\n- item two wraps\n  continuation two\n';
      platformWriteSync(target, tight);
      const onDisk = fs.readFileSync(target, 'utf-8');
      assert.strictEqual(onDisk, tight, 'platformWriteSync must not convert the tight list to a loose one');
    } finally {
      cleanup(osTmp);
    }
  });
});

describe('#4725: write normalization must not reflow untouched prose', () => {
  // The issue's document shape: an ordinary (bold) paragraph immediately
  // followed by a tight bullet list, inside a phase section that
  // `roadmap update-plan-progress` never targets. Every full-file .md write
  // re-normalized the transition and injected a blank, converting the tight
  // list to a loose one and editing prose the command never touched.
  const issueFixture = () => [
    '### Phase 654: Stream Consumer',
    '',
    '**Scope narrowed 2026-09-14, round `663-DISPOSITION` Q7 (3/3)** (`.planning/decisions/663-disposition.md`):',
    '- The "for retry" javadoc correction moved to Phase 663',
    '- Per Q6 (3/3), crash and failed-XACK residue stay this phase\'s population',
    '',
    '**Plans:** 2 plans',
    '',
    'Plans:',
    '',
    '- [ ] 654-01-PLAN.md — (wave 1) the evidence HMAC key binds in production',
    '- [ ] 654-02-PLAN.md — (wave 2) consumer hardening',
  ].join('\n') + '\n';

  const blankCount = (s) => s.split('\n').filter((l) => l.trim() === '').length;

  test('#4725: a paragraph directly above a bullet list is preserved byte-identical (no injected blank)', () => {
    const doc = issueFixture();
    const { content } = normalizeContent(MD, doc);
    assert.ok(
      content.includes('663-disposition.md`):\n- The "for retry"'),
      'no blank may be injected between the paragraph and its tight list'
    );
    assert.strictEqual(
      blankCount(content),
      blankCount(doc),
      'blank-line count must round-trip unchanged'
    );
  });

  test('#4725: a paragraph directly above an ordered list is preserved byte-identical', () => {
    const doc = [
      'Lead-in prose line.',
      '1. first numbered item',
      '2. second numbered item',
    ].join('\n') + '\n';
    const { content } = normalizeContent(MD, doc);
    assert.ok(
      content.includes('Lead-in prose line.\n1. first numbered item'),
      'no blank may be injected between the paragraph and its tight ordered list'
    );
    assert.strictEqual(blankCount(content), blankCount(doc), 'blank-line count must round-trip unchanged');
  });

  test('#4725 negative space: --- above a list stays byte-identical', () => {
    const doc = '---\n- item\n';
    const { content } = normalizeContent(MD, doc);
    assert.strictEqual(content, doc, 'a --- above a list never triggered the rule and must still not gain a blank');
  });

  test('#4725 negative space: list→prose separation is a different transition and still happens', () => {
    // The after-a-bullet rule is NOT part of #4725; the list→prose separation
    // it provides must keep working.
    const doc = '- a\n- b\nAfter prose.\n';
    const { content } = normalizeContent(MD, doc);
    assert.ok(content.includes('- b\n\nAfter prose.'), 'list→prose keeps its separating blank');
  });

  test('#4725: normalization is idempotent on the paragraph-above-list fixture', () => {
    const doc = issueFixture();
    const once = normalizeContent(MD, doc).content;
    const twice = normalizeContent(MD, once).content;
    assert.strictEqual(once, twice, 'second pass must be a no-op');
    assert.strictEqual(once, doc, 'and the first pass must not have grown the document');
  });

  test('#4725: CRLF paragraph-above-list does not grow a blank', () => {
    const doc = 'Lead-in paragraph.\r\n- first item\r\n- second item\r\n';
    const { content } = normalizeContent(MD, doc);
    assert.ok(!content.includes('\r'), 'CRLF is normalized to LF');
    assert.ok(
      content.includes('Lead-in paragraph.\n- first item'),
      'the CRLF variant of the transition is byte-stable too (LF-form)'
    );
  });

  test('#4725 property: prose/list documents are byte-stable through the write seam', () => {
    // Alphabet: prose lines, tight bullet/ordered items, blank lines. Within
    // this domain NO other normalization rule may act, so byte-stability pins
    // exactly the #4725 seam. Deliberate exclusions, each the domain of a
    // different rule or a separately-recorded defect:
    //   - headings/fences: heading & fence blank-line rules own those
    //     transitions (rows 6-8 of the test matrix pin them singly);
    //   - list→prose adjacency: the after-a-bullet rule's domain, out of
    //     #4725's scope — the generator inserts the blank it will re-insert;
    //   - fence lines: the blank-line rules do not consult fence state
    //     (pre-existing fence-blind reflow, separate filing).
    const proseLine = fc.stringMatching(/^[A-Z][a-z]+(?: [a-z]+){0,7}[.:]?$/);
    const bulletItem = fc.tuple(
      fc.constantFrom('- ', '* ', '+ '),
      fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,40}$/)
    ).map(([marker, text]) => marker + text);
    const orderedItem = fc.tuple(
      fc.integer({ min: 1, max: 99 }),
      fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,40}$/)
    ).map(([n, text]) => `${n}. ${text}`);
    const rawLine = fc.oneof(proseLine, bulletItem, orderedItem, fc.constant(''));
    // Repair the generated line list so no rule OTHER than #4725's can fire:
    // no list→prose adjacency (blank inserted — rule 6's domain), no doubled
    // blanks (blank-run collapse), no trailing blanks (trailing-newline trim).
    const constrain = (lines) => {
      const out = [];
      let prevClass = 'blank';
      for (const line of lines) {
        const cls = line === '' ? 'blank' : /^(?:[-*+] |\d+\. )/.test(line) ? 'item' : 'prose';
        if (cls === 'prose' && prevClass === 'item') out.push('');
        if (cls === 'blank' && prevClass === 'blank') continue;
        out.push(line);
        prevClass = cls;
      }
      while (out.length > 0 && out[out.length - 1] === '') out.pop();
      return out;
    };
    const docGen = fc.array(rawLine, { minLength: 1, maxLength: 40 })
      .map((lines) => constrain(lines).join('\n') + '\n');
    fc.assert(
      fc.property(docGen, (doc) => {
        const out = normalizeContent(MD, doc).content;
        assert.strictEqual(out, doc, `byte-stability violated for:\n${JSON.stringify(doc)}`);
      }),
      { seed: 4725, numRuns: 300, endOnFailure: true }
    );
  });
});

describe('#4304: fenced heading normalization compatibility', () => {
  test('a fenced heading followed by prose is written as given (#7119)', () => {
    const input = '```md\n### Phase 99: Example\nprose\n```\n';

    assert.equal(normalizeContent(MD, input).content, input);
  });

  test('a fenced heading and checklist in a tilde fence are written as given', () => {
    const input = [
      '~~~md',
      '### [CK.02] 99: Example',
      '- [ ] [CK.02] 99: Literal checklist',
      '~~~',
      '',
    ].join('\n');

    assert.equal(normalizeContent(MD, input).content, input);
  });
});

// Found while implementing #5105: the markdown rules ran over the YAML frontmatter block
// too, so every .md write re-shaped frontmatter lines no writer touched — a blank line
// around each column-0 `# comment` (read as a heading) and after a column-0 `- item`, and
// the blank-run collapse shortened a block scalar. Inside a multi-line double-quoted scalar
// an inserted blank line changes the VALUE: `frontmatter set status` silently rewrote an
// unrelated `title`. The closed frontmatter block — located exactly as the frontmatter
// reader locates it (`frontmatterBlock`) — is published byte-identical; only the body is
// normalized.
describe('#5105: write normalization leaves the frontmatter block untouched', () => {
  const { frontmatterBlock, extractFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');

  for (const [label, doc] of [
    ['a column-0 comment between keys', '---\na: 1\n# note\nb: 2\n---\nbody\n'],
    ['a column-0 block list followed by a key', '---\ntags:\n- a\n- b\nstatus: t\n---\nbody\n'],
    ['a column-0 `#` line inside a multi-line quoted scalar', '---\ntitle: "foo\n# bar\nbaz"\nstatus: t\n---\nbody\n'],
    ['a block scalar holding a run of blank lines', '---\nd: |\n  x\n\n\n\n  y\nstatus: t\n---\nbody\n'],
    ['a column-0 fence line inside a multi-line quoted scalar', '---\nt: "a\n```\nb"\n---\n# H\n\ntext\n'],
  ]) {
    test(`${label} is published byte-identical and reads back the same`, () => {
      const { content } = normalizeContent(MD, doc);
      assert.strictEqual(content, doc);
      assert.deepStrictEqual(extractFrontmatter(content), extractFrontmatter(doc));
    });
  }

  test('the body after the block is still normalized', () => {
    const { content } = normalizeContent(MD, '---\n# c\na: 1\n---\n# Heading\ntext\n\n\n\nmore\n');
    assert.strictEqual(content, '---\n# c\na: 1\n---\n# Heading\n\ntext\n\nmore\n');
  });

  for (const [label, shape, published] of [
    ['CRLF', (d) => d.replace(/\n/g, '\r\n'), (d) => d],
    ['BOM', (d) => `\uFEFF${d}`, (d) => `\uFEFF${d}`],
  ]) {
    test(`a ${label} document keeps its frontmatter lines (LF-published)`, () => {
      const doc = '---\na: 1\n# note\nb: 2\n---\nbody\n';
      assert.strictEqual(normalizeContent(MD, shape(doc)).content, published(doc));
    });
  }

  test('an unterminated block is not frontmatter to the reader, so it is normalized as body', () => {
    const doc = '---\na: 1\n# note\nb: 2\n';
    assert.strictEqual(frontmatterBlock(doc), null);
    assert.strictEqual(normalizeContent(MD, doc).content, '---\na: 1\n\n# note\n\nb: 2\n');
  });

  // The prior version of this property forced a real `---` closer between `fm` and `body`
  // (`${fm.join('\n')}\n---\n${body...}`), so `frontmatterBlock` was GUARANTEED non-null and
  // the check ran in one direction only: "the block this template always produces is
  // preserved". It never generated a document whose only closing-shaped line is a look-alike
  // ('----', '--- x') rather than an exact `---`, and it never exercised CRLF at all. Both
  // directions are now checked against the normalizer's whole output: a closed block is
  // published as written and everything from its closing fence on is normalized as an
  // unskipped document would be; an unterminated document is normalized exactly as if it had
  // no frontmatter at all. A whole `---` line closes a block (`locateFrontmatterFence`), so
  // `--- x` and a `----` ahead of it stay block content; with no whole `---` line the first
  // `----` closes it (the #1882 lenient parse).
  //
  // Normalizing `x\n` + text and dropping the `x\n` is normalizing `text` with no frontmatter
  // skip: `x` is inert to every normalizer rule, and the line after it keeps the same
  // predecessor-sensitive context.
  const normalizeUnskipped = (text) => normalizeContent(MD, `x\n${text}`).content.slice(2);

  test('property: every closed frontmatter block frontmatterBlock finds is published byte-identical', () => {
    const word = fc.stringMatching(/^[a-z]{1,6}$/);
    const dashLookalikes = fc.constantFrom('----', '--- x', '---');
    const fmLine = fc.oneof(
      word.map((w) => `${w}: 1`),
      word.map((w) => `# ${w}`),
      word.map((w) => `- ${w}`),
      word.map((w) => `  ${w}`),
      fc.constantFrom('', '```', '## x', '* y', '1. z'),
      dashLookalikes,
    );
    const bodyLine = fc.oneof(
      word,
      word.map((w) => `# ${w}`),
      word.map((w) => `- ${w}`),
      fc.constant(''),
      dashLookalikes,
    );
    fc.assert(
      fc.property(
        fc.array(fmLine, { maxLength: 12 }),
        fc.array(bodyLine, { maxLength: 8 }),
        fc.boolean(),
        // Whether a real `---` closer is force-appended between `fm` and `body` (the old,
        // one-directional shape) or `fm`/`body` are simply concatenated and left to close
        // (or not) on whatever dash-shaped line they happen to contain — the only way a
        // genuinely UNTERMINATED document (frontmatterBlock === null) is reachable here.
        fc.boolean(),
        fc.boolean(), // CRLF shape — `frontmatterRegion` handles CRLF natively, `_normalizeMd` LF-publishes.
        (fm, body, bom, forceCloser, crlf) => {
          const nl = crlf ? '\r\n' : '\n';
          const lines = forceCloser ? [...fm, '---', ...body] : [...fm, ...body];
          const doc = `${bom ? '\uFEFF' : ''}---${nl}${lines.join(nl)}${nl}`;
          const located = frontmatterBlock(doc);
          const { content } = normalizeContent(MD, doc);
          if (located) {
            // Non-null direction: the block `frontmatterBlock` finds is published as written
            // (LF, as `_normalizeMd` always LF-publishes), and the closing fence line and
            // everything after it are normalized as an unskipped document would be.
            const closingStart = located.bom.length + located.block.lastIndexOf('\n') + 1;
            assert.strictEqual(
              content,
              located.bom + doc.slice(located.bom.length, closingStart).replace(/\r\n/g, '\n') +
                normalizeUnskipped(doc.slice(closingStart)),
              `frontmatter block changed:\n${JSON.stringify(doc)}\n=> ${JSON.stringify(content)}`,
            );
          } else {
            // Null direction: no line is a whole `---` line, so the opening fence is
            // unterminated and the document is normalized exactly as if it had no frontmatter.
            assert.ok(!lines.some((line) => /^---[ \t]*$/.test(line)), 'a whole `---` line always closes the block');
            assert.strictEqual(content, normalizeUnskipped(doc));
          }
        },
      ),
      { seed: 5105, numRuns: 500, endOnFailure: true },
    );
  });
});

describe('#5113: a verbatim write publishes the content exactly as given', () => {
  const tight = '# T\r\n**field**: yes\r\n### H\r\ntext\r\n\r\n\r\n\r\nend';

  test('normalizeContent leaves a verbatim write untouched, and still normalizes by default', () => {
    assert.equal(normalizeContent(MD, tight, { verbatim: true }).content, tight);
    assert.notEqual(normalizeContent(MD, tight).content, tight, 'the default stays a whole-document normalization');
  });

  test('platformWriteSync honours verbatim on disk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5113-'));
    try {
      const file = path.join(dir, MD);
      platformWriteSync(file, tight, { verbatim: true });
      assert.equal(fs.readFileSync(file, 'utf-8'), tight);
      platformWriteSync(file, tight);
      assert.notEqual(fs.readFileSync(file, 'utf-8'), tight);
    } finally {
      cleanup(dir);
    }
  });
});

// #5165: normalization is scoped to what a write changed relative to the document it replaces.
{
  const { contentChangedAfterNormalize } = require('../gsd-core/bin/lib/shell-command-projection.cjs');

  describe('#5165 scoped Markdown normalization', () => {
    const lf = (s) => s.replace(/\r\n/g, '\n').replace(/\n*$/, '\n');

    test('untouched regions are published as written: no blank after headings or after a list', () => {
      const prior = '### Phase 1: One\n**Goal**: one\n- a\n- b\nafter\n';
      assert.equal(normalizeContent(MD, prior, { prior }).content, prior);
      assert.notEqual(normalizeContent(MD, prior).content, prior, 'the no-prior pure path still normalizes');
    });

    test('replacing a line in place adds no blank lines around it', () => {
      const prior = '#### Phase 4: Four\n**Goal**: four\n  1. it works\n**Plans**: 1 plan\n#### Phase 5: Five\n**Goal**: five\n';
      const next = prior.replace('**Plans**: 1 plan', '**Plans**: 1/1 plans complete');
      assert.equal(normalizeContent(MD, next, { prior }).content, next);
    });

    test('a deletion that makes two lines newly adjacent re-spaces that junction only', () => {
      const prior = '### H\ntext\n- a\nmore\n';
      const next = '### H\n- a\nmore\n';
      // `### H` and `- a` were not adjacent before: the write made the junction, so the
      // after-heading rule applies to it. `- a`/`more` was untouched and stays tight.
      assert.equal(normalizeContent(MD, next, { prior }).content, '### H\n\n- a\nmore\n');
    });

    test('a deletion between lines that need no separation changes nothing else', () => {
      const prior = 'one\nstray\ntwo\n- a\nthree\n';
      assert.equal(normalizeContent(MD, 'one\ntwo\n- a\nthree\n', { prior }).content, 'one\ntwo\n- a\nthree\n');
    });

    test('a heading that replaces a prose line in place brings its own separation', () => {
      const prior = 'intro\nStatus line\nbody\n';
      const next = 'intro\n## Status\nbody\n';
      assert.equal(normalizeContent(MD, next, { prior }).content, 'intro\n\n## Status\n\nbody\n');
    });

    test('a fence that replaces a prose line in place brings its own separation', () => {
      const prior = 'intro\nplaceholder\nbody\n';
      const next = 'intro\n```\nbody\n';
      assert.equal(normalizeContent(MD, next, { prior }).content, 'intro\n\n```\nbody\n');
    });

    test('renaming a heading in place keeps the tight line after it (the roadmap template shape)', () => {
      const prior = '#### Phase 5: Five\n**Goal**: five\n**Plans**: TBD\n#### Phase 6: Six\n**Goal**: six\n';
      const next = prior.replace('Phase 5: Five', 'Phase 5: Five (renamed)');
      assert.equal(normalizeContent(MD, next, { prior }).content, next);
      const renumbered = prior.replace('Phase 6: Six', 'Phase 7: Six');
      assert.equal(normalizeContent(MD, renumbered, { prior }).content, renumbered);
    });

    test('replacing a fence line with a fence line keeps the spacing around it', () => {
      const prior = 'intro\n```js\ncode\n```\nafter\n';
      const next = prior.replace('```js', '```ts');
      assert.equal(normalizeContent(MD, next, { prior }).content, next);
    });

    test('a BOM on either first line does not make an unchanged document look rewritten', () => {
      const prior = '﻿### Phase 1\n**Goal**: one\n- a\nafter\n';
      for (const next of [prior, prior.slice(1)]) {
        assert.equal(normalizeContent(MD, next, { prior }).content, next);
      }
      assert.equal(normalizeContent(MD, prior.slice(1), { prior: prior.slice(1) }).content, prior.slice(1));
    });

    test('a decorated table cell edit leaves untouched sections tight', () => {
      const prior = '## Progress\n| Phase | Status |\n|---|---|\n| 1 | Planned |\n### Next\ntext\n';
      const next = prior.replace('Planned', '**Complete**');
      assert.equal(normalizeContent(MD, next, { prior }).content, next);
    });

    test('an inserted section is still normalized', () => {
      const prior = 'intro line\n';
      const next = 'intro line\n## New\ntext\n';
      assert.equal(normalizeContent(MD, next, { prior }).content, 'intro line\n\n## New\n\ntext\n');
    });

    test('without a prior the whole document is normalized, byte-identical to before', () => {
      const doc = '## H\n- a\ntext\n\n\n\nend\n';
      assert.equal(normalizeContent(MD, doc).content, '## H\n\n- a\n\ntext\n\nend\n');
      assert.equal(normalizeContent(MD, doc, { prior: '' }).content, normalizeContent(MD, doc).content);
    });

    test('a CRLF prior and CRLF document publish LF with untouched junctions kept', () => {
      const prior = '## H\r\ntext\r\n- a\r\nafter\r\n';
      const next = '## H\r\ntext\r\n- a\r\nafter!\r\n';
      assert.equal(normalizeContent(MD, next, { prior }).content, '## H\ntext\n- a\nafter!\n');
    });

    test('frontmatter stays untouched and the body is scoped', () => {
      const prior = '---\na: 1\n# note\nb: 2\n---\n# Heading\ntext\n';
      const next = '---\na: 1\n# note\nb: 3\n---\n# Heading\ntext\n';
      assert.equal(normalizeContent(MD, next, { prior }).content, next);
    });

    test('a fenced block next to untouched prose is preserved', () => {
      const prior = 'prose\n```\ncode\n```\nprose2\n';
      const next = 'prose\n```\ncode!\n```\nprose2\n';
      assert.equal(normalizeContent(MD, next, { prior }).content, next);
    });

    describe('platformWriteSync reads the prior within bounds and in the caller encoding', () => {
      const withDir = (fn) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5165-'));
        try { fn(path.join(dir, MD)); } finally { cleanup(dir); }
      };
      // A tight list (untouched, would be re-spaced if the whole document were normalized),
      // padded with one-char lines to the requested byte size.
      const doc = (bytes) => {
        const head = '### H\n- a\ntail line\n';
        const pad = Math.max(0, bytes - Buffer.byteLength(head));
        return head + 'x'.repeat(Math.max(0, pad - 1)) + '\n';
      };

      const MAX_PRIOR = 2 * 1024 * 1024;
      for (const [label, bytes, scoped] of [
        ['limit-1', MAX_PRIOR - 1, true],
        ['limit', MAX_PRIOR, true],
        ['limit+1', MAX_PRIOR + 1, false],
      ]) {
        test(`a ${label}-byte prior is ${scoped ? 'read: untouched spacing kept' : 'not read: whole document normalized'}`, () => {
          withDir((file) => {
            const prior = doc(bytes);
            assert.equal(Buffer.byteLength(prior), bytes, 'fixture size');
            fs.writeFileSync(file, prior);
            platformWriteSync(file, prior.replace('x\n', 'y\n'));
            const out = fs.readFileSync(file, 'utf-8');
            assert.equal(out.startsWith('### H\n- a\ntail line\n'), scoped);
          });
        });
      }

      test('a destination that is not a regular file is not read as a prior (no hang on a device)', (t) => {
        if (process.platform === 'win32') return t.skip('no /dev/zero on Windows');
        withDir((file) => {
          fs.symlinkSync('/dev/zero', file);
          platformWriteSync(file, '### H\n- a\ntail line\n');
          assert.equal(fs.lstatSync(file).isFile(), true, 'the symlink is replaced by the published file');
          assert.equal(fs.readFileSync(file, 'utf-8'), '### H\n\n- a\n\ntail line\n', 'normalized whole, as a new file');
        });
      });

      test('a latin1 prior is decoded as latin1, so unchanged lines still match', () => {
        withDir((file) => {
          const prior = '### Café\n- a\ntail line\n';
          fs.writeFileSync(file, prior, 'latin1');
          platformWriteSync(file, prior.replace('tail line', 'tail line!'), { encoding: 'latin1' });
          assert.equal(fs.readFileSync(file, 'latin1'), '### Café\n- a\ntail line!\n');
        });
      });
    });

    test('contentChangedAfterNormalize compares what the scoped write would land', () => {
      const before = '### H\ntext\n';
      assert.equal(contentChangedAfterNormalize(MD, before, before), false);
      assert.equal(contentChangedAfterNormalize(MD, before, '### H\ntext2\n'), true);
    });

    describe('edit-distance cap (limit-1 / limit / limit+1 replaced lines)', () => {
      // Replacing a line is a delete plus an insert: 2 edits. 200 replaced lines
      // are exactly 400 edits (the cap); 201 are 402. The replacement is a list item
      // beside prose: scoped, its edges inherit the prior spacing (no blank line);
      // whole-document normalization separates every list item from the prose after it.
      const build = (replaced) => {
        const prior = Array.from({ length: 500 }, (_, i) => `Item ${i}`).join('\n') + '\n';
        const lines = prior.split('\n');
        for (let r = 0; r < replaced; r++) lines[r * 2] = `- Changed ${r}`;
        return { prior, next: lines.join('\n') };
      };
      for (const [replaced, scoped] of [[199, true], [200, true], [201, false]]) {
        test(`${replaced} replaced lines ${scoped ? 'stay scoped' : 'fall back to whole-document normalization'}`, () => {
          const { prior, next } = build(replaced);
          const out = normalizeContent(MD, next, { prior }).content;
          const hasBlank = out.split('\n').slice(0, -1).some((l) => l === '');
          assert.equal(hasBlank, !scoped);
        });
      }
    });

    // Alphabet: prose, headings, tight list items, fence lines and blank lines.
    const lineGen = fc.oneof(
      fc.stringMatching(/^[A-Z][a-z]{1,8}( [a-z]{1,8}){0,3}\.$/),
      fc.stringMatching(/^#{1,3} [A-Za-z]{1,8}$/),
      fc.stringMatching(/^[-*] [A-Za-z]{1,8}$/),
      fc.stringMatching(/^[1-9]\. [A-Za-z]{1,8}$/),
      fc.constant('```'),
      fc.constant(''),
    );
    const docGen = fc.array(lineGen, { minLength: 1, maxLength: 30 }).map((l) => l.join('\n') + '\n');

    test('property: a document written over itself is published byte-identical', () => {
      fc.assert(
        fc.property(docGen, (doc) => {
          assert.equal(normalizeContent(MD, doc, { prior: doc }).content, lf(doc));
        }),
        { seed: 5165, numRuns: 300, endOnFailure: true },
      );
    });

    // Writing the same content twice must land the same file. (Re-normalizing the persisted
    // result against itself would be vacuous: it is property 1 applied to `once`.)
    test('property: writing the same content again over its own result is a no-op (idempotent)', () => {
      fc.assert(
        fc.property(docGen, docGen, (next, prior) => {
          const once = normalizeContent(MD, next, { prior }).content;
          assert.equal(normalizeContent(MD, next, { prior: once }).content, once);
        }),
        { seed: 51651, numRuns: 300, endOnFailure: true },
      );
    });

    test('property: lines shared with the prior keep their spacing', () => {
      fc.assert(
        fc.property(docGen, fc.nat({ max: 29 }), fc.stringMatching(/^[A-Z][a-z]{2,8}\.$/), (prior, at, replacement) => {
          const lines = prior.split('\n');
          const idx = at % Math.max(1, lines.length - 1);
          lines[idx] = replacement;
          const next = lines.join('\n');
          const out = normalizeContent(MD, next, { prior }).content.split('\n');
          // Replacing one line in place changes that line only (scoped), up to trailing-newline policy.
          const expected = lf(next).split('\n');
          assert.deepEqual(out, expected);
        }),
        { seed: 51652, numRuns: 300, endOnFailure: true },
      );
    });
  });
}

/**
 * #5831: the shell-projection seam's no-fallback atomic write
 * (`platformWriteSync(..., { atomic: true })`), byte-exact restore
 * (`platformRestoreFileSync`) and byte read (`platformReadBytesSync`).
 *
 * The default `platformWriteSync` falls back to a direct write when the temp
 * file cannot be written or atomically renamed; that direct write truncates
 * the destination before it can fail. The atomic mode never touches the
 * destination except by rename, and removes its temp file on every failure.
 */
describe('#5831: atomic write, restore and byte read in the shell-projection seam', () => {
  const { beforeEach, afterEach, mock } = require('node:test');
  const { createTempDir, mockPartialWriteThenThrow } = require('./helpers.cjs');
  const scp = require('../gsd-core/bin/lib/shell-command-projection.cjs');
  const PREVIOUS = '# Archive\n\nEarlier entries that exist nowhere else.\n';
  let dir;
  let target;

  beforeEach(() => {
    dir = createTempDir('gsd-atomic-write-');
    target = path.join(dir, 'ARCHIVE.md');
  });

  afterEach(() => {
    mock.restoreAll();
    cleanup(dir);
  });

  function siblings() {
    return fs.readdirSync(dir).sort();
  }

  function errno(code) {
    return Object.assign(new Error(`${code}: simulated`), { code });
  }

  // ── platformWriteSync { atomic: true } ─────────────────────────────────

  test('an atomic write publishes the same normalized content as a default write', () => {
    const other = path.join(dir, 'OTHER.md');
    const content = '# Title\r\n\r\n\r\n\r\nbody';
    scp.platformWriteSync(target, content, { atomic: true });
    scp.platformWriteSync(other, content);
    assert.deepStrictEqual(fs.readFileSync(target), fs.readFileSync(other));
    assert.deepStrictEqual(siblings(), ['ARCHIVE.md', 'OTHER.md'], 'no temp file is left');
  });

  for (const destination of ['present', 'absent']) {
    test(`an atomic write reports the dev/ino of the file it published via onCreated (destination ${destination})`, () => {
      if (destination === 'present') fs.writeFileSync(target, PREVIOUS);
      const seen = [];
      scp.platformWriteSync(target, '# New\n', { atomic: true, onCreated: (id) => seen.push(id) });
      const st = fs.statSync(target, { bigint: true });
      assert.deepStrictEqual(seen, [{ dev: st.dev, ino: st.ino }]);
    });

    test(`a temp-file write that fails partway never falls back to a direct write (destination ${destination})`, () => {
      if (destination === 'present') fs.writeFileSync(target, PREVIOUS);
      const before = destination === 'present' ? fs.readFileSync(target) : null;
      // The temp write lands some bytes, then fails; every write to the
      // destination itself truncates it first and then fails — the
      // direct-write fallback on a full disk.
      const restore = mockPartialWriteThenThrow(fs, (p) => typeof p === 'string' && p.startsWith(target), 3, { resolveDescriptors: true });
      try {
        assert.throws(() => scp.platformWriteSync(target, '# New\n', { atomic: true }), (err) => err.code === 'ENOSPC');
      } finally {
        restore();
      }
      if (before === null) assert.strictEqual(fs.existsSync(target), false, 'the destination stays absent');
      else assert.deepStrictEqual(fs.readFileSync(target), before, 'the destination keeps its previous bytes');
      assert.deepStrictEqual(siblings(), destination === 'present' ? ['ARCHIVE.md'] : [], 'the partial temp file is removed');
    });
  }

  // The default write falls back to a direct write when the temp file cannot be written. That
  // fallback truncates the destination, but it captures the old bytes first and puts them back
  // when its own write fails, so the same failure ends with the previous bytes and no temp file.
  test('the same failure under a default write puts the previous bytes back and leaves no temp file', () => {
    fs.writeFileSync(target, PREVIOUS);
    const restore = mockPartialWriteThenThrow(fs, (p) => typeof p === 'string' && p.startsWith(target), 3, { resolveDescriptors: true });
    try {
      assert.throws(() => scp.platformWriteSync(target, '# New\n'), (err) => err.code === 'ENOSPC');
    } finally {
      restore();
    }
    assert.deepStrictEqual(fs.readFileSync(target), Buffer.from(PREVIOUS), 'the direct-write fallback restored it');
    assert.deepStrictEqual(siblings(), ['ARCHIVE.md'], 'no temp file is left');
  });

  test('a rename that cannot be atomic (EXDEV) throws and leaves the destination and no temp file', () => {
    fs.writeFileSync(target, PREVIOUS);
    mock.method(fs, 'renameSync', () => { throw errno('EXDEV'); });
    assert.throws(() => scp.platformWriteSync(target, '# New\n', { atomic: true }), (err) => err.code === 'EXDEV');
    mock.restoreAll();
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), PREVIOUS);
    assert.deepStrictEqual(siblings(), ['ARCHIVE.md']);
  });

  // onCreated reports a published file only: a failed rename unlinks the temp and frees its inode.
  test('onCreated is not called when the rename fails', () => {
    fs.writeFileSync(target, PREVIOUS);
    const seen = [];
    mock.method(fs, 'renameSync', () => { throw errno('EIO'); });
    assert.throws(
      () => scp.platformWriteSync(target, '# New\n', { atomic: true, onCreated: (id) => seen.push(id) }),
      (err) => err.code === 'EIO',
    );
    mock.restoreAll();
    assert.strictEqual(seen.length, 0);
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), PREVIOUS);
    assert.deepStrictEqual(siblings(), ['ARCHIVE.md']);
  });

  test('onCreated is not called when the parent-directory check refuses the publish', () => {
    fs.writeFileSync(target, PREVIOUS);
    const seen = [];
    const swappedAway = `${dir}.swapped`;
    const createTemp = (basePath, _suffix, mode) => {
      const tmpPath = `${basePath}.swap.${process.pid}.tmp`;
      const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
      if (process.platform === 'win32') {
        // Windows refuses to rename a directory while a handle opened inside it is open (the rename
        // threw here and the test never reached the check), so the swap is simulated: the
        // directory's identity reads as a different one from now on.
        const realStat = fs.statSync;
        mock.method(fs, 'statSync', (p, ...rest) => {
          const st = realStat.call(fs, p, ...rest);
          if (p !== dir) return st;
          return { dev: st.dev, ino: typeof st.ino === 'bigint' ? st.ino + 1n : st.ino + 1 };
        });
        return { fd, tmpPath };
      }
      // Replace the parent directory with a different one after the walk recorded its identity.
      fs.renameSync(dir, swappedAway);
      fs.mkdirSync(dir);
      return { fd, tmpPath };
    };
    try {
      assert.throws(() => scp.platformWriteSync(target, '# New\n', {
        atomic: true,
        onCreated: (id) => seen.push(id),
        writeSeams: { createTemp },
      }), (err) => err.code === 'ENXIO');
      assert.strictEqual(seen.length, 0);
    } finally {
      mock.restoreAll();
      cleanup(dir);
      if (fs.existsSync(swappedAway)) fs.renameSync(swappedAway, dir);
    }
  });

  // ── platformRestoreFileSync ────────────────────────────────────────────

  test('a restore puts back the exact bytes, unnormalized', () => {
    const bytes = Buffer.concat([Buffer.from('# A\r\n\r\n\r\n\r\nno trailing newline'), Buffer.from([0xff, 0xfe])]);
    fs.writeFileSync(target, 'something else\n');
    scp.platformRestoreFileSync(target, bytes);
    assert.deepStrictEqual(fs.readFileSync(target), bytes);
    assert.deepStrictEqual(siblings(), ['ARCHIVE.md']);
  });

  test('restoring "absent" removes the file, and is a no-op when it is already gone', () => {
    fs.writeFileSync(target, PREVIOUS);
    scp.platformRestoreFileSync(target, null);
    assert.strictEqual(fs.existsSync(target), false);
    scp.platformRestoreFileSync(target, null);
    assert.deepStrictEqual(siblings(), []);
  });

  test('a restore whose temp write creates the file and then fails leaves no temp file and the destination as it was', () => {
    fs.writeFileSync(target, 'published block\n');
    const before = fs.readFileSync(target);
    const restore = mockPartialWriteThenThrow(fs, (p) => typeof p === 'string' && p.startsWith(target + '.restore.'), 2, { resolveDescriptors: true });
    try {
      assert.throws(() => scp.platformRestoreFileSync(target, Buffer.from(PREVIOUS)), (err) => err.code === 'ENOSPC');
    } finally {
      restore();
    }
    assert.deepStrictEqual(fs.readFileSync(target), before);
    assert.deepStrictEqual(siblings(), ['ARCHIVE.md'], 'the partial restore temp file is removed');
  });

  // ── platformReadBytesSync ──────────────────────────────────────────────

  test('a byte read returns the exact bytes, null when absent, and throws on other errors', () => {
    const bytes = Buffer.from([0x23, 0x0d, 0x0a, 0xff]);
    fs.writeFileSync(target, bytes);
    assert.deepStrictEqual(scp.platformReadBytesSync(target), bytes);
    assert.strictEqual(scp.platformReadBytesSync(path.join(dir, 'missing.md')), null);
    assert.throws(() => scp.platformReadBytesSync(dir), (err) => err.code === 'EISDIR');
  });

  // #6389 (#7006 review, 2026-12-16 Nit 1): the optional `maxBytes` checks the size with fstat on the descriptor it
  // reads and never reads more than `maxBytes + 1` bytes. Rows at limit-1, limit and limit+1.
  test('a byte read with maxBytes reads a file at or one byte under the cap whole and refuses one past it (EFBIG) unread', () => {
    const cap = 16;
    for (const size of [cap - 1, cap]) {
      fs.writeFileSync(target, Buffer.alloc(size, 0x61));
      assert.deepStrictEqual(scp.platformReadBytesSync(target, { maxBytes: cap }), Buffer.alloc(size, 0x61), `${size} bytes`);
    }
    fs.writeFileSync(target, Buffer.alloc(cap + 1, 0x61));
    const reads = [mock.method(fs, 'readFileSync'), mock.method(fs, 'readSync')];
    assert.throws(() => scp.platformReadBytesSync(target, { maxBytes: cap }), (err) => err.code === 'EFBIG');
    assert.deepStrictEqual(reads.map((m) => m.mock.callCount()), [0, 0], 'refused from fstat, before any read');
    mock.restoreAll();
    assert.deepStrictEqual(scp.platformReadBytesSync(target), Buffer.alloc(cap + 1, 0x61), 'no cap without maxBytes');
    fs.writeFileSync(target, '');
    assert.deepStrictEqual(scp.platformReadBytesSync(target, { maxBytes: cap }), Buffer.alloc(0), 'an empty file');
    assert.strictEqual(scp.platformReadBytesSync(path.join(dir, 'missing.md'), { maxBytes: cap }), null);
  });

  // The second bound, after the read: a file whose fstat size understates its content (0 here, as after a growth
  // past the fstat) passes the fstat check, so only the bounded read can refuse it. Rows at limit-1, limit, limit+1.
  test('a byte read with maxBytes, past an fstat that reports size 0, reads cap - 1 and cap bytes whole and refuses cap + 1 (EFBIG)', () => {
    const cap = 16;
    const realFstat = fs.fstatSync;
    mock.method(fs, 'fstatSync', (...args) => Object.assign(realFstat.apply(fs, args), { size: 0 }));
    for (const size of [cap - 1, cap]) {
      fs.writeFileSync(target, Buffer.alloc(size, 0x61));
      assert.deepStrictEqual(scp.platformReadBytesSync(target, { maxBytes: cap }), Buffer.alloc(size, 0x61), `${size} bytes`);
    }
    fs.writeFileSync(target, Buffer.alloc(cap + 1, 0x61));
    assert.throws(() => scp.platformReadBytesSync(target, { maxBytes: cap }), (err) => err.code === 'EFBIG');
  });

  test('a byte read with maxBytes refuses a file whose content outgrows its fstat size', { skip: !fs.existsSync('/proc/self/status') && 'no procfs here' }, () => {
    // procfs reports size 0 for a file with content, the shape of a file that grows after the fstat: only the
    // bounded read can refuse it.
    assert.strictEqual(fs.statSync('/proc/self/status').size, 0, 'precondition: procfs reports size 0');
    assert.throws(() => scp.platformReadBytesSync('/proc/self/status', { maxBytes: 16 }), (err) => err.code === 'EFBIG');
    assert.ok(scp.platformReadBytesSync('/proc/self/status', { maxBytes: 1 << 20 }).length > 16, 'under a large cap it reads');
  });

  // ── hostile names and special files ────────────────────────────────────

  const posixOnly = { skip: process.platform === 'win32' ? 'POSIX symlinks and FIFOs' : false };

  // The real temp name is `<target>.<label>.<pid>.<12 hex>`; a fixed first `randomBytes` result makes
  // the first attempt land on a name the test has already planted, so the collision really happens.
  function forceFirstTempSuffix(hexSuffix) {
    const nodeCrypto = require('node:crypto');
    const realRandomBytes = nodeCrypto.randomBytes;
    const state = { calls: 0, opened: [] };
    mock.method(nodeCrypto, 'randomBytes', (...args) => (state.calls++ === 0 ? Buffer.from(hexSuffix, 'hex') : realRandomBytes(...args)));
    // Every path opened, so a test can prove the planted name was really attempted.
    const realOpen = fs.openSync;
    mock.method(fs, 'openSync', (p, ...rest) => {
      if (typeof p === 'string') state.opened.push(p);
      return realOpen.call(fs, p, ...rest);
    });
    return state;
  }
  const FIXED_HEX = '0a0b0c0d0e0f';

  test('an atomic publish never writes through a symlink planted at the temp name its first attempt picks', posixOnly, () => {
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'ORIGINAL');
    const planted = `${target}.tmp.${process.pid}.${FIXED_HEX}`;
    fs.symlinkSync(victim, planted);
    const rng = forceFirstTempSuffix(FIXED_HEX);
    scp.platformWriteSync(target, '# New\n', { atomic: true });
    mock.restoreAll();
    assert.ok(rng.opened.includes(planted), 'the planted name was attempted, so the collision really happened');
    assert.ok(rng.calls >= 2, 'the first temp name collided with the planted link and a new one was drawn');
    assert.strictEqual(fs.readFileSync(victim, 'utf-8'), 'ORIGINAL', 'the symlink target is untouched');
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), '# New\n');
  });

  test('a restore never writes through a symlink planted at the temp name its first attempt picks', posixOnly, () => {
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'ORIGINAL');
    fs.writeFileSync(target, 'current\n');
    const planted = `${target}.restore.${process.pid}.${FIXED_HEX}`;
    fs.symlinkSync(victim, planted);
    const rng = forceFirstTempSuffix(FIXED_HEX);
    scp.platformRestoreFileSync(target, Buffer.from(PREVIOUS));
    mock.restoreAll();
    assert.ok(rng.opened.includes(planted), 'the planted name was attempted, so the collision really happened');
    assert.ok(rng.calls >= 2, 'the first temp name collided with the planted link and a new one was drawn');
    assert.strictEqual(fs.readFileSync(victim, 'utf-8'), 'ORIGINAL', 'the symlink target is untouched');
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), PREVIOUS);
  });

  test('a byte read with noFollow refuses a symlink (ELOOP); without it the link is read through', posixOnly, () => {
    const real = path.join(dir, 'real.md');
    fs.writeFileSync(real, 'LINKED BYTES');
    const link = path.join(dir, 'link.md');
    fs.symlinkSync(real, link);
    assert.throws(() => scp.platformReadBytesSync(link, { noFollow: true }), (err) => err.code === 'ELOOP');
    assert.deepStrictEqual(scp.platformReadBytesSync(link), Buffer.from('LINKED BYTES'));
    assert.deepStrictEqual(scp.platformReadBytesSync(real, { noFollow: true }), Buffer.from('LINKED BYTES'), 'a regular file reads normally');
  });

  test('restoring an absent file with a mode creates it with that mode', () => {
    scp.platformRestoreFileSync(target, Buffer.from(PREVIOUS), { mode: 0o600 });
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), PREVIOUS);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(target).mode & 0o777, 0o600, 'the given mode is applied');
  });

  test('a restore refuses, with ENXIO, a directory that is not the one it had at entry', () => {
    fs.writeFileSync(target, 'current\n');
    const realStat = fs.statSync;
    let parentStats = 0;
    mock.method(fs, 'statSync', (p, ...rest) => {
      const st = realStat.call(fs, p, ...rest);
      // The directory is stat'ed as bigint; +1n is exact where a number id past 2^53 would not move.
      if (p === dir && ++parentStats > 1) return { dev: st.dev, ino: typeof st.ino === 'bigint' ? st.ino + 1n : st.ino + 1 };
      return st;
    });
    assert.throws(() => scp.platformRestoreFileSync(target, Buffer.from(PREVIOUS)), (err) => err.code === 'ENXIO');
    mock.restoreAll();
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), 'current\n', 'the destination is untouched');
    assert.deepStrictEqual(siblings(), ['ARCHIVE.md'], 'no temp file is left');
  });

  test('a byte read of a FIFO fails with ENXIO instead of blocking', posixOnly, () => {
    const { runNode, runHook, assertSeamExit, requireExited } = require('./helpers/process-seam.cjs');
    // runHook with an explicit interpreter runs `mkfifo <target>`: the seam has no generic runner.
    assertSeamExit(assert, runHook(target, [], { interpreter: 'mkfifo' }), 0, 'mkfifo');
    const lib = require.resolve('../gsd-core/bin/lib/shell-command-projection.cjs');
    const script = `try { require(${JSON.stringify(lib)}).platformReadBytesSync(${JSON.stringify(target)}); console.log('READ'); }` +
      ` catch (e) { console.log('THREW ' + e.code); }`;
    const child = runNode(['-e', script]);
    requireExited(child, 'the read must not block');
    assert.strictEqual(child.stdout.trim(), 'THREW ENXIO');
  });

  test('restoring "absent" with an identity unlinks only the file that identity names', () => {
    fs.writeFileSync(target, 'created by this run\n');
    const { dev, ino } = fs.lstatSync(target, { bigint: true });
    // A different inode takes the name: created while the first still exists.
    const incoming = path.join(dir, 'incoming.md');
    fs.writeFileSync(incoming, 'FOREIGN\n');
    fs.renameSync(incoming, target);

    assert.throws(() => scp.platformRestoreFileSync(target, null, { unlinkOnlyIf: { dev, ino } }), (err) => err.code === 'ESTALE');
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), 'FOREIGN\n', 'the foreign file stays');

    const mine = fs.lstatSync(target, { bigint: true });
    scp.platformRestoreFileSync(target, null, { unlinkOnlyIf: { dev: mine.dev, ino: mine.ino } });
    assert.strictEqual(fs.existsSync(target), false, 'a matching identity is unlinked');
    scp.platformRestoreFileSync(target, null, { unlinkOnlyIf: { dev: mine.dev, ino: mine.ino } });
  });

  // ── permission bits ────────────────────────────────────────────────────

  for (const mode of [0o600, 0o640, 0o644]) {
    test(`an atomic write and a restore keep the destination's permission bits (${mode.toString(8)})`, () => {
      fs.writeFileSync(target, PREVIOUS);
      fs.chmodSync(target, mode);
      scp.platformWriteSync(target, '# New\n', { atomic: true });
      if (process.platform !== 'win32') assert.strictEqual(fs.statSync(target).mode & 0o777, mode, 'the atomic publish keeps the mode');
      scp.platformRestoreFileSync(target, Buffer.from(PREVIOUS));
      if (process.platform !== 'win32') assert.strictEqual(fs.statSync(target).mode & 0o777, mode, 'the restore keeps the mode');
      assert.strictEqual(fs.readFileSync(target, 'utf-8'), PREVIOUS);
    });
  }
});

describe('#7119: Markdown writes keep the lines of a fenced block', () => {
  const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
  const doc = (...lines) => lines.join('\n') + '\n';
  const write = (content, prior) => normalizeContent(MD, content, { prior }).content;
  /** Inner lines of every fenced block; an unclosed block loses only its trailing blank lines. */
  const fencedBodies = (text) => {
    const lines = text.replace(/\n+$/, '').split('\n');
    return scanFencedBlocks(lines, { listMarkerOpeners: true }).map((b) =>
      lines.slice(b.openLineIdx + 1, b.closeLineIdx === -1 ? lines.length : b.closeLineIdx));
  };

  const unchanged = {
    'bash block with # comment lines': doc('```bash', '# build', './gradlew build', '# test', './gradlew test', '```'),
    'yaml list followed by a key': doc('```yaml', 'node:', '  - 22', '  - 24', 'os: linux', '```'),
    'tilde fence': doc('~~~bash', 'a', '# c', '- x', 'y', '~~~'),
    'four-backtick block with an inner three-backtick line': doc('````md', 'text', '```bash', '# c', '```', 'more', '````'),
    'run of three and more blank lines': doc('```text', 'a', '', '', '', '', 'b', '```'),
    'empty block': doc('```', '```'),
    'indented fence': doc('  ```sh', '# c', '- x', 'y', '  ```'),
    'unclosed fence': doc('```sh', 'a', '# c', '', '', '- x', 'y'),
    'fence inside a list item': doc('- item', '', '  ```sh', '  a', '', '', '  # c', '  ```'),
  };
  for (const [name, input] of Object.entries(unchanged)) {
    test(`${name} is written as given`, () => {
      assert.strictEqual(write(input), input);
    });
    test(`${name} is written as given when new to a prior document`, () => {
      assert.strictEqual(write('intro\n\n' + input, 'intro\n'), 'intro\n\n' + input);
    });
  }

  test('a CRLF document keeps the fenced lines, with LF endings', () => {
    const input = doc('```sh', 'a', '# c', '```');
    assert.strictEqual(write(input.replace(/\n/g, '\r\n')), input);
  });

  test('a fence behind frontmatter and a byte-order mark is still found', () => {
    const fm = doc('---', 'title: x', '---', '', '```sh', 'a', '# c', '```');
    assert.strictEqual(write(fm), fm);
    const bom = '\uFEFF' + doc('```sh', 'a', '# c', '```');
    assert.strictEqual(write(bom), bom);
  });

  for (const char of ['`', '~']) {
    for (const len of [3, 4, 5]) {
      for (const delta of [-1, 0, 1]) {
        test(`${char} opener of ${len} with a closer of ${len + delta}`, () => {
          const body = ['a', '# c', '- x', 'y'];
          const input = doc(char.repeat(len), ...body, char.repeat(len + delta), '# after', 'text');
          const out = write(input).split('\n');
          assert.deepStrictEqual(out.slice(1, 1 + body.length), body);
          // A shorter run does not close, so the heading after it is still fenced.
          assert.strictEqual(out[out.indexOf('# after') + 1], delta < 0 ? 'text' : '');
        });
      }
    }
  }

  test('text outside fences is still normalized', () => {
    assert.strictEqual(
      write(doc('intro', '# H', '```', 'x', '```', 'a', '', '', '', '- i', 'b')),
      doc('intro', '', '# H', '', '```', 'x', '```', '', 'a', '', '- i', '', 'b'),
    );
  });

  for (const [marker, run] of [['- ', '```'], ['1. ', '```'], ['* ', '~~~'], ['- ', '~~~']]) {
    test(`a fence opened on a list item (${marker}${run}) closes on its indented closer`, () => {
      const pad = ' '.repeat(marker.length);
      const block = [`${marker}${run}sh`, `${pad}x`, `${pad}# c`, `${pad}- y`, `${pad}z`, pad + run];
      const out = write(doc(...block, '', 'text', '# H', 'more', '', '', '', '- a', 'b'));
      assert.strictEqual(out, doc(...block, '', 'text', '', '# H', '', 'more', '', '- a', '', 'b'));
      assert.strictEqual(write(out), out);
    });
  }

  test('a list-item fence line inside an open block opens and closes nothing', () => {
    const outer = write(doc('```md', '- ```sh', '# c', '```', '# H', 'text'));
    assert.strictEqual(outer, doc('```md', '- ```sh', '# c', '```', '', '# H', '', 'text'));
    assert.strictEqual(write(outer), outer);
    const listed = doc('- ```md', '  - ```', '  # c', '  - ~~~', '  ```');
    assert.strictEqual(write(listed), listed);
  });

  const fence = fc.record({
    marker: fc.constantFrom('', '- ', '* ', '1. '),
    char: fc.constantFrom('`', '~'),
    len: fc.integer({ min: 3, max: 6 }),
    body: fc.array(
      fc.constantFrom('', '# c', '## d', '- x', '1. y', 'text', '  indented', '```', '~~~', '````'),
      { maxLength: 8 },
    ),
  }).map(({ marker, char, len, body }) => {
    const run = char.repeat(len);
    const closes = (l) => l.startsWith(run);
    const pad = ' '.repeat(marker.length);
    return [marker + run, ...body.filter((l) => !closes(l)).map((l) => pad + l), pad + run];
  });
  const prose = fc.constantFrom('', 'text', '# h', '- item', '1. item', '  more');

  test('property: fenced lines round-trip and the normalizer is idempotent', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(fence, prose.map((l) => [l])), { maxLength: 8 }), (parts) => {
        const input = doc(...parts.flat());
        const out = write(input);
        assert.deepStrictEqual(fencedBodies(out), fencedBodies(input));
        assert.strictEqual(write(out), out);
        assert.deepStrictEqual(fencedBodies(write(input, 'intro\n')), fencedBodies(input));
      }),
      { seed: 7119, numRuns: 500 },
    );
  });

  test('parity: the normalizer treats exactly the lines scanFencedBlocks marks as fenced', () => {
    const line = fc.constantFrom('```', '````', '~~~', '```sh', '  ```', '    ```', '```a`b', '- ```', '1. ~~~', '# h', '- x', 'text', '');
    fc.assert(
      fc.property(fc.array(line, { maxLength: 14 }), (lines) => {
        // A heading between two prose lines is spaced only when it is outside every fence.
        const probe = [...lines, 'p', '# probe', 'q'];
        const input = doc(...probe);
        const out = write(input);
        assert.deepStrictEqual(fencedBodies(out), fencedBodies(input));
        const at = probe.length - 2;
        const fenced = scanFencedBlocks(probe, { listMarkerOpeners: true }).some((b) =>
          at > b.openLineIdx && (b.closeLineIdx === -1 || at < b.closeLineIdx));
        assert.strictEqual(out.includes('p\n# probe\nq\n'), fenced);
      }),
      { seed: 7119, numRuns: 500 },
    );
  });
});

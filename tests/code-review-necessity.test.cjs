'use strict';

/**
 * #4100 — the Necessity review dimension.
 *
 * The reviewer and fixer are agent `.md` files: their text IS what the runtime loads, so these
 * assertions read shipped prose (CONTRIBUTING.md "source-text-is-the-product"). Where a rule has
 * an executable form — the summary of review.accept (#7878) — the verb is RUN instead.
 *
 * The necessity marker is produced by one agent and consumed by another (and mirrored into both
 * compact variants and the reference). That is the generative-fix-divergence shape, so the marker
 * is pinned as ONE literal across all five files rather than asserted per file in isolation.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./helpers/code-review-run-cli.cjs');

const ROOT = path.resolve(__dirname, '..');
const AGENTS = path.join(ROOT, 'agents');
const REFERENCE = path.join(ROOT, 'gsd-core', 'references', 'necessity-review.md');

const REVIEWERS = ['gsd-code-reviewer.md', 'gsd-code-reviewer.compact.md'];
const FIXERS = ['gsd-code-fixer.md', 'gsd-code-fixer.compact.md'];
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const agent = (name) => read(path.join(AGENTS, name));

const MARKER = '**Category:** necessity';
const SUBTYPES = [
  'Impossible-state guard',
  'Already-defended-elsewhere',
  'Cargo-culted pattern',
  'Phantom requirement',
  'Generality without instantiation',
];
const LAZY_READ = 'Read `~/.claude/gsd-core/references/necessity-review.md`';
const EAGER_IMPORT = '@~/.claude/gsd-core/references/necessity-review.md';

/** The messages that `review.accept` prints for a REVIEW.md with this frontmatter. */
function summaryOf(t, frontmatterLines) {
  const { root, phase } = h.project(t, { config: { commit_docs: false } });
  h.write(root, `${phase}/02-REVIEW.md`, ['---', ...frontmatterLines, '---', '', 'body info: 99 necessity: 98'].join('\n'));
  const { run } = h.start(root, '2');
  return h.verb(root, 'review.accept', run).messages.join('\n');
}

describe('#4100 reviewer rubric', () => {
  for (const name of REVIEWERS) {
    test(`${name} declares category 4 Necessity`, () => {
      assert.ok(agent(name).includes('**4. Necessity**'), `${name} must declare category 4`);
    });

    test(`${name} reads the reference lazily, never eagerly (ADR-1610 D4)`, () => {
      const src = agent(name);
      assert.ok(src.includes(LAZY_READ), `${name} must Read the reference at the step that needs it`);
      assert.ok(!src.includes(EAGER_IMPORT), `${name} must not @-import the reference`);
      assert.ok(src.includes('`quick` does not assess necessity'), `${name} must exclude quick depth`);
    });

    test(`${name} caps necessity below Critical and requires evidence`, () => {
      const src = agent(name);
      const rubric = src.slice(src.indexOf('**4. Necessity**'));
      assert.ok(rubric.includes('Never Critical'), `${name} must cap necessity severity`);
      assert.ok(/evidence/i.test(rubric), `${name} must require evidence`);
    });

    test(`${name} specifies the necessity: frontmatter sub-count`, () => {
      assert.ok(/^\s+necessity: N/m.test(agent(name)), `${name} frontmatter spec must carry necessity: N`);
    });
  }
});

describe('#4100 necessity-review reference', () => {
  test('carries all five subtypes and the trust-boundary exclusion', () => {
    const src = read(REFERENCE);
    for (const s of SUBTYPES) assert.ok(src.includes(s), `reference must name "${s}"`);
    assert.ok(/trust boundary/i.test(src), 'reference must exclude trust-boundary guards');
  });
});

describe('#4100 marker parity (producer and consumers)', () => {
  test('one necessity marker literal across reviewer, fixer, both compacts and the reference', () => {
    const files = [...REVIEWERS, ...FIXERS].map((n) => path.join(AGENTS, n)).concat(REFERENCE);
    for (const f of files) {
      assert.ok(read(f).includes(MARKER), `${path.basename(f)} must carry the literal ${MARKER}`);
    }
  });
});

describe('#4100 fixer scope', () => {
  for (const name of FIXERS) {
    test(`${name}: critical_warning skips necessity, all includes it last`, () => {
      const src = agent(name);
      assert.ok(src.includes('`critical_warning` excludes necessity findings'), `${name} default scope must exclude necessity`);
      assert.ok(src.includes('`all` includes necessity findings, ordered last'), `${name} all scope must include necessity last`);
    });

    test(`${name}: zero in-scope findings apply nothing`, () => {
      assert.ok(agent(name).includes('If `findings_in_scope` is 0'), `${name} must define the zero-scope case`);
    });
  }
});

describe('#4100 code-review summary (review.accept)', () => {
  test('displays the necessity sub-count', (t) => {
    const out = summaryOf(t, ['status: issues_found', 'files_reviewed: 1', 'findings:', '  total: 1', '  necessity: 1']);
    assert.match(out, /Necessity:\s*1\b/, 'the summary must display the necessity count');
  });

  test('INFO and NECESSITY parse independently from the frontmatter', (t) => {
    const out = summaryOf(t, [
      'status: issues_found', 'files_reviewed: 2', 'findings:', '  critical: 1',
      '  warning: 2', '  info: 3', '  total: 6', '  necessity: 4',
    ]);
    assert.match(out, /Info:\s*3\n/, out);
    assert.match(out, /Necessity:\s*4 /, out);
    assert.match(out, /Total:\s*6\n/, out);
  });

  test('an absent necessity key is not assessed, not another count', (t) => {
    const out = summaryOf(t, [
      'status: issues_found', 'files_reviewed: 1', 'findings:', '  critical: 0',
      '  warning: 0', '  info: 2', '  total: 2',
    ]);
    assert.match(out, /Info:\s*2\n/, out);
    assert.match(out, /Necessity:\s*not assessed/, out);
  });
});

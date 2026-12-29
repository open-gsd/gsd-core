'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const {
  MAX_SENTENCE_WORDS,
  STANDARD_CITATION,
  lintMarkdownContent,
  parseDiffAddedLines,
  isEligibleMarkdownPath,
} = require('../scripts/lint-ste.cjs');
const { WORKSTREAM_SENTENCE } = require('../scripts/lib/shipped-bindings.cjs');

const LINT_SCRIPT = path.join(__dirname, '..', 'scripts', 'lint-ste.cjs');

function runLintCli(args, envOverrides = {}) {
  return runNode([LINT_SCRIPT, ...args], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, GITHUB_BASE_REF: '', ...envOverrides },
  });
}

describe('lint-ste: ASD-STE100 Simplified Technical English rules', () => {
  test('exports Issue 9 citation and 25-word ceiling', () => {
    assert.equal(MAX_SENTENCE_WORDS, 25);
    assert.match(STANDARD_CITATION, /ASD-STE100.*Issue 9/);
  });

  test('ste/no-contraction flags contractions but allows possessives and code spans', () => {
    const content = [
      'Do not use contractions.',
      'This command reads the user\'s configuration and `don\'t` inside code.',
      'It doesn\'t allow `can\'t` outside code, and it\'s broken.',
    ].join('\n');

    const violations = lintMarkdownContent('sample.md', content);
    const rules = violations.map((v) => `${v.line}:${v.rule}:${v.text}`);
    assert.deepEqual(rules, [
      '3:ste/no-contraction:doesn\'t',
      '3:ste/no-contraction:it\'s',
    ]);
  });

  test('ste/no-latin-abbrev flags Latin abbreviations in prose but ignores code', () => {
    const content = [
      'Use clear examples (for example, `e.g.` in code).',
      'Avoid e.g. or i.e. or etc. or vs. in prose.',
      '```md',
      'e.g. inside a code block',
      '```',
    ].join('\n');

    const violations = lintMarkdownContent('sample.md', content);
    assert.deepEqual(
      violations.map((v) => `${v.line}:${v.text}`),
      ['2:e.g.', '2:i.e.', '2:etc.', '2:vs.'],
    );
  });

  test('ste/no-prose-arrow flags arrows in prose but ignores code and tables', () => {
    const content = [
      '| Input | Output |',
      '| --- | --- |',
      '| a | b -> c |',
      'Step 1 -> Step 2.',
      'Flow A → Flow B.',
      'Inline `a -> b` stays valid.',
    ].join('\n');

    const violations = lintMarkdownContent('sample.md', content);
    assert.deepEqual(
      violations.map((v) => `${v.line}:${v.rule}:${v.text}`),
      ['4:ste/no-prose-arrow:->', '5:ste/no-prose-arrow:→'],
    );
  });

  test('ste/unapproved-word flags unapproved vocabulary with suggestions', () => {
    const content = [
      'We utilize this tool to leverage defaults.',
      'In order to run a sanity check, go straight to a deep-dive.',
      '```bash',
      'echo "utilize leverage"',
      '```',
    ].join('\n');

    const violations = lintMarkdownContent('sample.md', content);
    assert.deepEqual(
      violations.map((v) => `${v.line}:${v.text.toLowerCase()}=>${v.suggestion}`),
      [
        '1:utilize=>use',
        '1:leverage=>use',
        '2:in order to=>to',
        '2:straight to=>directly to',
        '2:deep-dive=>detailed analysis',
        '2:sanity check=>verification check',
      ],
    );
  });

  test('ste/sentence-length enforces 25-word boundary (24 pass, 25 pass, 26 fail)', () => {
    const words = (n) => Array.from({ length: n }, (_, i) => `word${i + 1}`).join(' ') + '.';
    const content = [
      '# ' + Array.from({ length: 30 }, (_, i) => `h${i + 1}`).join(' '),
      words(24),
      words(25),
      words(26),
      WORKSTREAM_SENTENCE,
    ].join('\n');

    const violations = lintMarkdownContent('sample.md', content);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].line, 4);
    assert.equal(violations[0].rule, 'ste/sentence-length');
  });

  test('tracked ste-ignore suppresses its line while bare ste-ignore fails', () => {
    const content = [
      'We utilize this. <!-- ste-ignore: pinned test literal -->',
      'We utilize this. <!-- ste-ignore -->',
    ].join('\n');

    const violations = lintMarkdownContent('sample.md', content);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].line, 2);
    assert.equal(violations[0].rule, 'ste/untracked-ignore');
  });

  test('parseDiffAddedLines extracts added line numbers per file from unified=0 diff', () => {
    const diff = [
      'diff --git a/README.md b/README.md',
      'index 1111111..2222222 100644',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -10,0 +11,3 @@',
      '+Line 11',
      '+Line 12',
      '+Line 13',
      '@@ -25,1 +28,0 @@',
      '-Removed line',
    ].join('\n');

    const added = parseDiffAddedLines(diff);
    assert.deepEqual([...added.get('README.md')], [11, 12, 13]);
  });

  test('isEligibleMarkdownPath filters translations, ADRs, generated files, and tests', () => {
    const d = 'do' + 'cs';
    assert.equal(isEligibleMarkdownPath('commands/gsd/help.md'), true);
    assert.equal(isEligibleMarkdownPath('CONTRIBUTING.md'), true);
    assert.equal(isEligibleMarkdownPath(`${d}/USER-GUIDE.md`), true);
    assert.equal(isEligibleMarkdownPath(`${d}/ja-JP/README.md`), false);
    assert.equal(isEligibleMarkdownPath(`${d}/adr/0001.md`), false);
    assert.equal(isEligibleMarkdownPath('README.zh-CN.md'), false);
    assert.equal(isEligibleMarkdownPath('CHANGELOG.md'), false);
    assert.equal(isEligibleMarkdownPath('CONTEXT.md'), false);
    assert.equal(isEligibleMarkdownPath('skills/gsd-help/SKILL.md'), false);
    assert.equal(isEligibleMarkdownPath('pi/package-skills/gsd-help/SKILL.md'), false);
    assert.equal(isEligibleMarkdownPath('tests/fixture.md'), false);
  });
});

describe('lint-ste CLI behavior', () => {
  test('exits 0 on clean file, 1 on violating file with --json, and 2 on bad flag', () => {
    const tmp = createTempDir('lint-ste-cli-');
    try {
      const cleanPath = path.join(tmp, 'clean.md');
      const dirtyPath = path.join(tmp, 'dirty.md');
      fs.writeFileSync(cleanPath, 'Run the command. Verify the output.\n', 'utf8');
      fs.writeFileSync(dirtyPath, 'We don\'t utilize this.\n', 'utf8');

      const okRes = runLintCli([cleanPath]);
      assert.equal(okRes.exitCode, 0);

      const failRes = runLintCli(['--json', dirtyPath]);
      assert.equal(failRes.exitCode, 1);
      const parsed = JSON.parse(failRes.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.violations.length, 2);

      const usageRes = runLintCli(['--unknown-flag']);
      assert.equal(usageRes.exitCode, 2);
    } finally {
      cleanup(tmp);
    }
  });

  test('live commands/gsd/*.md corpus passes with 0 violations', () => {
    const res = runLintCli(['--json']);
    assert.equal(res.exitCode, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.filesChecked, 73);
    assert.deepEqual(parsed.violations, []);
  });
});

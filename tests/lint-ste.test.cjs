'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const {
  MAX_SENTENCE_WORDS,
  MAX_PROCEDURAL_WORDS,
  STANDARD_CITATION,
  countSteWords,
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
        '2:deep-dive=>full check',
        '2:sanity check=>check',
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

  test('live commands/gsd/*.md corpus passes with 0 errors', () => {
    const res = runLintCli(['--json']);
    assert.equal(res.exitCode, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.filesChecked, 73);
    assert.deepEqual(parsed.violations.filter((v) => v.severity === 'error'), []);
  });
});

// ─── #7903: section 8 of ASD-STE100 Issue 9 ──────────────────────────────────

/** A sentence of exactly `n` plain words that ends with a period. */
const sentenceOf = (n, prefix = 'word') =>
  Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`).join(' ') + '.';
const plainWords = (n, prefix = 'word') => sentenceOf(n, prefix).slice(0, -1);
const lint = (lines, options) => lintMarkdownContent('sample.md', lines.join('\n'), options);
const found = (violations) => violations.map((v) => `${v.line}:${v.rule}`);

/** A repository with `base` committed on main and `change` committed on a work branch. */
function makeRepo(t, base, change, config = {}) {
  const root = createTempDir('lint-ste-repo-');
  t.after(() => cleanup(root));
  const git = (...args) => gitOrThrow(args, { cwd: root });
  const write = (files) => {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body, 'utf8');
    }
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@test.com');
  git('config', 'commit.gpgsign', 'false');
  for (const [key, value] of Object.entries(config)) git('config', key, value);
  // The default mode needs a command file.
  write({ 'commands/gsd/ok.md': 'Run the command.\n', ...base });
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'work');
  change({ git, write });
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  return root;
}

function runInRepo(root, extra = [], env = {}) {
  return runLintCli(['--root', root, '--json', ...extra], env);
}

const cliFindings = (res) => JSON.parse(res.stdout).violations.map((v) => `${v.file}:${v.line}:${v.rule}`);

describe('lint-ste #7903: blocks and sentences', () => {
  test('a wrapped sentence of 26 words is found when only its second line is in the diff', (t) => {
    const first = plainWords(13, 'a');
    const root = makeRepo(
      t,
      { 'guide.md': `${first}\nshort end.\n` },
      ({ write }) => write({ 'guide.md': `${first}\n${sentenceOf(13, 'b')}\n` }),
    );
    const res = runInRepo(root, ['--base', 'main']);
    assert.equal(res.exitCode, 1, res.stderr);
    assert.deepEqual(cliFindings(res), ['guide.md:1:ste/sentence-length']);
  });

  test('a wrapped sentence passes at 25 words and fails at 26', () => {
    assert.deepEqual(lint([plainWords(13, 'a'), sentenceOf(12, 'b')]), []);
    assert.deepEqual(found(lint([plainWords(13, 'a'), sentenceOf(13, 'b')])), ['1:ste/sentence-length']);
  });

  test('a semicolon in prose is an error', () => {
    for (const line of ['Do this; then that.', 'Do this;', '**Do this;** then that.', 'Do this (now;) then.']) {
      assert.deepEqual(found(lint([line])), ['1:ste/no-semicolon'], line);
    }
  });

  test('a semicolon outside prose is not a finding', () => {
    const cases = [
      ['```sh', 'a; b', '```'],
      ['Run `a; b` now.'],
      ['Run `a;', 'b` now.'],
      ['See https://example.com/a;b today.'],
      ['Use &amp; and &#59; here.'],
      ['Text <!-- a; b --> here.'],
      ['Text <!--', 'a; b', '--> here.'],
      ['Text <span style="a; b">here</span>.'],
      ['| a; | b |'],
      ['Print "a; b" now.'],
      ['Print “a; b” now.'],
      ['The tl;dr is short.'],
    ];
    for (const lines of cases) {
      assert.equal(
        lint(lines).some((v) => v.rule === 'ste/no-semicolon'),
        false,
        lines.join('\\n'),
      );
    }
  });

  test('each block end stops a sentence', () => {
    const a = plainWords(15, 'a');
    const b = sentenceOf(15, 'b');
    const cases = {
      blank: [a, '', b],
      listItem: [a, `- ${b}`],
      numberedItem: [a, `1. ${b}`],
      heading: [a, '## Title', b],
      table: [a, '| x |', b],
      fence: [a, '```', 'code', '```', b],
      tagLine: [a, '<step name="x">', b],
      include: [a, '@~/.claude/file.md', b],
      thematic: [a, '---', b],
      twoSpaces: [`${a}  `, b],
      backslash: [`${a}\\`, b],
      quoteStart: [a, `> ${b}`],
    };
    for (const [name, lines] of Object.entries(cases)) {
      assert.deepEqual(lint(lines), [], name);
    }
  });

  test('a list intro that ends in a colon is separate from its items', () => {
    const intro = `${plainWords(20, 'i')}:`;
    assert.deepEqual(lint([intro, `- ${plainWords(10, 'x')}`, `- ${plainWords(10, 'y')}`]), []);
  });

  test('two sentences in one block, one touched by the diff, give one finding', () => {
    const violations = lint(['We utilize this.', 'We leverage that.'], { onlyLines: new Set([2]) });
    assert.deepEqual(found(violations), ['2:ste/unapproved-word']);
  });

  test('a phrase that wraps over two lines is found', () => {
    assert.deepEqual(found(lint(['Do this in order', 'to stop.'])), ['1:ste/unapproved-word']);
  });

  test('abbreviations do not end a sentence', () => {
    const violations = lint([`${plainWords(13, 'a')} No. 1 ${sentenceOf(13, 'b')}`]);
    assert.deepEqual(found(violations), ['1:ste/sentence-length']);
  });

  test('an unclosed quote or parenthesis, CRLF and a BOM do not hide or join text', () => {
    for (const mark of ['"', '(', '“']) {
      const lines = [`Say ${mark}this; now.`, '', 'We utilize it.'];
      assert.deepEqual(found(lint(lines)), ['1:ste/no-semicolon', '3:ste/unapproved-word'], mark);
    }
    const lf = [plainWords(13, 'a'), sentenceOf(13, 'b'), '', 'Stop; go.'];
    const crlf = lintMarkdownContent('sample.md', `\uFEFF${lf.join('\r\n')}`);
    assert.deepEqual(found(crlf), found(lint(lf)));
    assert.equal(found(crlf).length, 2);
  });

  test('only the workstream sentence is skipped', () => {
    const violations = lint([`${WORKSTREAM_SENTENCE} We utilize it.`]);
    assert.deepEqual(found(violations), ['1:ste/unapproved-word']);
  });

  test('property: a hard wrap at any space does not change the rules found', () => {
    const word = fc.constantFrom(
      'the', 'file', 'utilize', 'don’t', 'in', 'order', 'to', 'e.g.', 'data;', '"a', 'b;"',
      '(see', 'this)', 'done.', 'Run', '`x', 'y`',
    );
    const rulesOf = (text) => lintMarkdownContent('sample.md', text).map((v) => `${v.rule}:${v.severity}`).sort();
    fc.assert(
      fc.property(fc.array(fc.tuple(word, fc.boolean()), { minLength: 1, maxLength: 60 }), (parts) => {
        const flat = parts.map(([w]) => w).join(' ');
        const wrapped = parts.map(([w, br], i) => (i === 0 ? w : `${br ? '\n' : ' '}${w}`)).join('');
        assert.deepEqual(rulesOf(wrapped), rulesOf(flat));
      }),
    );
  });
});

describe('lint-ste #7903: the section 8 word count', () => {
  test('countSteWords counts one word for each element of rules 8.4 to 8.7', () => {
    const cases = [
      ['Set the timeout to 30 seconds.', 5],
      ['Use 5 GB of disk.', 4],
      ['Use 5 % of it.', 4],
      ['Heat it to 20 °C now.', 5],
      ['Read part No. 1 now.', 4],
      ['Read the U.S. rules now.', 5],
      ['Show "the file is done" to the user.', 5],
      ['Show “the file is done” to the user.', 5],
      ['Run `npm run lint:ci` first.', 3],
      ['Use a pass-fail check.', 4],
      ['Run the test (see the long guide) today.', 5],
      ['Run it (see (the old) guide) now.', 4],
      ['Delete the test(s) now.', 4],
      ['Stop - then go — ** now.', 4],
    ];
    for (const [sentence, expected] of cases) {
      assert.equal(countSteWords(sentence), expected, sentence);
    }
  });

  test('text in parentheses has its own word limit', () => {
    const violations = lint([`Run this (${plainWords(26)}) now.`]);
    assert.deepEqual(found(violations), ['1:ste/sentence-length']);
  });
});

describe('lint-ste #7903: severity, ignore and contractions', () => {
  test('a list item command of 21 to 25 words is a warning', () => {
    assert.equal(MAX_PROCEDURAL_WORDS, 20);
    const item = (n) => lint([`- Run ${plainWords(n - 1)}.`]);
    assert.deepEqual(item(20), []);
    for (const n of [21, 25]) {
      assert.deepEqual(
        item(n).map((v) => `${v.rule}:${v.severity}`),
        ['ste/sentence-length-procedural:warning'],
        String(n),
      );
    }
    assert.deepEqual(item(26).map((v) => `${v.rule}:${v.severity}`), ['ste/sentence-length:error']);
    assert.deepEqual(lint([`Run ${plainWords(20)}.`]), []);
    assert.deepEqual(lint([`- Note that ${plainWords(20)}.`]), []);
  });

  test('a warning does not change the exit code', (t) => {
    const tmp = createTempDir('lint-ste-warn-');
    t.after(() => cleanup(tmp));
    const file = path.join(tmp, 'warn.md');
    fs.writeFileSync(file, `- Run ${plainWords(22)}.\n`, 'utf8');

    const json = runLintCli(['--json', file]);
    assert.equal(json.exitCode, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.violations.map((v) => v.severity), ['warning']);

    const text = runLintCli([file]);
    assert.equal(text.exitCode, 0, text.stderr);
    assert.match(text.stdout, /0 errors, 1 warning\(s\)/);
    assert.match(text.stderr, /WARN .*ste\/sentence-length-procedural/);
  });

  test('a contraction in quoted text passes, and a typographic apostrophe does not', () => {
    assert.deepEqual(lint(['Print "don\'t stop" now.']), []);
    assert.deepEqual(found(lint(['We don’t stop.'])), ['1:ste/no-contraction']);
    assert.deepEqual(lint(['Read the user’s file.']), []);
  });

  test('a tracked ste-ignore at the end of a line covers each sentence on that line', () => {
    assert.deepEqual(lint(['We utilize the', 'tool now. <!-- ste-ignore: pinned -->']), []);
  });

  test('a tracked ste-ignore alone on a line covers the next block', () => {
    const violations = lint([
      '<!-- ste-ignore: pinned -->',
      'We utilize',
      'this tool.',
      '',
      'We utilize it.',
    ]);
    assert.deepEqual(found(violations), ['5:ste/unapproved-word']);
  });

  test('a bare ste-ignore alone on a line is an error and covers nothing', () => {
    const violations = lint(['<!-- ste-ignore -->', 'We utilize it.']);
    assert.deepEqual(found(violations), ['1:ste/untracked-ignore', '2:ste/unapproved-word']);
  });

  test('the suggestions do not use the eight words that the research found not approved', () => {
    const phrases = [
      'amongst', 'at this point in time', 'stays lean', 'sanity check', 'deep dive', 'gotcha',
      'heads-up', 'footgun', 'tl;dr', 'fyi', 'bang for the buck', 'bulletproof', 'silver bullet',
      'low-hanging fruit', 'yak shave', 'bikeshed', 'utilize', 'commence', 'facilitate', 'endeavor',
      'aforementioned', 'whilst', 'under the hood', 'asap', 'automagically', 'out of the box',
    ];
    for (const phrase of phrases) {
      const [violation] = lint([`Do the ${phrase} task.`]);
      assert.equal(violation.rule, 'ste/unapproved-word', phrase);
      assert.doesNotMatch(
        violation.suggestion,
        /\b(?:now|among|remains|minor|hazard|verification|examination|danger)\b/i,
        phrase,
      );
    }
  });

  test('pi/package-agents is not eligible', () => {
    assert.equal(isEligibleMarkdownPath('pi/package-agents/x.md'), false);
  });
});

describe('lint-ste #7903: the diff against the base', () => {
  test('a base that cannot be read gives exit code 2 and names the ref', (t) => {
    const root = makeRepo(t, { 'a.md': 'One.\n' }, ({ write }) => write({ 'a.md': 'Two.\n' }));
    for (const res of [
      runInRepo(root, ['--base', 'no-such-ref-7903']),
      runInRepo(root, [], { GITHUB_BASE_REF: 'no-such-ref-7903' }),
    ]) {
      assert.equal(res.exitCode, 2, res.stdout);
      assert.match(res.stderr, /no-such-ref-7903/);
    }
  });

  const keep = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} stays here.\n`).join('\n');
  const cases = [
    {
      name: 'a renamed and changed file',
      base: { 'old.md': keep },
      change: ({ git, write }) => {
        git('mv', 'old.md', 'new.md');
        write({ 'new.md': `${keep}\nWe utilize it.\n` });
      },
      expected: ['new.md:25:ste/unapproved-word'],
    },
    {
      name: 'a file name with a space',
      base: { 'my guide.md': 'One.\n' },
      change: ({ write }) => write({ 'my guide.md': 'We utilize it.\n' }),
      expected: ['my guide.md:1:ste/unapproved-word'],
    },
    {
      name: 'diff.noprefix in the Git config',
      config: { 'diff.noprefix': 'true' },
      base: { 'a.md': 'One.\n' },
      change: ({ write }) => write({ 'a.md': 'We utilize it.\n' }),
      expected: ['a.md:1:ste/unapproved-word'],
    },
    {
      name: 'diff.mnemonicPrefix in the Git config',
      config: { 'diff.mnemonicPrefix': 'true' },
      base: { 'a.md': 'One.\n' },
      change: ({ write }) => write({ 'a.md': 'We utilize it.\n' }),
      expected: ['a.md:1:ste/unapproved-word'],
    },
    {
      name: 'a diff above 1 MB',
      base: { 'big.md': 'One.\n' },
      change: ({ write }) => write({ 'big.md': `${'Do the task now.\n\n'.repeat(70000)}We utilize it.\n` }),
      expected: ['big.md:140001:ste/unapproved-word'],
    },
  ];
  for (const c of cases) {
    test(`the violation is found in ${c.name}`, (t) => {
      const root = makeRepo(t, c.base, c.change, c.config);
      const res = runInRepo(root, ['--base', 'main']);
      assert.equal(res.exitCode, 1, res.stderr);
      assert.deepEqual(cliFindings(res), c.expected);
    });
  }
});

describe('lint-ste #7903: what is prose and what is code', () => {
  const rules = (lines) => found(lint(lines));

  test('only a line that is one @ token is an include', () => {
    assert.deepEqual(rules(['@alice can utilize it.']), ['1:ste/unapproved-word']);
    assert.deepEqual(rules([plainWords(15, 'a'), '@~/.claude/file.md', sentenceOf(15, 'b')]), []);
  });

  test('a fence in a blockquote or on a list marker line opens a code block', () => {
    for (const lines of [
      ['> ```sh', '> a; b', '> ```'],
      ['- ```sh', '  a; b', '  ```'],
      ['1. ```sh', '   a; b', '   ```'],
    ]) {
      assert.deepEqual(rules([...lines, 'We utilize it.']), ['4:ste/unapproved-word'], lines[0]);
    }
  });

  test('a fence closes only with its character, its length or more, and nothing after it', () => {
    assert.deepEqual(rules(['````', '```', 'a; b', '````', 'We utilize it.']), ['5:ste/unapproved-word']);
    assert.deepEqual(rules(['```', '```js', 'a; b', '```', 'We utilize it.']), ['5:ste/unapproved-word']);
  });

  test('a backtick fence with a backtick in its info string is not a fence', () => {
    assert.deepEqual(rules(['``` a`b', 'We utilize it.']), ['2:ste/unapproved-word']);
  });

  test('a fence in a blockquote ends at the first line without a quote marker', () => {
    assert.deepEqual(rules(['> ```', '> a; b', 'We utilize it.']), ['3:ste/unapproved-word']);
  });

  test('an indented block after a blank line or at the start is code', () => {
    assert.deepEqual(rules(['Text.', '', '    a; b', '    c; d', '', '\te; f']), []);
    assert.deepEqual(rules(['    a; b']), []);
  });

  test('an indented line in a paragraph or in a list is prose', () => {
    assert.deepEqual(rules(['Text', '    a; b']), ['2:ste/no-semicolon']);
    assert.deepEqual(rules(['- Item.', '', '    a; b']), ['3:ste/no-semicolon']);
    assert.deepEqual(rules(['- Item.', '', 'Text.', '', '    a; b']), []);
  });

  test('a comment after other text must close before the next blank line', () => {
    // The `-->` of a comment that is plain text is prose too.
    assert.deepEqual(rules(['Text <!--', '', 'We utilize it.', '-->']), ['3:ste/unapproved-word', '4:ste/no-prose-arrow']);
    assert.deepEqual(rules(['Text <!--', 'We utilize it.']), ['2:ste/unapproved-word']);
    assert.deepEqual(rules(['<!--', '', 'We utilize it.', '-->']), []);
    assert.deepEqual(rules(['Text <!--', 'a; b', '--> here.']), []);
  });

  test('a single capital after & is not an HTML entity', () => {
    for (const line of ['Ask R&D; then stop.', 'Ask Q&A; then stop.']) {
      assert.deepEqual(rules([line]), ['1:ste/no-semicolon'], line);
    }
    assert.deepEqual(rules(['Use &amp; and &#x3B; and &frac12; here.']), []);
  });
});

describe('lint-ste #7903: sentence ends', () => {
  const a = plainWords(15, 'a');
  const b = sentenceOf(15, 'b');
  const upper = `B ${b}`;

  test('a terminator before a link end, a footnote mark or a closing quote ends a sentence', () => {
    for (const line of [
      `[${a}.](http://example.com) ${upper}`,
      `${a}.[^1] ${upper}`,
      `'${a}.' ${upper}`,
      `‘${a}.’ ${upper}`,
    ]) {
      assert.deepEqual(lint([line]), [], line);
    }
  });

  test('approx. does not end a sentence', () => {
    assert.deepEqual(found(lint([`${a} approx. ${b}`])), ['1:ste/sentence-length']);
  });

  test('an ellipsis ends a sentence only before an uppercase letter, a digit or code', () => {
    for (const mark of ['...', '…']) {
      assert.deepEqual(found(lint([`${a}${mark} ${b}`])), ['1:ste/sentence-length'], mark);
      for (const next of ['B', '7', '`c`']) {
        assert.deepEqual(lint([`${a}${mark} ${next} ${b}`]), [], `${mark} ${next}`);
      }
    }
  });

});

describe('lint-ste #7903: large input', () => {
  const cases = {
    '10,000 nested parentheses': `${'('.repeat(10000)}x${')'.repeat(10000)}`,
    '60,000 unclosed comments': '<!--'.repeat(60000),
    '120 KB of numbers with periods': '1.1.1.'.repeat(20000),
  };
  for (const [name, large] of Object.entries(cases)) {
    test(`a finding after ${name} is found`, () => {
      assert.deepEqual(found(lint([large, '', 'We utilize it.'])), ['3:ste/unapproved-word']);
    });
  }
});

describe('lint-ste #7903: containers', () => {
  const rules = (lines) => found(lint(lines));

  test('code in a list item is measured from the content column', () => {
    assert.deepEqual(rules(['- Item.', '', '      a; b']), []);
    assert.deepEqual(rules(['- Item.', '', '  a; b']), ['3:ste/no-semicolon']);
  });

  test('code in a blockquote is code', () => {
    assert.deepEqual(rules(['>     a; b']), []);
    assert.deepEqual(rules(['> Text', '    a; b']), ['2:ste/no-semicolon']);
  });

  test('no paragraph is open after a heading or a closing fence', () => {
    assert.deepEqual(rules(['# Title', '    a; b']), []);
    assert.deepEqual(rules(['```', 'x', '```', '    a; b']), []);
  });

  test('a list in a blockquote does not reach the text outside it', () => {
    assert.deepEqual(rules(['> - Item.', '', '    a; b']), []);
  });

  test('a fence in a list item ends where the item ends', () => {
    assert.deepEqual(rules(['- ```sh', '  a; b', 'We utilize it.']), ['3:ste/unapproved-word']);
  });

  test('a fence marker 4 columns deeper than its container is not a marker', () => {
    assert.deepEqual(rules(['```', '    ```', 'a; b', '```', 'We utilize it.']), ['5:ste/unapproved-word']);
    assert.deepEqual(rules(['Text', '    ```', 'We utilize it.']), ['3:ste/unapproved-word']);
  });

  test('the indented continuation of a footnote definition is prose', () => {
    assert.deepEqual(rules(['Text.[^1]', '', '[^1]: Note.', '', '    a; b']), ['5:ste/no-semicolon']);
    assert.deepEqual(rules(['[^1]: Note.', '', '        a; b']), []);
  });

  test('a name with an uppercase letter and fewer than three letters after it is not an entity', () => {
    assert.deepEqual(rules(['Read the Q&As; then stop.']), ['1:ste/no-semicolon']);
    assert.deepEqual(rules(['Use &Alpha; here.']), []);
  });

  test('a token that ends in punctuation is not an include', () => {
    assert.deepEqual(rules(['Install', '@opengsd/gsd-core;']), ['2:ste/no-semicolon']);
  });

  test('a list item stays open after a blockquote inside it', () => {
    const found5 = ['5:ste/unapproved-word'];
    assert.deepEqual(rules(['- Item.', '  > Note.', '', '    We utilize it.']), ['4:ste/unapproved-word']);
    assert.deepEqual(rules(['- Item.', '  - Sub.', '    > Note.', '', '      We utilize it.']), found5);
    assert.deepEqual(rules(['- Item.', '  > Note.', '  - Sub.', '', '      We utilize it.']), found5);
    assert.deepEqual(rules(['10. Step.', '    > Note.', '', '    We utilize it.']), ['4:ste/unapproved-word']);
  });

  test('the line directly after the front matter is checked', () => {
    assert.deepEqual(rules(['---', 'a: 1', '---', 'We utilize it.']), ['4:ste/unapproved-word']);
  });

  test('a fence opens after the markers of a list item, a blockquote and a footnote', () => {
    assert.deepEqual(rules(['- > ```', '  > a; b', '  > ```', 'We utilize it.']), ['4:ste/unapproved-word']);
    assert.deepEqual(rules(['[^1]: - ```', '      a; b', '      ```', 'We utilize it.']), ['4:ste/unapproved-word']);
  });

  test('a blockquote at the margin closes the list before it', () => {
    assert.deepEqual(rules(['- Item.', '', '> Quote.', '', '    a; b']), []);
  });

  test('a lazy line keeps the quote of its paragraph', () => {
    assert.deepEqual(rules(['> A', 'lazy', '>     We utilize it.']), ['3:ste/unapproved-word']);
  });

  test('a number after #, an autolink and an inline tag do not close a list item', () => {
    for (const line of ['#123', '<https://example.com> end.', '<b>bold</b> end.']) {
      assert.deepEqual(rules(['- Item.', '', '  Text', line, '', '    We utilize it.']), ['6:ste/unapproved-word'], line);
    }
  });

  test('a backtick after a backslash does not open a code span', () => {
    assert.deepEqual(rules(['Write \\` then a; b and `code`.']), ['1:ste/no-semicolon']);
  });

  test('a name in the diff that is not valid UTF-8 is a usage error', () => {
    const name = '"b/a\\377.md"';
    const diff = [`diff --git ${name} ${name}`, `+++ ${name}`, '@@ -0,0 +1 @@', '+x'].join('\n');
    assert.throws(() => parseDiffAddedLines(diff), { code: 2, message: /not valid UTF-8: a\uFFFD\.md/ });
  });

  test('a backtick after two backslashes opens a code span', () => {
    assert.deepEqual(rules(['Write \\\\`a; b` here, and we utilize it with `c`.']), ['1:ste/unapproved-word']);
  });

  // No file is made: on Windows a backslash in a name is a separator.
  test('a path from the diff keeps its backslashes', () => {
    for (const name of ['a\\b.md', '..\\..\\x.md']) {
      const quoted = `"b/${name.replace(/\\/g, '\\\\')}"`;
      const diff = [`diff --git ${quoted} ${quoted}`, `+++ ${quoted}`, '@@ -0,0 +1 @@', '+x'].join('\n');
      assert.deepEqual([...parseDiffAddedLines(diff).keys()], [name]);
      assert.deepEqual(lintMarkdownContent(name, 'We utilize it.\n').map((v) => v.file), [name]);
    }
  });
});

describe('lint-ste #7903: diff text and default mode', () => {
  test('+++ is a header only before the first hunk, and a quoted name is decoded', () => {
    const diff = [
      'diff --git a/a.md b/a.md',
      '--- a/a.md',
      '+++ b/a.md',
      '@@ -0,0 +1 @@',
      '+++ b/other.md',
      '@@ -5,0 +9 @@',
      '+x',
      'diff --git "a/q.md" "b/q.md"',
      '--- "a/q.md"',
      '+++ "b/q\\t\\"\\n\\303\\251 é.md"',
      '@@ -0,0 +2 @@',
      '+y',
    ].join('\n');
    assert.deepEqual(
      [...parseDiffAddedLines(diff)].map(([file, set]) => [file, [...set]]),
      [['a.md', [1, 9]], ['q\t"\né é.md', [2]]],
    );
  });

  test('a file that Git reads as binary is checked', (t) => {
    const root = makeRepo(t, { 'a.md': 'One.\n' }, ({ write }) => write({ 'a.md': 'We utilize it.\n\u0000\n' }));
    const res = runInRepo(root, ['--base', 'main']);
    assert.equal(res.exitCode, 1, res.stderr);
    assert.deepEqual(cliFindings(res), ['a.md:1:ste/unapproved-word']);
  });

  test('a symbolic link that becomes a file is checked', (t) => {
    const root = createTempDir('lint-ste-link-');
    t.after(() => cleanup(root));
    const git = (...args) => gitOrThrow(args, { cwd: root });
    fs.mkdirSync(path.join(root, 'commands', 'gsd'), { recursive: true });
    fs.writeFileSync(path.join(root, 'commands', 'gsd', 'ok.md'), 'Run the command.\n');
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@test.com');
    git('config', 'commit.gpgsign', 'false');
    git('add', '-A');
    // The link exists only in the index, as mode 120000, so no file system has to make one.
    fs.writeFileSync(path.join(root, 't.md'), 'commands/gsd/ok.md');
    const blob = git('hash-object', '-w', 't.md').trim();
    git('update-index', '--add', '--cacheinfo', `120000,${blob},t.md`);
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'work');
    fs.writeFileSync(path.join(root, 't.md'), 'We utilize it.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    const res = runInRepo(root, ['--base', 'main']);
    assert.equal(res.exitCode, 1, res.stderr);
    assert.deepEqual(cliFindings(res), ['t.md:1:ste/unapproved-word']);
  });

  test('a git diff that fails gives exit code 2', (t) => {
    const root = makeRepo(t, { 'a.md': 'One.\n' }, ({ git }) => git('checkout', '-q', '--orphan', 'unrelated'));
    const res = runInRepo(root, ['--base', 'main']);
    assert.equal(res.exitCode, 2, res.stdout);
    assert.match(res.stderr, /git diff against "main" failed/);
  });

  test('no command file in the default mode gives exit code 2 and names the folder', (t) => {
    const root = createTempDir('lint-ste-empty-');
    t.after(() => cleanup(root));
    const res = runInRepo(root);
    assert.equal(res.exitCode, 2, res.stdout);
    assert.match(res.stderr, /commands[\\/]gsd/);
  });

  test('--all with a root that does not exist gives exit code 2 and names the folder', (t) => {
    const parent = createTempDir('lint-ste-missing-');
    t.after(() => cleanup(parent));
    const root = path.join(parent, 'no-such-folder');
    const res = runInRepo(root, ['--all']);
    assert.equal(res.exitCode, 2, res.stdout);
    assert.ok(res.stderr.includes(root), res.stderr);
  });

  test('--all with no Markdown file gives exit code 2 and names the folder', (t) => {
    const root = createTempDir('lint-ste-empty-all-');
    t.after(() => cleanup(root));
    fs.writeFileSync(path.join(root, 'notes.txt'), 'We utilize it.\n');
    const res = runInRepo(root, ['--all']);
    assert.equal(res.exitCode, 2, res.stdout);
    assert.ok(res.stderr.includes(root), res.stderr);
  });

  test('--all with a Markdown file gives its findings', (t) => {
    const root = createTempDir('lint-ste-all-');
    t.after(() => cleanup(root));
    fs.writeFileSync(path.join(root, 'a.md'), 'We utilize it.\n');
    const res = runInRepo(root, ['--all']);
    assert.equal(res.exitCode, 1, res.stderr);
    assert.deepEqual(cliFindings(res), ['a.md:1:ste/unapproved-word']);
  });
});

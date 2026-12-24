'use strict';
// #7449: docs/ is exported as pages for docs.opengsd.net. Rows are those of the
// issue's test matrix; the behavior they pin is the script's public contract.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { convertPage, headingSlug, planExport } = require('../scripts/export-docs-site.cjs');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'export-docs-site.cjs');
const DOCS = path.join(ROOT, 'docs');
const CONFIG_PATH = path.join(ROOT, 'scripts', 'export-docs-site.config.json');
const QUADRANTS = ['tutorials', 'how-to', 'reference', 'explanation'];
const TOP_LEVEL = ['COMMANDS.md', 'CONFIGURATION.md', 'USER-GUIDE.md'];
const BLOB = 'https://github.com/open-gsd/gsd-core/blob/main/';
const EMPTY_CONFIG = { exclude: {}, redirects: {}, handWritten: ['core/introduction', 'core/quickstart'] };

const marker = (docPath) => `{/* Generated from docs/${docPath} in open-gsd/gsd-core. Edit it there. */}`;

/** The converted page without its frontmatter and marker. */
function bodyOf(content) {
  const at = content.indexOf('Edit it there. */}\n\n');
  assert.ok(at >= 0, `no generated marker in ${JSON.stringify(content)}`);
  return content.slice(at + 'Edit it there. */}\n\n'.length);
}

/** Convert a page that has a title and `markdown` below it. */
function convert(markdown, options = {}) {
  return convertPage(`# T\n\n${markdown}\n`, { docPath: 'how-to/p.md', ...options });
}

const body = (markdown, options) => bodyOf(convert(markdown, options).content);
const same = (markdown) => assert.equal(body(markdown), `${markdown}\n`);
const reasons = (violations) => violations.map((v) => v.reason);

/**
 * Tags left open, as MDX counts them in a page without code: a block tag alone
 * on its line pairs inside its quote or list, any other tag inside its paragraph.
 */
function unbalanced(page) {
  const found = [];
  const blocks = new Map();
  let inline = [];
  const step = (stack, [, closing, name, selfClosing]) => {
    if (selfClosing) return;
    if (!closing) stack.push(name);
    else if (stack.pop() !== name) found.push(`</${name}>`);
  };
  const endParagraph = () => {
    found.push(...inline.map((name) => `<${name}>`));
    inline = [];
  };
  for (const line of page.split('\n')) {
    const prefix = /^(?:> ?|[ \t]|[-*+] )*/.exec(line)[0];
    const rest = line.slice(prefix.length);
    const alone = /^<(\/?)(div)\b[^<>]*?(\/?)>$/.exec(rest);
    if (alone) {
      endParagraph();
      // A list marker and the indent of its item are the same container.
      const key = prefix.replace(/[-*+] /g, '  ');
      if (!blocks.has(key)) blocks.set(key, []);
      step(blocks.get(key), alone);
    } else if (!rest.trim()) endParagraph();
    else for (const tag of rest.matchAll(/<(\/?)([a-z]+)\b[^<>]*?(\/?)>/g)) step(inline, tag);
  }
  endParagraph();
  return [...found, ...[...blocks.values()].flat().map((name) => `<${name}>`)];
}

/** planExport over an in-memory tree. `repo` lists the other files and folders of the repository. */
function plan(pages, { index = '', config = {}, repo = {}, ...options } = {}) {
  return planExport({
    pages: Object.entries(pages).map(([docPath, text]) => ({ docPath, text })),
    irregular: [],
    index,
    config: { ...EMPTY_CONFIG, ...config },
    stat: (rel) => repo[rel] ?? (Object.hasOwn(pages, rel.replace(/^docs\//, '')) ? 'file' : null),
    ref: 'main',
    check: false,
    allowBrokenLinks: false,
    ...options,
  });
}

function fileOf(result, rel) {
  const found = result.files.find((f) => f.path === rel);
  assert.ok(found, `${rel} is not among ${result.files.map((f) => f.path).join(', ')}`);
  return found.content;
}

const pageBody = (result, route) => bodyOf(fileOf(result, `${route}.mdx`));
const json = (result, rel) => JSON.parse(fileOf(result, rel));

/** A temp directory removed when the test ends. */
function tempDir(t, prefix) {
  const dir = createTempDir(prefix);
  t.after(() => cleanup(dir));
  return dir;
}

function writeTree(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

/** A temp repository holding `docs/` and an empty site checkout. */
function tempRepo(t, docs) {
  const root = tempDir(t, 'gsd-export-');
  writeTree(path.join(root, 'docs'), docs);
  writeTree(path.join(root, 'site'), { 'docs.json': '{}\n' });
  return { docs: path.join(root, 'docs'), site: path.join(root, 'site') };
}

const run = (args) => requireExited(runNode([SCRIPT, ...args]), 'export-docs-site');
const exportTo = ({ docs, site }, ...extra) => run(['--docs', docs, '--out', site, ...extra]);

/** Every file under `dir` as site-relative POSIX path → text. */
function snapshot(dir) {
  const found = {};
  const walk = (abs) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const next = path.join(abs, entry.name);
      if (entry.isDirectory()) walk(next);
      else found[path.relative(dir, next).split(path.sep).join('/')] = fs.readFileSync(next, 'utf8');
    }
  };
  walk(dir);
  return found;
}

function candidates() {
  const found = [...TOP_LEVEL];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(DOCS, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (entry.name.endsWith('.md')) found.push(next);
    }
  };
  QUADRANTS.forEach(walk);
  return found;
}

const routeOf = (docPath) => ({
  'COMMANDS.md': 'core/reference/commands',
  'CONFIGURATION.md': 'core/reference/configuration',
  'USER-GUIDE.md': 'core/user-guide',
}[docPath] ?? `core/${docPath.slice(0, -'.md'.length)}`);

describe('the shipped docs', () => {
  test('exports the shipped docs as a site', (t) => {
    const site = tempDir(t, 'gsd-export-site-');
    writeTree(site, { 'docs.json': '{}\n' });

    const result = exportTo({ docs: DOCS, site });

    assert.equal(result.exitCode, 0, result.stderr);
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const expected = candidates().filter((p) => !Object.hasOwn(config.exclude, p)).map((p) => `${routeOf(p)}.mdx`);
    const written = Object.keys(snapshot(site)).filter((p) => p.endsWith('.mdx'));
    assert.deepEqual(written.sort(), expected.sort());

    const menu = JSON.parse(fs.readFileSync(path.join(site, 'core', 'navigation.json'), 'utf8'));
    assert.deepEqual(menu.map((g) => g.group), ['Get started', 'Tutorials', 'How-to guides', 'Reference', 'Explanation']);
    assert.deepEqual(menu[0].pages, ['core/introduction', 'core/quickstart', 'core/user-guide']);
    const redirects = JSON.parse(fs.readFileSync(path.join(site, 'core', 'redirects.json'), 'utf8'));
    assert.equal(redirects.length, Object.keys(config.redirects).length);

    const registry = require('../gsd-core/bin/lib/capability-registry.cjs');
    const declared = Object.values(registry.capabilities).map((c) => c.reviewer?.modelConfigKey).filter(Boolean);
    const page = fs.readFileSync(path.join(site, 'core', 'reference', 'configuration.mdx'), 'utf8');
    // The page lists the keys in more than one table: each must be complete on its own.
    const tables = page.split(/(?:\r?\n(?!\|))+/).map((block) => block.split(/\r?\n/)
      .filter((line) => /^\| `review\.models\.[^`<]+` \|/.test(line))).filter((table) => table.length > 0);
    assert.ok(tables.length > 1, `tables found: ${tables.length}`);
    for (const table of tables) assert.deepEqual(table.map((line) => line.split('`')[1]).sort(), [...declared].sort());
    const rows = tables.flat();
    const examples = rows.flatMap((line) => [...line.matchAll(/e\.g\. `"([^"]*)"`/g)].map((m) => m[1]));
    assert.ok(examples.length > 0);
    assert.deepEqual(examples.filter((value) => /\s/.test(value)), []);
  });

  test('the shipped docs are exportable', () => {
    const result = run(['--check', '--json']);

    assert.deepEqual(JSON.parse(result.stdout).violations, []);
    assert.equal(result.exitCode, 0, result.stderr);
  });

  test('redirects are sound', () => {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const routes = new Set(candidates().filter((p) => !Object.hasOwn(config.exclude, p)).map(routeOf));

    assert.equal(Object.keys(config.redirects).length, 19);
    // The old code review guide told readers how to run a review: the command reference does.
    assert.equal(config.redirects['/core/guides/code-review'], 'COMMANDS.md');
    for (const [source, docPath] of Object.entries(config.redirects)) {
      assert.match(source, /^\/core\/[a-z0-9/-]+$/);
      assert.ok(!routes.has(source.slice(1)), `${source} is an exported page`);
      assert.ok(!config.handWritten.includes(source.slice(1)), `${source} is hand-written`);
      assert.ok(routes.has(routeOf(docPath)), `${source} goes to ${docPath}, which is not exported`);
    }
  });
});

describe('page head', () => {
  test('title comes from the H1', () => {
    const result = convertPage('# Use `gsd <x>` "now" with <phase> and *care*\n\nText.\n', { docPath: 'how-to/p.md' });

    assert.equal(result.title, 'Use gsd <x> "now" with <phase> and care');
    assert.equal(
      result.content,
      `---\ntitle: ${JSON.stringify(result.title)}\n---\n\n${marker('how-to/p.md')}\n\nText.\n`,
    );
  });

  test('description comes from the index line', () => {
    const result = plan(
      { 'how-to/a.md': '# A\n', 'how-to/b.md': '# B\n' },
      { index: '- [A](how-to/a.md) — run `x` with the [guide](how-to/b.md), **now**\n- [B](how-to/b.md)\n' },
    );

    assert.equal(
      fileOf(result, 'core/how-to/a.mdx'),
      `---\ntitle: "A"\ndescription: "run x with the guide, now"\n---\n\n${marker('how-to/a.md')}\n`,
    );
    assert.equal(fileOf(result, 'core/how-to/b.mdx'), `---\ntitle: "B"\n---\n\n${marker('how-to/b.md')}\n`);
  });
});

describe('MDX safety', () => {
  test('angle brackets', () => {
    assert.equal(
      body('a <5 b <phase> c </content> d<br>e <https://x.test/a>'),
      'a &lt;5 b &lt;phase> c &lt;/content> d<br />e [https://x.test/a](https://x.test/a)\n',
    );
    assert.equal(body('a <b> b'), 'a &lt;b> b\n');
  });

  test('braces', () => {
    assert.equal(body('{x} \\{y} `{z}`'), '\\{x\\} \\{y\\} `{z}`\n');
  });

  test('comments', () => {
    assert.equal(body('a <!-- one --> b'), 'a  b\n');
    assert.equal(body('<!-- two\n\nlines -->\nafter'), 'after\n');
    same('```md\n<!-- kept -->\n```');
    same('`<!-- kept -->`');
    assert.equal(body('open <!-- never closed\n\nstill here'), 'open &lt;!-- never closed\n\nstill here\n');
  });

  test('module keywords', () => {
    assert.equal(body('import a\n\nexport b'), '&#105;mport a\n\n&#101;xport b\n');
    same('exports stay');
    same('the import stays');
    same('```js\nimport x from "y";\n```');
  });

  test('code is untouched', () => {
    for (const markdown of [
      '```sh\necho {a} <b> <!-- c -->\n```',
      '~~~\n{a}\n```\n~~~',
      '````md\n```\n{a}\n```\n````',
      '- item\n\n  ```\n  {a} <b>\n  ```',
      '> quote\n>\n> ```\n> {a} <b>\n> ```',
      '~~~ a`b\n{a}\n~~~',
      '`{a}` and ``<b> ` {c}`` and ```<d>```',
      // A fence at column 0 right after a list item is outside the item.
      '1. Run:\n```bash\necho {x} <y>\n```',
      '- a\n```\n{a}\n```',
      '* a\n~~~\n<b> {a}\n~~~',
    ]) same(markdown);
  });

  test('conversion properties', () => {
    fc.assert(fc.property(fc.string({ unit: 'grapheme' }), (text) => {
      const code = text.replace(/[\r\uE000]/g, '').split('\n').map((line) => `x${line}`).join('\n');
      same(`\`\`\`\n${code}\n\`\`\``);
    }));
    const pieces = fc.constantFrom('a', ' ', '\n', '\n\n', '`', '{', '}', '<', '>', '<!--', '-->', '<br>', '</p>', '[', '](', ')', '# ', '> ', '- ', '```', '\\', 'import ');
    fc.assert(fc.property(fc.array(pieces, { maxLength: 40 }), (parts) => {
      assert.equal(typeof convertPage(parts.join(''), { docPath: 'how-to/p.md' }).content, 'string');
    }));
    const prose = fc.array(
      fc.constantFrom('a', ' ', '\n', '\n\n', '{', '}', '<', '>', '!', '-', '/', 'p', 'br', '<b>', '</b>', '<div>', '</div>', '> ', '- '),
      { maxLength: 30 },
    );
    fc.assert(fc.property(prose, (parts) => {
      const result = convert(`w${parts.join('')}`);
      // A page with a violation is not written.
      fc.pre(result.violations.length === 0);
      // Heading ids are the one thing the export itself writes in braces.
      const out = bodyOf(result.content).replace(/^(.*## .*) \{#[^{}]*\}$/gm, '$1');
      assert.doesNotMatch(out.replace(/\\[{}]/g, ''), /[{}]/);
      assert.doesNotMatch(out.replace(/<\/?(?:a|b|br|div|p)(?![\w-])[^<>]*>/g, ''), /</);
      assert.deepEqual(unbalanced(out), [], out);
    }));
  });

  test('alerts', () => {
    for (const [kind, tag] of [['NOTE', 'Note'], ['TIP', 'Tip'], ['IMPORTANT', 'Info'], ['WARNING', 'Warning'], ['CAUTION', 'Danger']]) {
      assert.equal(body(`> [!${kind}]\n> Read {this}.`), `<${tag}>\n\nRead \\{this\\}.\n\n</${tag}>\n`);
    }
    same('> [!OTHER]\n> text');
    same('> plain quote');
    assert.equal(
      body('> [!NOTE]\n> - one\n>\n> ```\n> {a}\n> ```\n\nafter'),
      '<Note>\n\n- one\n\n```\n{a}\n```\n\n</Note>\n\nafter\n',
    );
  });
});

describe('headings', () => {
  test('heading ids', () => {
    for (const [text, id] of [
      ['Hello, World!', 'hello-world'],
      ['`/gsd-plan <phase>`', 'gsd-plan-phase'],
      ['🚀 Start here', '-start-here'],
      ['Überblick & résumé', 'überblick--résumé'],
      ['One — two', 'one--two'],
      ['See [the *guide*](a.md) now', 'see-the-guide-now'],
      ['snake_case and _emphasis_', 'snake_case-and-emphasis'],
    ]) assert.equal(headingSlug(text), id, text);

    assert.equal(
      body('## Same\n\n## Same\n\n### `<x>` ##'),
      '## Same {#same}\n\n## Same {#same-1}\n\n### `<x>` {#x}\n',
    );
  });
});

describe('links', () => {
  const PAGES = {
    'how-to/a.md': '# A\n\n## Here\n\nLINKS\n',
    'how-to/b.md': '# B\n\n## Part two\n',
    'reference/r.md': '# R\n',
    'how-to/hidden.md': '# H\n',
  };
  const linked = (markdown, options = {}) => {
    const result = plan(
      { ...PAGES, 'how-to/a.md': `# A\n\n## Here\n\n${markdown}\n` },
      { config: { exclude: { 'how-to/hidden.md': 'contributor' } }, repo: { 'README.md': 'file', scripts: 'dir', 'docs/x (1).md': 'file', 'docs/adr/1.md': 'file', 'docs/i.png': 'file' }, ...options },
    );
    return { result, out: result.violations.length > 0 && !options.allowBrokenLinks ? null : pageBody(result, 'core/how-to/a').replace('## Here {#here}\n\n', '') };
  };

  test('links', () => {
    for (const [from, to] of [
      ['[b](b.md)', '[b](/core/how-to/b)'],
      ['[r](../reference/r.md "The {R}")', '[r](/core/reference/r "The \\{R\\}")'],
      ['[b](b.md#part-two)', '[b](/core/how-to/b#part-two)'],
      ['[s](#here)', '[s](#here)'],
      ['[h](hidden.md)', `[h](${BLOB}docs/how-to/hidden.md)`],
      ['[a](../adr/1.md#x)', `[a](${BLOB}docs/adr/1.md#x)`],
      ['[root](../../README.md)', `[root](${BLOB}README.md)`],
      ['[d](../../scripts/)', '[d](https://github.com/open-gsd/gsd-core/tree/main/scripts)'],
      ['[p](<../x (1).md>)', `[p](${BLOB}docs/x%20%281%29.md)`],
      ['![i](../i.png)', '![i](https://github.com/open-gsd/gsd-core/raw/main/docs/i.png)'],
      ['[m](mailto:a@b.test) [w](https://x.test/a.md)', '[m](mailto:a@b.test) [w](https://x.test/a.md)'],
      ['`[c](nowhere.md)`', '`[c](nowhere.md)`'],
      ['<a href="b.md">b</a>', '<a href="/core/how-to/b">b</a>'],
      ['[ref][1]\n\n[1]: b.md', '[ref][1]\n\n[1]: /core/how-to/b'],
    ]) assert.equal(linked(from).out, `${to}\n`, from);
  });

  test('dead links', () => {
    const { result } = linked('[f](nope.md)\n\n[g](b.md#nope) [s](#nope)');

    assert.deepEqual(
      result.violations.map(({ reason, file, line }) => ({ reason, file, line })),
      [
        { reason: 'link_target_missing', file: 'docs/how-to/a.md', line: 5 },
        { reason: 'link_anchor_missing', file: 'docs/how-to/a.md', line: 7 },
        { reason: 'link_anchor_missing', file: 'docs/how-to/a.md', line: 7 },
      ],
    );
  });

  test('broken links in write mode', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n\n[f](nope.md) [g](b.md#nope) [s](#nope)\n', 'how-to/b.md': '# B\n' });

    const refused = exportTo(repo);
    assert.equal(refused.exitCode, 1, refused.stderr);
    assert.deepEqual(Object.keys(snapshot(repo.site)), ['docs.json']);

    const allowed = exportTo(repo, '--allow-broken-links');
    assert.equal(allowed.exitCode, 0, allowed.stderr);
    assert.equal(bodyOf(snapshot(repo.site)['core/how-to/a.mdx']), 'f [g](/core/how-to/b) s\n');
  });
});

describe('one reading for GitHub and MDX', () => {
  /** Name, Markdown below the title, the written body (null: not written), violations. */
  const ROWS = [
    ['a block tag sharing its line', '<details><summary>S</summary>\n\nbody\n\n</details>', '<details>\n\n<summary>S</summary>\n\nbody\n\n</details>', []],
    ['an inline tag across paragraphs', '<b>a\n\nb</b>', '&lt;b>a\n\nb&lt;/b>', []],
    ['a block tag in mid-line', 'text <details>', 'text &lt;details>', []],
    ['a tag crossing emphasis', '*<b>a*</b>', '*&lt;b>a*&lt;/b>', []],
    ['a fence after a list item', '1. Run:\n```bash\necho {x} <y>\n```\nThen {z}.', '1. Run:\n```bash\necho {x} <y>\n```\nThen \\{z\\}.', []],
    ['setext headings, a rule and a table', 'Sub `x`\n---\n\nbody\n\n---\n\n| a |\n|---|\n| b |', '## Sub `x` {#sub-x}\n\nbody\n\n---\n\n| a |\n|---|\n| b |', []],
    ['braces in a bare address', 'See https://x.test/a_{b} now.', 'See https://x.test/a_%7Bb%7D now.', []],
    ['a space in an address', '[a](<b c.md>)', '[a](b%20c.md)', []],
    ['braces in an address', '[x](https://a.example/{y})', '[x](https://a.example/%7By%7D)', []],
    ['a definition with no title as its tail', '[x]: https://a.example {alert(1)}', '[x]\\: https://a.example \\{alert(1)\\}', []],
    ['a title', '[x](https://a.example "t {y} <z")', '[x](https://a.example "t \\{y\\} &lt;z")', []],
    ['a code span over two lines', '`x\n{y}` end', '`x {y}` end', []],
    ['a comment between backticks', '`{a}`<!-- c -->` y', '`{a}`&#96; y', []],
    ['a pipe inside a span in a table', '| a | b |\n|---|---|\n| `x | {a} y` |', '| a | b |\n|---|---|\n| &#96;x | \\{a\\} y&#96; |', []],
    ['a setext underline ending a span', 'a `x\n---\n{b}` c', '## a &#96;x {#a-x}\n\\{b\\}&#96; c', []],
    ['a thematic break ending a span', 'a `x\n***\n{b}` c', 'a &#96;x\n***\n\\{b\\}&#96; c', []],
    ['a list from 2 after a paragraph', 'text\n2. a {b}', 'text\n2. a \\{b\\}', []],
    ['a closing marker a laxer reader would see', '~~~\n      ~~~\n{a}\n~~~', '~~~~\n      ~~~\n{a}\n~~~~', []],
    ['a lone carriage return', '`a\r---\r{b}` c', '## &#96;a {#a}\n\\{b\\}&#96; c', []],
    ['a line separator', 'a\u2028b', null, ['line_separator']],
    ['a javascript link', '[x](javascript:alert(1))', 'x', ['unsafe_url']],
    ['an encoded scheme', '[x](java&#115;cript:alert(1))', 'x', ['unsafe_url']],
    ['a javascript href', '<a href="javascript:alert(1)">y</a>', '<a>y</a>', ['unsafe_url']],
    ['attributes that run or cover', '<img src="https://a.test/x.png" onerror="z" style="a">', '<img src="https://a.test/x.png" />', ['unsafe_attribute', 'unsafe_attribute']],
    ['a protocol-relative address', '[h](//a.test/x)', '[h](//a.test/x)', []],
    ['a comment between a bracket and a parenthesis', '[a]<!-- c -->(javascript:x)', '[a]\\(javascript:x)', []],
    ['a long line', `a ${'b'.repeat(20001)}`, null, ['text_too_long']],
    ['a long paragraph', `${'b '.repeat(6000)}\n${'b '.repeat(6000)}`, null, ['text_too_long']],
    // Found by fuzzing the output against the MDX parser.
    ['a backtick after a bare address', 'https://x.test/`\n</p>', 'https://x.test/&#96;\n\n&lt;/p>', []],
    ['an unclosed fence inside an item', '- \n    ~~~\n  <https://a.test/`\n</p>', '-\n    ~~~\n  <https://a.test/`\n    ~~~\n\n&lt;/p>', []],
    ['a footnote holding a block tag', '[^1]: <summary>\n[x]\n10) </summary>', '[^1]: <summary> [x] 10) </summary>', []],
    ['a footnote line inside a paragraph', '~~<em>\n    [^1]: </em>', '~~<em>\n\\[^1]: </em>', []],
    ['nested markers under a paragraph', 'text\n- - a </p>', 'text\n\n- - a &lt;/p>', []],
    ['a number after a definition', '[x]: https://a.test\n2. {a}', '[x]: https://a.test\n2\\. \\{a\\}', []],
    ['tags closing on a lazy line', '- <b>\n</b>', '- <b> </b>', []],
  ];

  for (const [name, markdown, expected, violations] of ROWS) {
    test(name, () => {
      const result = convert(markdown);
      assert.deepEqual(reasons(result.violations), violations);
      if (expected !== null) assert.equal(bodyOf(result.content), `${expected}\n`);
    });
  }

  test('a setext H1 is the title', () => {
    const result = convertPage('Setext *title*\n===\n\ntext\n', { docPath: 'how-to/p.md' });
    assert.equal(result.title, 'Setext title');
    assert.equal(bodyOf(result.content), 'text\n');
    assert.deepEqual(result.anchors, ['setext-title']);
    assert.deepEqual(reasons(convert('Again\n===').violations), ['title_duplicate']);
  });

  test('only anchors outside code count', () => {
    const result = convert('```\n<a id="zz"></a>\n```\n\n`<a id="yy">` <a id="ok"></a>');
    assert.deepEqual(result.anchors.sort(), ['ok', 't']);
  });

  test('a module keyword left first by a dropped link', () => {
    assert.equal(body('[](x)export const a = 1', { resolveLink: () => null }), '&#101;xport const a = 1\n');
  });

  test('a link to a page title is a link to the page', () => {
    const result = plan({ 'how-to/a.md': '# Alpha\n\n[self](#alpha) [b](b.md#beta)\n', 'how-to/b.md': '# Beta\n' });
    assert.deepEqual(result.violations, []);
    assert.equal(pageBody(result, 'core/how-to/a'), '[self](/core/how-to/a) [b](/core/how-to/b)\n');
  });

  test('dead reference links become text', () => {
    const result = plan({ 'how-to/a.md': '# A\n\n[x][1] [1][] [1] [y](nope.md)\n\n[1]: nope.md\n' }, { allowBrokenLinks: true });
    assert.equal(pageBody(result, 'core/how-to/a'), 'x 1 1 y\n');
  });

  test('a page path with other characters is refused', () => {
    assert.deepEqual(reasons(plan({ 'how-to/a {b}.md': '# A\n' }).violations), ['unsafe_path']);
  });

  test('a long index line is refused', () => {
    assert.deepEqual(reasons(plan({}, { index: `- [a](${'b'.repeat(20001)}\n` }).violations), ['text_too_long']);
  });

  test('two pages for one address', () => {
    const result = plan({ 'how-to/a.md': '# A\n' }, { config: { handWritten: ['core/how-to/a'] } });
    assert.deepEqual(reasons(result.violations), ['route_collision']);
  });

  test('links to unexported files follow --ref', () => {
    const result = plan({ 'how-to/a.md': '# A\n\n[r](../../README.md)\n' }, { repo: { 'README.md': 'file' }, ref: 'v1.2.3' });
    assert.equal(pageBody(result, 'core/how-to/a'), '[r](https://github.com/open-gsd/gsd-core/blob/v1.2.3/README.md)\n');
  });
});

describe('page shape and configuration', () => {
  test('page shape', () => {
    const shape = (source) => reasons(convertPage(source, { docPath: 'how-to/p.md' }).violations);
    assert.deepEqual(shape('# T\n\n```\nopen\n'), ['fence_unclosed']);
    assert.deepEqual(shape('text\n'), ['title_missing']);
    assert.deepEqual(shape('# T\n\n# U\n'), ['title_duplicate']);
    assert.deepEqual(shape('# T\n\n```\n# not a title\n```\n'), []);
    assert.deepEqual(shape('# T\n\ntext\n\n    indented code\n'), ['indented_code']);
    assert.deepEqual(shape('# T\n\n- item\n\n    more of the item\n'), []);
  });

  test('config entries', () => {
    const pages = { 'how-to/a.md': '# A\n' };
    const config = { exclude: { 'how-to/gone.md': 'x' }, redirects: { '/core/old': 'how-to/absent.md', '/core/kept': 'how-to/a.md' } };

    assert.deepEqual(reasons(plan(pages, { config, check: true }).violations), ['config_entry_stale', 'config_entry_stale']);
    const written = plan(pages, { config });
    assert.deepEqual(written.violations, []);
    assert.deepEqual(json(written, 'core/redirects.json'), [{ source: '/core/kept', destination: '/core/how-to/a' }]);
  });

  test('unlisted page', () => {
    const result = plan(
      { 'how-to/a.md': '# A\n', 'how-to/m.md': '# M\n', 'how-to/z.md': '# Z\n', 'USER-GUIDE.md': '# U\n' },
      { index: '- [Z](how-to/z.md) — z\n- [M](how-to/m.md) — m\n' },
    );

    assert.deepEqual(json(result, 'core/navigation.json'), [
      { group: 'Get started', pages: ['core/introduction', 'core/quickstart', 'core/user-guide'] },
      { group: 'How-to guides', pages: ['core/how-to/z', 'core/how-to/m', 'core/how-to/a'] },
    ]);
  });

  test('line endings and empty input', () => {
    const lf = '# T\n\n```\na\n```\n\ntext\n';
    const options = { docPath: 'how-to/p.md' };
    assert.equal(convertPage(lf.replace(/\n/g, '\r\n'), options).content, convertPage(lf, options).content);
    assert.equal(convertPage(lf.slice(0, -1), options).content, convertPage(lf, options).content);
    assert.deepEqual(reasons(convertPage('', options).violations), ['title_missing']);
  });
});

describe('the command', () => {
  test('symlink', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n' });
    writeTree(path.dirname(repo.docs), { 'secret.md': '# S\n\nSECRET-CONTENT\n' });
    try {
      fs.symlinkSync(path.join(path.dirname(repo.docs), 'secret.md'), path.join(repo.docs, 'how-to', 's.md'), 'file');
    } catch (error) {
      t.skip(`symlinks cannot be made here: ${error.code}`);
      return;
    }

    const result = run(['--docs', repo.docs, '--check', '--json']);
    assert.ok(reasons(JSON.parse(result.stdout).violations).includes('not_regular_file'));
    const written = exportTo(repo);
    assert.equal(written.exitCode, 1, written.stderr);
    assert.deepEqual(Object.keys(snapshot(repo.site)), ['docs.json']);
  });

  test('a symlinked docs folder or target folder', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n' });
    const linkedDocs = path.join(path.dirname(repo.docs), 'linked');
    const elsewhere = tempDir(t, 'gsd-export-elsewhere-');
    try {
      fs.symlinkSync(repo.docs, linkedDocs, 'dir');
      fs.symlinkSync(elsewhere, path.join(repo.site, 'core'), 'dir');
    } catch (error) {
      t.skip(`symlinks cannot be made here: ${error.code}`);
      return;
    }

    assert.equal(run(['--docs', linkedDocs, '--out', repo.site]).exitCode, 64);
    const written = exportTo(repo);
    assert.equal(written.exitCode, 1, written.stderr);
    assert.match(written.stderr, /target_not_generated/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });

  test('re-export', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n', 'how-to/old.md': '# Old\n' });
    writeTree(repo.site, { 'core/introduction.mdx': 'hand-written\n', 'core/how-to/mine.mdx': 'mine\n' });

    assert.equal(exportTo(repo).exitCode, 0);
    const first = snapshot(repo.site);
    assert.equal(exportTo(repo).exitCode, 0);
    assert.deepEqual(snapshot(repo.site), first);

    fs.renameSync(path.join(repo.docs, 'how-to', 'old.md'), path.join(repo.docs, 'how-to', 'new.md'));
    assert.equal(exportTo(repo).exitCode, 0);
    assert.deepEqual(Object.keys(snapshot(repo.site)).sort(), [
      'core/how-to/a.mdx', 'core/how-to/mine.mdx', 'core/how-to/new.mdx', 'core/introduction.mdx',
      'core/navigation.json', 'core/redirects.json', 'docs.json',
    ]);
    assert.equal(snapshot(repo.site)['core/introduction.mdx'], 'hand-written\n');
  });

  test('a hand-made file at an exported address is not overwritten', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n' });
    writeTree(repo.site, { 'core/how-to/a.mdx': 'mine\n' });

    const result = exportTo(repo);

    assert.equal(result.exitCode, 1, result.stderr);
    assert.equal(snapshot(repo.site)['core/how-to/a.mdx'], 'mine\n');
    assert.ok(!Object.hasOwn(snapshot(repo.site), 'core/navigation.json'));
  });

  test('usage errors', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n' });
    const notASite = tempDir(t, 'gsd-export-empty-');
    for (const args of [
      ['--docs', repo.docs, '--out', notASite],
      ['--out', repo.site],
      ['--docs', path.join(repo.docs, 'absent'), '--out', repo.site],
      ['--docs', repo.docs, '--out', repo.site, '--force'],
      ['--check', '--out', repo.site],
      [],
    ]) assert.equal(run(args).exitCode, 64, args.join(' '));
    assert.deepEqual(fs.readdirSync(notASite), []);
    assert.deepEqual(Object.keys(snapshot(repo.site)), ['docs.json']);
  });
});

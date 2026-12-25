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
const { convertPage, headingSlug, planExport, readDocs, statIn } = require('../scripts/export-docs-site.cjs');
const { unified } = require('unified');
const remarkParse = require('remark-parse').default;
const remarkGfm = require('remark-gfm').default;
const remarkMdx = require('remark-mdx').default;
const remarkMath = require('remark-math').default;

/** How GitHub reads a source page, and how the site reads a written one. */
const github = unified().use(remarkParse).use(remarkGfm);
const site = unified().use(remarkParse).use(remarkMdx).use(remarkGfm).use(remarkMath);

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

const nodesOf = (node) => [node, ...(node.children ?? []).flatMap(nodesOf)];

/** A written body as the site reads it. The heading ids are the site's own syntax. */
const parsedBySite = (out) => nodesOf(site.parse(out.replace(/^(#{1,6} .*?) \{#[^{}\n]*\}$/gm, '$1')));

/** The other form the site may parse: a heading with an id as an element around a line of its text. */
const rewrittenBySite = (out) => nodesOf(site.parse(out.replace(/^(#{1,6}) (.*) \{#([^{}\n]*)\}$/gm,
  (_, marks, text, id) => `<h${marks.length} id="${id}">\n${text}\n</h${marks.length}>`)));

/**
 * The words, code and number of links of a page, from its source or as written.
 * Left out: comments, the alert markers, and the tags of elements.
 */
function contentOf(tree) {
  const words = [];
  const code = [];
  let links = 0;
  const textOf = (node) => {
    if (node.type === 'text') return node.value.replace(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/, '');
    if (node.type === 'inlineCode') return node.value;
    if (node.type === 'html') {
      return node.value.replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/?(a|b|br|code|details|div|em|hr|i|img|input|kbd|li|ol|p|picture|source|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|ul|wbr)(?![\w-])[^>]*>/gi, ' ');
    }
    const inner = (node.children ?? []).map(textOf).join(node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell' ? '' : ' ');
    return node.type.startsWith('mdxJsx') || node.type === 'break' ? ` ${inner} ` : inner;
  };
  for (const node of nodesOf(tree)) {
    if (node.type === 'code') code.push(node.value);
    if (node.type === 'inlineCode') code.push(node.value.replace(/\n/g, ' '));
    if (['link', 'image', 'linkReference', 'imageReference'].includes(node.type)) links++;
  }
  words.push(...(textOf(tree).match(/[\p{L}\p{N}]+/gu) ?? []));
  return { words, code, links };
}

/** What could run on the site, in a written body. */
const liveNodes = (out) => parsedBySite(out)
  .filter((node) => /Expression$|^mdxjsEsm$|^math$|^inlineMath$/.test(node.type))
  .map((node) => node.type);

/** The text, code and link addresses a reader gets, whatever the spelling. */
function reading(nodes) {
  const of = (...types) => nodes.filter((node) => types.includes(node.type));
  return {
    text: of('text').map((node) => node.value).join('').replace(/\s+/g, ''),
    code: of('code', 'inlineCode').map((node) => node.value),
    links: of('link', 'image').map((node) => node.url),
  };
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

/**
 * The plan for all of docs/, made once and in this process: it is seconds of
 * computing, and a spawn is stopped after a fixed time however busy the machine is (#7486).
 */
let shippedPlan;
const shipped = () => (shippedPlan ??= planExport({
  ...readDocs(DOCS),
  config: JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')),
  stat: statIn(DOCS),
  ref: 'main',
  check: true,
  allowBrokenLinks: false,
}));

describe('the shipped docs', () => {
  test('exports the shipped docs as a site', () => {
    const result = shipped();

    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const expected = candidates().filter((p) => !Object.hasOwn(config.exclude, p)).map((p) => `${routeOf(p)}.mdx`);
    const planned = result.files.map((f) => f.path).filter((p) => p.endsWith('.mdx'));
    assert.deepEqual(planned.sort(), expected.sort());

    const menu = json(result, 'core/navigation.json');
    assert.deepEqual(menu.map((g) => g.group), ['Get started', 'Tutorials', 'How-to guides', 'Reference', 'Explanation']);
    assert.deepEqual(menu[0].pages, ['core/introduction', 'core/quickstart', 'core/user-guide']);
    assert.equal(json(result, 'core/redirects.json').length, Object.keys(config.redirects).length);

    // No page loses or gains text, code or a link on the way.
    for (const docPath of candidates().filter((p) => !Object.hasOwn(config.exclude, p))) {
      const source = github.parse(fs.readFileSync(path.join(DOCS, docPath), 'utf8'));
      // The H1 is the page's title, not a part of its body.
      const title = source.children.findIndex((node) => node.type === 'heading' && node.depth === 1);
      source.children.splice(title, 1);
      const written = pageBody(result, routeOf(docPath))
        .replace(/^(#{1,6} .*?) \{#[^{}\n]*\}$/gm, '$1');
      assert.deepEqual(contentOf(unified().use(remarkParse).use(remarkMdx).use(remarkGfm).use(remarkMath).parse(written)), contentOf(source), docPath);
    }

    const registry = require('../gsd-core/bin/lib/capability-registry.cjs');
    const declared = Object.values(registry.capabilities).map((c) => c.reviewer?.modelConfigKey).filter(Boolean);
    const page = fileOf(result, 'core/reference/configuration.mdx');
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
    assert.deepEqual(shipped().violations, []);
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
      'a \\<5 b \\<phase> c \\</content> d<br />e [https://x.test/a](https://x.test/a)\n',
    );
    assert.equal(body('a <b> b'), 'a \\<b> b\n');
  });

  test('braces', () => {
    assert.equal(body('{x} \\{y} `{z}`'), '\\{x} \\{y} `{z}`\n');
  });

  test('comments', () => {
    assert.equal(body('a <!-- one --> b'), 'a  b\n');
    assert.equal(body('<!-- two\n\nlines -->\nafter'), 'after\n');
    same('```md\n<!-- kept -->\n```');
    same('`<!-- kept -->`');
    assert.equal(body('open <!-- never closed\n\nstill here'), 'open \\<!-- never closed\n\nstill here\n');
  });

  test('module keywords', () => {
    assert.equal(body('import a\n\nexport b'), '&#x69;mport a\n\n&#x65;xport b\n');
    same('exports stay');
    same('the import stays');
    same('```js\nimport x from "y";\n```');
  });

  test('code is untouched', () => {
    same('```sh\necho {a} <b> <!-- c -->\n```');
    // Markers may change; what the code holds may not.
    for (const markdown of [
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
      '```\n      ~~~\n\t{a}  \n\n\n<b>\n```',
      '    indented {a}',
    ]) {
      const written = parsedBySite(body(markdown));
      assert.deepEqual(reading(written).code, reading(nodesOf(github.parse(markdown))).code, markdown);
    }
  });

  test('conversion properties', () => {
    fc.assert(fc.property(fc.string({ unit: 'grapheme' }), (text) => {
      const code = text.replace(/[\r\uE000]/g, '').split('\n').map((line) => `x${line}`).join('\n');
      same(`\`\`\`\n${code}\n\`\`\``);
    }));
    const pieces = fc.constantFrom(
      'a', ' ', '\n', '\n\n', '`', '{', '}', '<', '>', '<!--', '-->', '<br>', '<b>', '</b>', '<div>', '</div>', '</p>',
      '[', '](', ')', '# ', '> ', '- ', '```', '\\', 'import ', 'export ', '$', '$$', '[^', ']: ', '!', 'https://x.test/',
    );
    fc.assert(fc.property(fc.array(pieces, { maxLength: 40 }), (parts) => {
      const result = convert(`w${parts.join('')}`);
      // A page with a violation is not written.
      fc.pre(result.violations.length === 0);
      assert.deepEqual(liveNodes(bodyOf(result.content)), [], result.content);
    }));
  });

  test('a reader gets the same text, code and links from the source and the page', () => {
    const word = fc.constantFrom('a', 'b {x}', '<c>', 'd $5', 'e|f', '#', 'import', '1. g', '!', '*', '_', '[h]', '&', '\\');
    const escaped = word.map((w) => w.replace(/[!-/:-@[-`{-~]/g, '\\$&'));
    const inline = fc.oneof(
      escaped,
      escaped.map((w) => `**${w}**`),
      word.map((w) => `\`${w}\``),
      escaped.map((w) => `[${w}](https://x.test/p)`),
    );
    const run = fc.array(inline, { minLength: 1, maxLength: 4 }).map((parts) => parts.join(' '));
    const block = fc.oneof(
      run,
      run.map((r) => `## ${r}`),
      run.map((r) => `- ${r}`),
      run.map((r) => `> ${r}`),
      run.map((r) => `\`\`\`\n${r}\n\`\`\``),
    );
    fc.assert(fc.property(fc.array(block, { minLength: 1, maxLength: 5 }), (blocks) => {
      const markdown = blocks.join('\n\n');
      const result = convert(markdown);
      assert.deepEqual(result.violations, [], markdown);
      assert.deepEqual(reading(parsedBySite(bodyOf(result.content))), reading(nodesOf(github.parse(markdown))), markdown);
    }));
  });

  test('a page that would fail the proof is refused', () => {
    // The caller's address and path are the two things written as they are.
    for (const options of [{ resolveLink: () => 'javascript:alert(1)' }, { docPath: 'a*/{alert(1)}.md' }]) {
      assert.deepEqual(reasons(convert('[x](y)', options).violations), ['unsafe_output'], JSON.stringify(options));
    }
  });

  test('a page that holds an MDX tag is refused', () => {
    // #7482: the site rewrites such a page in a second way, whatever the tag stands in.
    const violation = (line) => [{
      reason: 'unsafe_output', target: 'an MDX tag, for which the site has a second rewrite', ...(line && { line }), file: 'docs/how-to/p.md',
    }];
    for (const markdown of [
      'a\n\nthe \\<MDX> tag', 'a\n\nthe `<MDX>` tag', 'a\n\n`</MDX>`', 'a\n\n`<MDX a="b">`', 'a\n\n`<MDXProvider>`', '```\na\n<MDX>\n```',
    ]) assert.deepEqual(convert(markdown).violations, violation(5), markdown);
    assert.deepEqual(convert('a\r\n\r\n`<MDX>`').violations, violation(5));
    assert.deepEqual(convert('<!-- note -->\n\n`<MDX>`').violations, violation(5));
    // No line where the first match in the source may not be the one that is written.
    for (const markdown of ['the &lt;MDX> tag', '<!-- <MDX> -->\n\nthe `<MDX>` tag']) {
      assert.deepEqual(convert(markdown).violations, violation(), markdown);
    }

    const page = (markdown, options) => convertPage(markdown, { docPath: 'how-to/p.md', ...options }).violations;
    assert.deepEqual(page('# The `<MDX>` tag\n'), violation(1));
    assert.deepEqual(page('# T\n', { description: 'the <MDX> tag' }), violation());
    assert.deepEqual(page('# T\n\n`<MDX>`\n', { prove: false }), []);

    for (const markdown of ['MDX and .mdx files', '`<mdx>`', '`< MDX>`', '`<!MDX>`', '<!-- <MDX> -->']) {
      assert.deepEqual(convert(markdown).violations, [], markdown);
    }
  });

  test('alerts', () => {
    for (const [kind, tag] of [['NOTE', 'Note'], ['TIP', 'Tip'], ['IMPORTANT', 'Info'], ['WARNING', 'Warning'], ['CAUTION', 'Danger']]) {
      assert.equal(body(`> [!${kind}]\n> Read {this}.`), `<${tag}>\n  Read \\{this}.\n</${tag}>\n`);
    }
    assert.equal(body('> [!OTHER]\n> text'), '> \\[!OTHER]\n> text\n');
    same('> plain quote');
    assert.equal(
      body('> [!NOTE]\n> - one\n>\n> ```\n> {a}\n> ```\n\nafter'),
      '<Note>\n  - one\n\n  ```\n  {a}\n  ```\n</Note>\n\nafter\n',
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

describe('headings on the site', () => {
  test('a generated heading holds nothing live in either form', () => {
    const start = fc.constantFrom('import ', 'export ', '<a>', '<', '{', '`', '1. ', '12) ', '- ', '> ', '## ', '~~~', '');
    const piece = fc.constantFrom('a', ' ', 'const a = 1', 'x from "y"', '{', '}', '<', '>', '`', '*', '_', '[', '](', ')', '#', '{#b}', '\\', '|', '!');
    fc.assert(fc.property(start, fc.array(piece, { maxLength: 8 }), fc.integer({ min: 2, max: 6 }), (first, rest, depth) => {
      const markdown = `${'#'.repeat(depth)} ${first}${rest.join('')}`;
      const result = convert(markdown);
      // A page with a violation is not written.
      fc.pre(result.violations.length === 0);
      const out = bodyOf(result.content);
      for (const nodes of [parsedBySite(out), rewrittenBySite(out)]) {
        assert.deepEqual(nodes.filter((node) => /Expression$|^mdxjsEsm$|^math$|^inlineMath$/.test(node.type)), [], out);
      }
    }));
  });

  test('a heading the site could cut in the wrong place is refused', () => {
    // The site takes the first `{#` of a heading line for the start of its id.
    for (const markdown of ['## `{alert(1)} {#b`', '## `{alert(1)} { # b` c', '## `<Zq/> {#b`', '## `{ x {#b`', '## <b title="x {#b">y</b>']) {
      assert.deepEqual(reasons(convert(markdown).violations), ['unsafe_output'], markdown);
    }
  });

  test('a heading that shows the start of a comment is refused', () => {
    // The site pairs backticks its own way, so it may take one in a code span for a comment.
    for (const markdown of ['## The \\` key and `{/*`', '## \\` `{/*`\n\n## next', '## <b title="{/*">y</b>']) {
      assert.deepEqual(reasons(convert(markdown).violations), ['unsafe_output'], markdown);
    }
    assert.deepEqual(convert('## a {/* b').violations, []);
  });

  test('emphasis after a brace and a slash opens no comment', () => {
    for (const markdown of ['*{/*\n\n## b', '*a {/* b*\n\n## c', '**{/**\n\n## b']) {
      assert.deepEqual(convert(markdown).violations, [], markdown);
    }
  });

  test('a heading in a container has no id and no link can name it', () => {
    for (const markdown of ['> ## In', '- ## In', '1. ## In', '<div>\n\n## In\n\n</div>', '> [!NOTE]\n> ## In', 'a[^1]\n\n[^1]:\n    ## In']) {
      const result = convert(markdown);
      assert.deepEqual(result.violations, [], markdown);
      assert.ok(!bodyOf(result.content).includes('{#'), result.content);
      assert.deepEqual(result.anchors, ['t'], markdown);
    }
    const linked = plan({ 'how-to/a.md': '# A\n\n> ## In\n\n[x](#in)\n' });
    assert.deepEqual(reasons(linked.violations), ['link_anchor_missing']);
  });
});

describe('the limits', () => {
  const long = '*a_ '.repeat(100);
  const lines = (first) => `${first}\n${Array(30).fill(long).join('\n')}`;

  test('every block is limited, tables and fences too', () => {
    for (const markdown of [
      Array(30).fill(`|${long}`).join('\n'),
      lines('text\n2. ~~~'),
      lines('text\n```a`b'),
      lines('| a |\n|-|'),
      lines('|a|\n    |-|'),
      lines(`| a | b |\n|---|---|`),
      // 60,000 characters and no marker.
      Array(7).fill('b '.repeat(5000)).join('\n'),
    ]) assert.deepEqual([...new Set(reasons(convert(markdown).violations))], ['text_too_long'], markdown.slice(0, 80));

    assert.deepEqual(convert(Array(5).fill('b '.repeat(5000)).join('\n')).violations, []);
  });

  test('deep nesting is refused', () => {
    assert.deepEqual(reasons(convert(`${'- '.repeat(11)}a`).violations), ['text_too_long']);
    assert.deepEqual(reasons(convert(`${'> '.repeat(11)}a`).violations), ['text_too_long']);
    assert.deepEqual(convert(`${'> '.repeat(10)}a`).violations, []);
  });

  test('an index description has the limits of a page', () => {
    const result = plan({ 'how-to/a.md': '# A\n' }, { index: `- [A](how-to/a.md) — ${'> '.repeat(9000)}x\n` });
    assert.deepEqual(reasons(result.violations), ['text_too_long']);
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
      ['[r](../reference/r.md "The {R}")', '[r](/core/reference/r "The \\{R}")'],
      ['[q](https://x.test/?a=1&b=2)', '[q](https://x.test/?a=1\\&b=2)'],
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
      // A reference is written where it is used.
      ['[ref][1]\n\n[1]: b.md', '[ref](/core/how-to/b)'],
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
    ['a block tag sharing its line', '<details><summary>S</summary>\n\nbody\n\n</details>', '<details>\n  <summary>S</summary>\n\n  body\n</details>', []],
    ['an inline tag across paragraphs', '<b>a\n\nb</b>', '\\<b>a\n\nb\\</b>', []],
    ['a block tag in mid-line', 'text <details>', 'text \\<details>', []],
    ['a tag crossing emphasis', '*<b>a*</b>', '*\\<b>a*\\</b>', []],
    ['a fence after a list item', '1. Run:\n```bash\necho {x} <y>\n```\nThen {z}.', '1. Run:\n\n```bash\necho {x} <y>\n```\n\nThen \\{z}.', []],
    ['setext headings, a rule and a table', 'Sub `x`\n---\n\nbody\n\n---\n\n| a |\n|---|\n| b |', '## Sub `x` {#sub-x}\n\nbody\n\n---\n\n| a |\n| - |\n| b |', []],
    ['braces in a bare address', 'See https://x.test/a_{b} now.', 'See [https://x.test/a\\_\\{b}](https://x.test/a_%7Bb%7D) now.', []],
    ['a space in an address', '[a](<b c.md>)', '[a](b%20c.md)', []],
    ['braces in an address', '[x](https://a.example/{y})', '[x](https://a.example/%7By%7D)', []],
    ['a definition with no title as its tail', '[x]: https://a.example {alert(1)}', '\\[x]: [https://a.example](https://a.example) \\{alert(1)}', []],
    ['a title', '[x](https://a.example "t {y} <z")', '[x](https://a.example "t \\{y} \\<z")', []],
    ['a code span over two lines', '`x\n{y}` end', '`x {y}` end', []],
    ['a comment between backticks', '`{a}`<!-- c -->` y', '`{a}`\\` y', []],
    ['a pipe inside a span in a table', '| a | b |\n|---|---|\n| `x | {a} y` |', '| a | b |\n| - | - |\n| \\`x | \\{a} y\\` |', []],
    ['a setext underline ending a span', 'a `x\n---\n{b}` c', '## a \\`x {#a-x}\n\n\\{b}\\` c', []],
    ['a thematic break ending a span', 'a `x\n***\n{b}` c', 'a \\`x\n\n---\n\n\\{b}\\` c', []],
    ['a list from 2 after a paragraph', 'text\n2. a {b}', 'text\n2\\. a \\{b}', []],
    ['a closing marker inside a fence', '~~~\n      ~~~\n{a}\n~~~', '```\n      ~~~\n{a}\n```', []],
    ['a lone carriage return', '`a\r---\r{b}` c', '## \\`a {#a}\n\n\\{b}\\` c', []],
    ['a line separator', 'a\u2028b', null, ['line_separator']],
    ['a javascript link', '[x](javascript:alert(1))', 'x', ['unsafe_url']],
    ['an encoded scheme', '[x](java&#115;cript:alert(1))', 'x', ['unsafe_url']],
    ['a javascript href', '<a href="javascript:alert(1)">y</a>', '<a>y</a>', ['unsafe_url']],
    ['attributes that run or cover', '<img src="https://a.test/x.png" onerror="z" style="a">', '<img src="https://a.test/x.png" />', ['unsafe_attribute', 'unsafe_attribute']],
    ['a protocol-relative address', '[h](//a.test/x)', '[h](//a.test/x)', []],
    ['a comment between a bracket and a parenthesis', '[a]<!-- c -->(javascript:x)', '\\[a]\\(javascript:x)', []],
    ['a long line', `a ${'b'.repeat(20001)}`, null, ['text_too_long']],
    ['a long paragraph', Array(4).fill('b '.repeat(8000)).join('\n'), null, ['text_too_long']],
    ['a paragraph of addresses', 'www.a '.repeat(2001), null, ['text_too_long']],
    ['a long run of blanks', `<b title="${' '.repeat(2002)}">x</b>`, null, ['text_too_long']],
    ['a long page', 'a\n\n'.repeat(140000), null, ['text_too_long', 'title_missing']],
    // Found by fuzzing the output against the MDX parser.
    ['a backtick after a bare address', 'https://x.test/`\n</p>', '[https://x.test/\\`](https://x.test/%60)\n\n\\</p>', []],
    ['a hard break inside a tag', '<a href="y.md">![](  \n</a>', '<a href="y.md">!\\[]\\(<br /></a>', []],
    ['a footnote label of other characters', 'a[^<x>]\n\n[^<x>]: {y}', 'a[^note-1]\n\n[^note-1]: \\{y}', []],
    ['dollar signs', 'cost $5 and $x$ [$a$](https://a.test/$b)', 'cost \\$5 and \\$x\\$ [\\$a\\$](https://a.test/%24b)', []],
    // A `!` in front of a written link must not turn it into an image.
    ['a mark before an autolink', 'Wow!<https://x.test/a> b', 'Wow\\![https://x.test/a](https://x.test/a) b', []],
    ['a mark before a comment and a link', 'a!<!-- c -->[x](u.md)', 'a\\![x](u.md)', []],
    ['nested markers under a paragraph', 'text\n- - a </p>', 'text\n\n- - a \\</p>', []],
    // A bare address found by the parser has no position of its own.
    ['an address inside quotes and brackets', 'f("https://e.test/"+c)', 'f("[https://e.test/"+c](https://e.test/%22+c))', []],
    // The site puts a heading's text on a line of its own.
    ['a module keyword starting a heading', '## export const a = 1', '## &#x65;xport const a = 1 {#export-const-a--1}', []],
    ['an import keyword starting a heading', '## import your settings', '## &#x69;mport your settings {#import-your-settings}', []],
    // A heading is one line, so a line break in it is a blank, and none at its start.
    ['a module keyword after a line break starting a heading', '\\\nexport const a = 1\n---', '## &#x65;xport const a = 1 {#export-const-a--1}', []],
    ['a line break inside a heading', 'a  \n*b\\\nc*\n---', '## a *b c* {#a-b-c}', []],
    ['a heading in a quote', '> ## In', '> ## In', []],
    ['a fence starting a list item', '- ```js\n  a\n  ```', '-\n  ```js\n  a\n  ```', []],
    ['an id of other characters', '<a id="a b">x</a>', '<a>x</a>', []],
    ['an id the site uses itself', '<a id="__NEXT_DATA__">x</a>', '<a>x</a>', ['unsafe_attribute']],
    ['a footnote label the page already uses', 'a[^<x>] b[^note-1]\n\n[^<x>]: c\n\n[^note-1]: d', 'a[^note-2] b[^note-1]\n\n[^note-2]: c\n\n[^note-1]: d', []],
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
    assert.equal(body('[](x)export const a = 1', { resolveLink: () => null }), '&#x65;xport const a = 1\n');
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
    for (const last of ['```', '~~~~', '```` x']) assert.deepEqual(shape(`# T\n\n\`\`\`\`\nopen\n${last}\n`), ['fence_unclosed'], last);
    for (const last of ['````', '`````', '  ````  ']) assert.deepEqual(shape(`# T\n\n\`\`\`\`\nclosed\n${last}\n`), [], last);
    assert.deepEqual(shape('text\n'), ['title_missing']);
    assert.deepEqual(shape('# T\n\n# U\n'), ['title_duplicate']);
    assert.deepEqual(shape('# T\n\n```\n# not a title\n```\n'), []);
    assert.equal(body('text\n\n    indented code'), 'text\n\n```\nindented code\n```\n');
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
  test('check', (t) => {
    // A page for each entry of the shipped lists, or the check would call the entry stale.
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const listed = new Set(Object.values(config.redirects));
    const excluded = Object.keys(config.exclude);
    const repo = tempRepo(t, Object.fromEntries([...listed, ...excluded].map((p) => [p, '# T\n'])));

    const clean = run(['--docs', repo.docs, '--check', '--json']);
    assert.equal(clean.exitCode, 0, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout), { violations: [], pages: listed.size, excluded: excluded.length });

    writeTree(repo.docs, { 'how-to/zz.md': '# Z\n\n[a](nope.md)\n' });
    const refused = run(['--docs', repo.docs, '--check']);
    assert.equal(refused.exitCode, 1, refused.stderr);
    assert.match(refused.stderr, /^docs\/how-to\/zz\.md:3: \S+ nope\.md$/m);
    assert.deepEqual(Object.keys(snapshot(repo.site)), ['docs.json']);
  });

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

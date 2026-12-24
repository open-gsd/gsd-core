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
    const rows = page.split(/\r?\n/).filter((line) => /^\| `review\.models\.[^`<]+` \|/.test(line));
    assert.deepEqual([...new Set(rows.map((line) => line.split('`')[1]))].sort(), [...declared].sort());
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
      body('a <5 b <phase> c </content> d<br>e <https://x.test/a> <details>\n<summary>s</summary>\n</details>'),
      'a &lt;5 b &lt;phase> c &lt;/content> d<br />e [https://x.test/a](https://x.test/a) <details>\n<summary>s</summary>\n</details>\n',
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
      '`{a}\n<b>` end',
    ]) same(markdown);
    assert.equal(body('`` {a}'), '`` \\{a\\}\n');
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
    const prose = fc.array(fc.constantFrom('a', ' ', '{', '}', '<', '>', '!', '-', '/', 'p', 'br'), { maxLength: 30 });
    fc.assert(fc.property(prose, (parts) => {
      const out = body(`w${parts.join('')}`);
      assert.doesNotMatch(out.replace(/\\[{}]/g, ''), /[{}]/);
      assert.doesNotMatch(out.replace(/<\/?(?:a|br|p)(?![\w-])[^<>]*>/g, ''), /</);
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
      ['[r](../reference/r.md "The {R}")', '[r](/core/reference/r "The {R}")'],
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

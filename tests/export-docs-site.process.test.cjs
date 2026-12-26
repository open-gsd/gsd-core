'use strict';
// The docs export command (scripts/export-docs-site.cjs, #7449), started as a
// real process on small sample folders. The conversion itself and the shipped
// docs are tested in the test process by export-docs-site.test.cjs (#7486).
// docs-guard-exempt: the docs paths here name pages of temp sample folders; no docs page of this repository is read.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'export-docs-site.cjs');
const CONFIG_PATH = path.join(ROOT, 'scripts', 'export-docs-site.config.json');

/** The converted page without its frontmatter and marker. */
function bodyOf(content) {
  const at = content.indexOf('Edit it there. */}\n\n');
  assert.ok(at >= 0, `no generated marker in ${JSON.stringify(content)}`);
  return content.slice(at + 'Edit it there. */}\n\n'.length);
}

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

describe('the command, as a real process for its arguments, exit codes and the files it leaves on disk', () => {
  test('links in write mode', (t) => {
    const links = '[f](nope.md) [g](b.md#nope) [s](#nope) [n](../../NOTES.md)';
    const repo = tempRepo(t, { 'how-to/a.md': `# A\n\n${links}\n`, 'how-to/b.md': '# B\n' });
    writeTree(path.dirname(repo.docs), { 'NOTES.md': 'not a page\n' });

    const refused = exportTo(repo);
    assert.equal(refused.exitCode, 1, refused.stderr);
    assert.deepEqual(Object.keys(snapshot(repo.site)), ['docs.json']);

    const allowed = exportTo(repo, '--allow-broken-links');
    assert.equal(allowed.exitCode, 0, allowed.stderr);
    assert.equal(
      bodyOf(snapshot(repo.site)['core/how-to/a.mdx']),
      'f [g](/core/how-to/b) s [n](https://github.com/open-gsd/gsd-core/blob/main/NOTES.md)\n',
    );
  });

  test('check', (t) => {
    // A page for each entry of the shipped lists, or the check would call the entry stale.
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const listed = new Set(Object.values(config.redirects));
    const excluded = Object.keys(config.exclude);
    const repo = tempRepo(t, Object.fromEntries([...listed, ...excluded].map((p) => [p, '# T\n'])));
    const check = () => run(['--docs', repo.docs, '--check', '--json']);

    const clean = check();
    assert.equal(clean.exitCode, 0, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout), { violations: [], pages: listed.size, excluded: excluded.length });

    writeTree(repo.docs, { 'how-to/zz.md': '# Z\n\n[a](nope.md)\n' });
    const before = snapshot(repo.docs);
    const refused = check();
    assert.equal(refused.exitCode, 1, refused.stderr);
    assert.deepEqual(JSON.parse(refused.stdout).violations, [
      { reason: 'link_target_missing', file: 'docs/how-to/zz.md', line: 3, target: 'nope.md' },
    ]);
    assert.deepEqual(snapshot(repo.docs), before);
  });

  test('symlink', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n' });
    const root = path.dirname(repo.docs);
    writeTree(root, { 'secret.md': '# S\n\nSECRET-CONTENT\n', 'outside/t.md': '# T\n\nSECRET-CONTENT\n' });
    try {
      // A linked page, a linked section folder, a linked top-level page and the linked index.
      fs.symlinkSync(path.join(root, 'secret.md'), path.join(repo.docs, 'how-to', 's.md'), 'file');
      fs.symlinkSync(path.join(root, 'outside'), path.join(repo.docs, 'tutorials'), 'dir');
      fs.symlinkSync(path.join(root, 'secret.md'), path.join(repo.docs, 'COMMANDS.md'), 'file');
      fs.symlinkSync(path.join(root, 'secret.md'), path.join(repo.docs, 'README.md'), 'file');
    } catch (error) {
      t.skip(`symlinks cannot be made here: ${error.code}`);
      return;
    }

    const result = run(['--docs', repo.docs, '--check', '--json']);
    const linked = JSON.parse(result.stdout).violations.filter((v) => v.reason === 'not_regular_file');
    assert.deepEqual(linked.map((v) => v.file).sort(), [
      'docs/COMMANDS.md', 'docs/README.md', 'docs/how-to/s.md', 'docs/tutorials',
    ]);
    const written = exportTo(repo);
    assert.equal(written.exitCode, 1, written.stderr);
    assert.deepEqual(Object.keys(snapshot(repo.site)), ['docs.json']);
  });

  test('a symlinked docs folder or target folder', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n' });
    const linkedDocs = path.join(path.dirname(repo.docs), 'linked');
    const elsewhere = tempDir(t, 'gsd-export-elsewhere-');
    const ordinary = tempDir(t, 'gsd-export-ordinary-');
    writeTree(ordinary, { 'docs.json': '{}\n' });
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
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    // The same docs export to an ordinary site folder, so the linked folder was the reason.
    const accepted = exportTo({ docs: repo.docs, site: ordinary });
    assert.equal(accepted.exitCode, 0, accepted.stderr);
  });

  test('re-export', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n', 'how-to/old.md': '# Old\n', 'COMMANDS.md': '# C\n' });
    writeTree(repo.site, { 'core/introduction.mdx': 'hand-written\n', 'core/how-to/mine.mdx': 'mine\n' });

    assert.equal(exportTo(repo).exitCode, 0);
    const first = snapshot(repo.site);
    assert.equal(exportTo(repo).exitCode, 0);
    assert.deepEqual(snapshot(repo.site), first);

    fs.renameSync(path.join(repo.docs, 'how-to', 'old.md'), path.join(repo.docs, 'how-to', 'new.md'));
    assert.equal(exportTo(repo).exitCode, 0);
    const last = snapshot(repo.site);
    assert.deepEqual(Object.keys(last).sort(), [
      'core/how-to/a.mdx', 'core/how-to/mine.mdx', 'core/how-to/new.mdx', 'core/introduction.mdx',
      'core/navigation.json', 'core/redirects.json', 'core/reference/commands.mdx', 'docs.json',
    ]);
    assert.equal(last['core/introduction.mdx'], 'hand-written\n');
    assert.deepEqual(JSON.parse(last['core/navigation.json']), [
      { group: 'Get started', pages: ['core/introduction', 'core/quickstart'] },
      { group: 'How-to guides', pages: ['core/how-to/a', 'core/how-to/new'] },
      { group: 'Reference', pages: ['core/reference/commands'] },
    ]);
    // Of the shipped redirects, those to a page of this sample.
    const { redirects } = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const expected = Object.entries(redirects)
      .filter(([, docPath]) => docPath === 'COMMANDS.md')
      .map(([source]) => ({ source, destination: '/core/reference/commands' }));
    assert.ok(expected.length > 0);
    assert.deepEqual(JSON.parse(last['core/redirects.json']), expected);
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

  test('a folder that is not the docs root is refused', (t) => {
    const repo = tempRepo(t, { 'how-to/a.md': '# A\n', 'ko-KR/how-to/a.md': '# A\n', 'ko-KR/COMMANDS.md': '# C\n' });
    assert.equal(exportTo(repo).exitCode, 0);
    const before = snapshot(repo.site);

    const empty = tempDir(t, 'gsd-export-empty-');
    const emptyDocs = path.join(empty, 'docs');
    fs.mkdirSync(emptyDocs);
    writeTree(empty, { 'site/docs.json': '{}\n' });

    // The checkout root, a translated docs folder, and a folder named docs with no page.
    for (const [docs, site] of [
      [path.dirname(repo.docs), repo.site],
      [path.join(repo.docs, 'ko-KR'), repo.site],
      [emptyDocs, path.join(empty, 'site')],
    ]) {
      const refused = run(['--docs', docs, '--out', site]);
      assert.equal(refused.exitCode, 1, refused.stderr);
      assert.ok(refused.stderr.includes(docs), refused.stderr);
      assert.match(refused.stderr, /nothing written/);
    }
    assert.deepEqual(snapshot(repo.site), before);
    assert.deepEqual(Object.keys(snapshot(path.join(empty, 'site'))), ['docs.json']);
  });
});

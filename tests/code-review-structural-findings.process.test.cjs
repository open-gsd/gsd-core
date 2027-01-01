'use strict';

// #7878 (#7552, #7422): the shipped findings block runs fallow and prints the block for the reviewer, in one call.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { skipIfNoShell } = require('./helpers/bash-probe.cjs');
const { isolatedPath } = require('./helpers/isolated-env.cjs');
const { normalizeFallowReport } = require('../gsd-core/bin/lib/fallow-runner.cjs');

const OPEN = '<structural_findings>\n';
const CLOSE = '\n</structural_findings>';
// Every spelling a reader could take for the closing tag. `\s` holds U+00A0 but not U+200B.
const CLOSING = /<[\s\u200B]*\/[\s\u200B]*structural_findings/gi;
const FALLOW_ON = { code_quality: { fallow: { enabled: true, scope: 'repo' } } };

const unused = (file, name = 'x') => ({ path: file, export_name: name, line: 1 });
const reportOf = (...found) => ({ verdict: 'fail', dead_code: { unused_exports: found } });

/** A stand-in fallow in node_modules/.bin: it notes the call, prints `report.txt` and exits with `exit.txt`. */
function stubFallow(root, { report = JSON.stringify(reportOf(unused('src/a.js'))), exit = 0 } = {}) {
  h.write(root, 'node_modules/.bin/report.txt', report);
  const bin = path.join(root, 'node_modules', '.bin', 'fallow');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$@" > "\${0%/*}/called"\ncat "\${0%/*}/report.txt"\necho boom >&2\nexit ${exit}\n`, { mode: 0o755 });
}
const called = (root) => h.exists(root, 'node_modules/.bin/called');

/**
 * Runs the shipped block of the pre-pass step, in a new shell with the run id only. The home folder is that of the shell,
 * or `home`: the search for the project stops at the home folder, so a shell in a sub-repo needs one elsewhere.
 */
function findings(root, shell = 'bash', text = '2', env = {}, home = undefined) {
  const { run } = h.start(root, text, 'code-review', { home });
  const source = h.block('code-review/steps/structural-pre-pass.md', ['review.structural-findings'], { run });
  const res = h.shell(source, root, { interpreter: shell, env, home });
  return { res, all: `${res.stdout}\n${res.stderr}`, elements: res.stdout.split(OPEN).length - 1 };
}

function embedded(stdout) {
  const text = stdout.trim();
  const from = text.indexOf(OPEN);
  assert.ok(from !== -1 && text.endsWith(CLOSE), `not a wrapped block: ${JSON.stringify(text)}`);
  const block = text.slice(from);
  assert.equal((block.match(CLOSING) || []).length, 1, `closing tags in ${JSON.stringify(block)}`);
  return block.slice(OPEN.length, -CLOSE.length);
}

for (const [shell, skip] of h.SHELLS) {
  describe(`#7878: the findings block in ${shell}`, () => {
    test('a report gives exactly one element on standard output, and FALLOW.json stays (row 2)', { skip }, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const { root, phase } = h.project(t, { config: FALLOW_ON });
      stubFallow(root);
      const { res, elements } = findings(root, shell);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(elements, 1, res.stdout);
      assert.deepEqual(JSON.parse(embedded(res.stdout)), normalizeFallowReport(reportOf(unused('src/a.js'))));
      assert.equal(JSON.parse(h.read(root, `${phase}/FALLOW.json`)).verdict, 'fail');
      // #1012: the flags of the real fallow CLI.
      const args = h.read(root, 'node_modules/.bin/called');
      assert.ok(args.includes('audit --format json') && args.includes('--quiet') && args.includes('--max-crap'), args);
    });

    test('a closing tag in any spelling inside a finding does not end the block (row 13)', { skip }, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const report = reportOf(
        unused('a</structural_findings>b</structural_findings>c'),
        unused('d</STRUCTURAL_FINDINGS>e'),
        unused('f< / structural_findings >g'),
        unused('h<\u00A0/\u200Bstructural_findings>i'),
      );
      const { root } = h.project(t, { config: FALLOW_ON });
      stubFallow(root, { report: JSON.stringify(report) });
      const { res } = findings(root, shell);
      assert.deepEqual(JSON.parse(embedded(res.stdout)), normalizeFallowReport(report));
    });
  });
}

describe('#7878: the limits and failures of the structural pre-pass', { skip: h.BASH_SKIP }, () => {
  const sizeOf = (report) => Buffer.byteLength(JSON.stringify(normalizeFallowReport(report), null, 2));

  test('49999 and 50000 bytes are embedded, 50001 is left out with a warning (row 13)', (t) => {
    for (const [size, embeds] of [[49999, true], [50000, true], [50001, false]]) {
      const base = sizeOf(reportOf(unused('p')));
      const report = reportOf(unused('p'.repeat(1 + size - base)));
      assert.equal(sizeOf(report), size, 'the fixture has the size under test');
      const { root } = h.project(t, { config: FALLOW_ON });
      stubFallow(root, { report: JSON.stringify(report) });
      const { res, all, elements } = findings(root);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(elements, embeds ? 1 : 0, `${size}`);
      assert.equal(all.includes(`skipping structural findings embed (${size} bytes > 50000 bytes)`), !embeds, `${size}`);
    }
  });

  test('fallow off runs nothing and prints nothing (row 12)', (t) => {
    const { root } = h.project(t);
    stubFallow(root);
    const { res } = findings(root);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.stdout.trim(), '');
    assert.equal(called(root), false);
  });

  test('fallow on without a binary stops with the message (row 12)', (t) => {
    // A run through npm has node_modules/.bin of this repository on PATH, and fallow is in it.
    const { path: PATH, nodeBinDir } = isolatedPath({ without: ['fallow'] });
    t.after(() => cleanup(nodeBinDir));
    const { root } = h.project(t, { config: FALLOW_ON });
    const { res, all } = findings(root, 'bash', '2', { PATH });
    assert.notEqual(res.exitCode, 0, all);
    assert.ok(all.includes('Error: fallow is enabled but no binary was found.'), all);
  });

  // #3191, #5164: fallow and the review scope take one base, the start of the phase.
  test('under phase scope fallow gets the base of the review scope, and a missing base is stated (row 14)', (t) => {
    const phaseScope = { code_quality: { fallow: { enabled: true, scope: 'phase' } } };
    const { root } = h.project(t, { config: phaseScope });
    stubFallow(root);
    const scopeBase = h.verb(root, 'review.scope', h.start(root, '2').run).base;
    findings(root);
    const passed = /--changed-since (\S+)/.exec(h.read(root, 'node_modules/.bin/called'));
    assert.ok(passed, h.read(root, 'node_modules/.bin/called'));
    const sha = (ref) => h.git(root, 'rev-parse', ref).trim();
    assert.equal(sha(passed[1]), sha(scopeBase));
    assert.equal(sha(passed[1]), sha(`${h.git(root, 'log', '--format=%H', '--grep=docs(02): plan phase').trim()}^`));

    const bare = h.project(t, { config: phaseScope, sources: [], summary: null });
    h.git(bare.root, 'reset', '-q', '--mixed', 'HEAD~1');
    stubFallow(bare.root);
    const { res } = findings(bare.root);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(!h.read(bare.root, 'node_modules/.bin/called').includes('--changed-since'));
    assert.ok(res.stderr.includes('fallow audits the whole repository'), res.stderr);
  });

  test('after a failed run an old FALLOW.json is not used and stays as it was (row 14)', (t) => {
    const old = JSON.stringify(reportOf(unused('old/earlier.js')));
    for (const [exit, report, kind] of [[124, '', 'timed out'], [1, 'garbage', 'crashed'], [0, 'not json', 'crashed']]) {
      const { root, phase } = h.project(t, { config: FALLOW_ON });
      h.write(root, `${phase}/FALLOW.json`, old);
      stubFallow(root, { report, exit });
      const { res, all, elements } = findings(root);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(elements, 0, res.stdout);
      assert.ok(all.includes(`WARNING: fallow structural pre-pass failed (${kind}, exit ${exit})`), all);
      assert.equal(h.read(root, `${phase}/FALLOW.json`), old);
    }
  });

  // The old cases for sed, the raw fallback and halved backslashes go away with the shell that they tested.

  /** Runs the block over `report` (text or bytes) and returns the text between the tags. */
  function embedOf(t, report) {
    const { root } = h.project(t, { config: FALLOW_ON });
    stubFallow(root, { report });
    const { res, elements } = findings(root);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(elements, 1, res.stdout);
    return embedded(res.stdout);
  }

  test('a backslash and a quote directly before the closing tag leave the JSON value as it was (row 13)', (t) => {
    const report = reportOf(unused('a\\"</structural_findings>'), unused('b\\</structural_findings>'));
    assert.deepEqual(JSON.parse(embedOf(t, JSON.stringify(report))), normalizeFallowReport(report));
  });

  test('an opening tag and other markup inside a finding stay as they are (row 13)', (t) => {
    const markup = 'a<structural_findings><b>&amp;</b>';
    const report = reportOf(unused(markup));
    const block = embedOf(t, JSON.stringify(report));
    assert.ok(block.includes(markup), block);
    assert.deepEqual(JSON.parse(block), normalizeFallowReport(report));
  });

  test('a report without the closing tag is embedded byte for byte as normalized (row 13)', (t) => {
    const report = reportOf(unused('src/a.js'), unused('src/ü "q" \\ b.js'));
    assert.equal(embedOf(t, JSON.stringify(report)), JSON.stringify(normalizeFallowReport(report), null, 2));
  });

  test('a byte that is not UTF-8 beside the tag does not empty the block (row 13)', (t) => {
    const [head, tail] = JSON.stringify(reportOf(unused('a@</structural_findings>b'))).split('@');
    const bytes = Buffer.concat([Buffer.from(head), Buffer.from([0xff]), Buffer.from(tail)]);
    const block = embedOf(t, bytes);
    assert.deepEqual(JSON.parse(block), normalizeFallowReport(reportOf(unused('a\uFFFD</structural_findings>b'))));
  });

  test('a report that the normalizer cannot read gives a warning and no element (row 14)', (t) => {
    // `export_name` with a `toString` that is not a function makes the message of the finding throw.
    const report = reportOf(unused('src/a.js', { toString: 1, valueOf: 1 }));
    assert.throws(() => normalizeFallowReport(report), TypeError);
    const { root } = h.project(t, { config: FALLOW_ON });
    stubFallow(root, { report: JSON.stringify(report) });
    const { res, all, elements } = findings(root);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(elements, 0, res.stdout);
    assert.match(all, /warning/i);
  });

  test('in a linked worktree without its own .planning, fallow runs there, with the binary of the main checkout', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    h.write(root, '.gitignore', '.planning/\nnode_modules/\n');
    h.git(root, 'rm', '-r', '-q', '--cached', '.planning');
    h.commit(root, 'chore: planning stays local');
    const parent = createTempDir('gsd-7878-linked-');
    t.after(() => cleanup(parent));
    const linked = path.join(parent, 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    // Each stand-in writes its own name into the folder that it runs in.
    const stub = (at, name) => {
      h.write(at, 'node_modules/.bin/fallow', `#!/bin/sh\necho ${name} > ran.txt\necho '${JSON.stringify(reportOf())}'\n`);
      fs.chmodSync(path.join(at, 'node_modules', '.bin', 'fallow'), 0o755);
    };
    stub(root, 'main');
    stub(linked, 'linked');
    // A reviewed branch can commit a program, so the worktree never supplies it.
    const { res, elements } = findings(linked);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(elements, 1, res.stderr);
    assert.equal(h.read(linked, 'ran.txt').trim(), 'main');
    assert.equal(h.exists(root, 'ran.txt'), false, 'fallow ran in the main checkout');
  });

  test('a linked worktree with its own .planning takes the program of the main checkout, never its own', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const parent = createTempDir('gsd-7878-linked-');
    t.after(() => cleanup(parent));
    const linked = path.join(parent, 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    const stub = (at, name) => {
      h.write(at, 'node_modules/.bin/fallow', `#!/bin/sh\necho ${name} > ran.txt\necho '${JSON.stringify(reportOf())}'\n`);
      fs.chmodSync(path.join(at, 'node_modules', '.bin', 'fallow'), 0o755);
    };
    const { path: clean, nodeBinDir } = isolatedPath({ without: ['fallow'] });
    t.after(() => cleanup(nodeBinDir));
    // An empty entry and a relative one of PATH both mean a folder of the worktree.
    const PATH = ['', 'node_modules/.bin', clean].join(path.delimiter);
    stub(linked, 'linked');

    const alone = findings(linked, 'bash', '2', { PATH });
    assert.notEqual(alone.res.exitCode, 0, alone.all);
    assert.ok(alone.all.includes('Error: fallow is enabled but no binary was found.'), alone.all);
    assert.equal(h.exists(linked, 'ran.txt'), false, 'the program of the worktree ran');

    stub(root, 'main');
    const { res } = findings(linked, 'bash', '2', { PATH });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(h.read(linked, 'ran.txt').trim(), 'main');
  });
});

// Each candidate is judged by its real path, whatever its source and whatever checkout the shell is in.
describe('#7878: the fallow program that may run', { skip: h.BASH_SKIP }, () => {
  /** A stand-in fallow in `dir` that writes `name` into ran.txt of the folder that it runs in. */
  function program(dir, name) {
    const file = h.write(dir, 'fallow', `#!/bin/sh\necho ${name} > ran.txt\necho '${JSON.stringify(reportOf())}'\n`);
    fs.chmodSync(file, 0o755);
    return file;
  }
  const bin = (at) => path.join(at, 'node_modules', '.bin');
  const temp = (t) => {
    const dir = createTempDir('gsd-7878-fallow-');
    t.after(() => cleanup(dir));
    return dir;
  };
  /** A PATH without any fallow of the machine. */
  const cleanPath = (t) => {
    const { path: PATH, nodeBinDir } = isolatedPath({ without: ['fallow'] });
    t.after(() => cleanup(nodeBinDir));
    return PATH;
  };
  const withFirst = (PATH, ...dirs) => [...dirs, PATH].join(path.delimiter);
  /** The shell is in `shellDir`; the block runs there and fallow writes ran.txt there. */
  const assertRuns = (shellDir, PATH, name, home) => {
    const { res, all } = findings(shellDir, 'bash', '2', { PATH }, home);
    assert.equal(res.exitCode, 0, all);
    assert.equal(h.read(shellDir, 'ran.txt').trim(), name);
    fs.unlinkSync(path.join(shellDir, 'ran.txt'));
    return all;
  };
  const assertRefused = (shellDir, PATH, home) => {
    const { res, all } = findings(shellDir, 'bash', '2', { PATH }, home);
    assert.notEqual(res.exitCode, 0, all);
    assert.ok(all.includes('Error: fallow is enabled but no binary was found.'), all);
    assert.equal(h.exists(shellDir, 'ran.txt'), false, 'a refused program ran');
    return all;
  };

  test('with a bare main checkout, no program of a worktree runs', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const parent = temp(t);
    const bare = path.join(parent, 'bare.git');
    h.git(root, 'clone', '-q', '--bare', root, bare);
    const [one, two] = ['one', 'two'].map((name) => {
      const at = path.join(parent, name);
      h.git(bare, 'worktree', 'add', '-q', at, '-b', name);
      return at;
    });
    program(bin(one), 'one');
    program(path.join(two, 'tools'), 'two');
    const PATH = withFirst(cleanPath(t), path.join(two, 'tools'));
    assertRefused(one, PATH);
    assertRefused(two, PATH);
    const outside = temp(t);
    program(outside, 'outside');
    assertRuns(one, withFirst(PATH, outside), 'outside');
  });

  test('a workspace with sub-repos in a linked worktree takes the program of the main checkout', (t) => {
    const { root } = h.project(t, { config: { ...FALLOW_ON, planning: { sub_repos: ['app'] } } });
    h.write(root, '.gitignore', 'app/\nnode_modules/\n');
    h.commit(root, 'chore: ignore');
    const linked = path.join(temp(t), 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    const app = path.join(linked, 'app');
    h.write(app, 'src/x.js', 'x\n');
    h.git(app, 'init', '-q');
    h.commit(app, 'feat: x');
    program(bin(linked), 'linked');
    const PATH = cleanPath(t);
    const home = temp(t);
    assertRefused(app, PATH, home);
    program(bin(root), 'main');
    assertRuns(app, PATH, 'main', home);
  });

  test('a PATH entry of another worktree, or a link into one, is refused', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const other = path.join(temp(t), 'other');
    h.git(root, 'worktree', 'add', '-q', other, '-b', 'other');
    const tools = path.join(other, 'tools');
    program(tools, 'other');
    const PATH = cleanPath(t);
    assertRefused(root, withFirst(PATH, tools));
    const links = temp(t);
    fs.symlinkSync(path.join(tools, 'fallow'), path.join(links, 'fallow'));
    assertRefused(root, withFirst(PATH, links));
    const outside = temp(t);
    program(outside, 'outside');
    assertRuns(root, withFirst(PATH, tools, links, outside), 'outside');
  });

  /** A repository of its own with one commit. */
  const repository = (dir) => {
    h.write(dir, 'src/x.js', 'x\n');
    h.git(dir, 'init', '-q');
    h.commit(dir, 'feat: x');
    return dir;
  };

  test('a linked worktree of a sub-repo never supplies the program, from it or from its main checkout', (t) => {
    const { root } = h.project(t, { config: { ...FALLOW_ON, planning: { sub_repos: ['backend'] } } });
    h.write(root, '.gitignore', 'backend/\nwt/\nnode_modules/\n');
    h.commit(root, 'chore: ignore');
    const backend = repository(path.join(root, 'backend'));
    const wt = path.join(root, 'wt');
    h.git(backend, 'worktree', 'add', '-q', wt, '-b', 'wt');
    program(path.join(wt, 'tools'), 'wt');
    const PATH = withFirst(cleanPath(t), path.join(wt, 'tools'));
    const home = temp(t);
    for (const shellDir of [wt, backend]) assertRefused(shellDir, PATH, home);
    program(bin(root), 'workspace');
    for (const shellDir of [wt, backend]) assertRuns(shellDir, PATH, 'workspace', home);
  });

  // The `.git` file of a worktree stays when the worktree moves or git forgets it.
  test('a moved, a pruned and a relative linked worktree, and one of another repository, are refused', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const PATH = cleanPath(t);
    const parent = temp(t);
    const add = (of, name) => {
      h.git(of, 'worktree', 'add', '-q', path.join(parent, name), '-b', name);
      return path.join(parent, name);
    };
    const gone = path.join(parent, 'pruned-to');
    fs.renameSync(add(root, 'pruned'), gone);
    h.git(root, 'worktree', 'prune');
    // After the prune, which would forget this one too.
    const moved = path.join(parent, 'moved-to');
    fs.renameSync(add(root, 'moved'), moved);
    const relative = add(root, 'relative');
    const gitdir = /^gitdir: (.*)$/m.exec(h.read(relative, '.git'))[1].trim();
    h.write(relative, '.git', `gitdir: ${path.relative(fs.realpathSync.native(relative), gitdir)}\n`);
    const other = add(repository(temp(t)), 'foreign');
    const broken = temp(t);
    h.write(broken, '.git', 'not a pointer\n');
    for (const at of [moved, gone, relative, other, broken]) {
      const tools = path.join(at, 'tools');
      program(tools, path.basename(at));
      const said = assertRefused(root, withFirst(PATH, tools));
      assert.ok(said.includes('linked worktree'), `${at}: ${said}`);
    }
  });

  test('a program of a submodule or of a checkout with a separate git dir runs', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const PATH = cleanPath(t);
    const source = repository(temp(t));
    h.git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'module');
    const separate = temp(t);
    h.git(separate, 'init', '-q', `--separate-git-dir=${path.join(temp(t), 'git')}`);
    for (const at of [path.join(root, 'module'), separate]) {
      program(path.join(at, 'tools'), path.basename(at));
      assertRuns(root, withFirst(PATH, path.join(at, 'tools')), path.basename(at));
    }
  });

  // A committed link can name a program of the machine, which then runs a committed file of the worktree.
  test('a link of a linked worktree is refused, also when it leads to a program outside', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const PATH = cleanPath(t);
    const linked = path.join(temp(t), 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    const outside = program(temp(t), 'outside');
    fs.mkdirSync(bin(linked), { recursive: true });
    const link = path.join(bin(linked), 'fallow');
    fs.symlinkSync(outside, link);
    const said = assertRefused(linked, PATH);
    assert.ok(said.includes('linked worktree'), said);
    // A chain that only passes through the worktree: main checkout, then worktree, then outside.
    fs.mkdirSync(bin(root), { recursive: true });
    fs.symlinkSync(link, path.join(bin(root), 'fallow'));
    assertRefused(linked, PATH);
    assertRefused(root, PATH);
  });

  // These need write access to the `.git` entry or the git folder: no branch can commit a path named `.git`.
  test('a changed .git entry does not take the mark of a linked worktree away', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const PATH = cleanPath(t);
    const linked = path.join(temp(t), 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    fs.unlinkSync(path.join(/^gitdir: (.*)$/m.exec(h.read(linked, '.git'))[1].trim(), 'commondir'));
    const foreign = temp(t);
    h.write(foreign, '.git', `gitdir: ${path.join(root, '.git')}\n`);
    const empty = temp(t);
    h.write(empty, '.git', `gitdir: ${temp(t)}\n`);
    for (const at of [linked, foreign, empty]) {
      const tools = path.join(at, 'tools');
      program(tools, path.basename(at));
      assertRefused(root, withFirst(PATH, tools));
    }
  });

  test('a worktree that git has not repaired after a move gets no program of a main checkout', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const PATH = cleanPath(t);
    const parent = temp(t);
    const linked = path.join(parent, 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    program(bin(root), 'main');
    assertRuns(linked, PATH, 'main');
    const moved = path.join(parent, 'moved');
    fs.renameSync(linked, moved);
    program(bin(moved), 'moved');
    const said = assertRefused(moved, PATH);
    assert.ok(said.includes(path.join('moved', 'node_modules', '.bin', 'fallow')), said);
  });

  test('a refused program is named once when two folders lead to it', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const linked = path.join(temp(t), 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    const tools = path.join(linked, 'tools');
    program(tools, 'other');
    const alias = path.join(temp(t), 'alias');
    fs.symlinkSync(tools, alias);
    const said = assertRefused(root, withFirst(cleanPath(t), tools, alias));
    assert.equal(said.split('Not used, because').length - 1, 1, said);
  });

  test('a shim of a linked .bin folder finds its package in the main checkout', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const linked = path.join(temp(t), 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    program(path.join(root, 'node_modules', 'own'), 'main');
    program(path.join(linked, 'node_modules', 'own'), 'branch');
    h.git(linked, 'add', '-f', 'node_modules/own');
    h.git(linked, 'commit', '-qm', 'own package');
    // The folder above the folder of $0, read as text by `cd`.
    const shim = h.write(bin(root), 'fallow', '#!/bin/sh\nhere=$PWD\nbase=$(cd "$(dirname "$0")/.." && pwd)\ncd "$here" && exec "$base/own/fallow" "$@"\n');
    fs.chmodSync(shim, 0o755);
    fs.symlinkSync(bin(root), bin(linked));
    assertRuns(linked, cleanPath(t), 'main');
  });

  test('a node_modules folder of a worktree that links to the main checkout is allowed', (t) => {
    const { root } = h.project(t, { config: FALLOW_ON });
    const linked = path.join(temp(t), 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    program(bin(root), 'main');
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(linked, 'node_modules'));
    assertRuns(linked, cleanPath(t), 'main');
  });
});

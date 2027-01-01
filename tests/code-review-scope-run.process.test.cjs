'use strict';

// #7878: query review.scope is the three scope blocks of code-review.md as one verb.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const messagesOf = (scope) => scope.messages.join('\n');
const scopeOf = (root, text) => h.verb(root, 'review.scope', h.start(root, text).run);
const sources = (count) => Array.from({ length: count }, (_, i) => `src/f${String(i).padStart(3, '0')}.js`);

describe('#7878: review.scope', () => {
  test('--files keeps the files inside the repository and warns for each other one (row 8)', (t) => {
    const { root } = h.project(t, { sources: ['src/a.js', 'src/b.js', 'my dir/ü.js'] });
    const scope = scopeOf(root, '2 --files="src/a.js,src/missing.js,../x.js,/etc/hosts,my dir/ü.js"');
    assert.equal(scope.source, '--files override');
    assert.deepEqual(scope.files, ['my dir/ü.js', 'src/a.js']);
    const messages = messagesOf(scope);
    assert.ok(messages.includes('Warning: File not found, skipping: src/missing.js'), messages);
    for (const outside of ['../x.js', '/etc/hosts']) {
      assert.ok(messages.includes(`Error: File path outside repository, skipping: ${outside}`), messages);
    }
  });

  test('--files never takes a link that leads outside the repository (row 8)', (t) => {
    if (process.platform === 'win32') return t.skip('a file link needs a privilege on Windows');
    const { root } = h.project(t);
    const outside = createTempDir('gsd-7878-outside-');
    t.after(() => cleanup(outside));
    fs.writeFileSync(path.join(outside, 'secret.js'), 'x');
    fs.symlinkSync(path.join(outside, 'secret.js'), path.join(root, 'src', 'link.js'));
    const scope = scopeOf(root, '2 --files src/a.js,src/link.js');
    assert.deepEqual(scope.files, ['src/a.js']);
    assert.ok(messagesOf(scope).includes('outside repository, skipping: src/link.js'), messagesOf(scope));
  });

  test('--files with nothing to review fails and does not widen to the phase (row 8)', (t) => {
    const { root } = h.project(t);
    const run = h.start(root, '2 --files src/missing.js').run;
    const result = h.cli(root, ['query', 'review.scope', '--run', run]);
    assert.equal(result.exitCode, 1, result.text);
    assert.ok(result.text.includes('not falling back to phase scope'), result.text);
  });

  // #6152: the shapes of an entry of the list.
  test('an absolute path, blanks around the commas and a path with a space are accepted (row 8)', (t) => {
    const { root } = h.project(t, { sources: ['src/a.js', 'my dir/b.js'] });
    const absolute = `${root.replace(/\\/g, '/')}/src/a.js`;
    // A file of the checkout is stored relative to its top folder, however it was typed.
    assert.deepEqual(scopeOf(root, `2 --files="${absolute}"`).files, ['src/a.js']);
    assert.deepEqual(scopeOf(root, '2 --files=" src/a.js , my dir/b.js "').files, ['my dir/b.js', 'src/a.js']);
  });

  test('a list entry shaped like a node option is a path, and a list with no file is an error (row 8)', (t) => {
    const { root } = h.project(t);
    h.write(root, 'planted.js', "require('node:fs').writeFileSync('pwned', 'ran');\n");
    for (const list of ['--require=./planted.js', ',', 'src/nope.js']) {
      const run = h.start(root, `2 --files="${list}"`).run;
      const result = h.cli(root, ['query', 'review.scope', '--run', run]);
      assert.equal(result.exitCode, 1, `${list}: ${result.text}`);
      assert.ok(result.text.includes('not falling back to phase scope'), `${list}: ${result.text}`);
    }
    assert.ok(!h.exists(root, 'pwned'));
  });

  test('a missing file below a directory link that leads outside is outside, not missing (row 8)', (t) => {
    if (process.platform === 'win32') return t.skip('a directory link needs a privilege on Windows');
    const { root } = h.project(t);
    const outside = createTempDir('gsd-7878-outside-dir-');
    t.after(() => cleanup(outside));
    fs.symlinkSync(outside, path.join(root, 'link-dir'), 'dir');
    const messages = messagesOf(scopeOf(root, '2 --files src/a.js,link-dir/missing.js'));
    assert.ok(messages.includes('Error: File path outside repository, skipping: link-dir/missing.js'), messages);
    assert.ok(!messages.includes('File not found, skipping: link-dir'), messages);
  });

  test('the SUMMARY list, the files that git adds to it, and git alone (row 9)', (t) => {
    const both = h.project(t, { summary: ['src/a.js'] });
    const fromBoth = scopeOf(both.root, '2');
    assert.equal(fromBoth.source, 'SUMMARY.md');
    assert.deepEqual(fromBoth.files, ['src/a.js', 'src/b.js']);
    assert.ok(messagesOf(fromBoth).includes('SUMMARY scope was missing 1 in-scope file(s)'), messagesOf(fromBoth));
    assert.match(fromBoth.base, /^[0-9a-f]{7,}/);

    const gitOnly = h.project(t, { summary: null });
    const fromGit = scopeOf(gitOnly.root, '2');
    assert.notEqual(fromGit.source, 'SUMMARY.md');
    assert.deepEqual(fromGit.files, ['src/a.js', 'src/b.js']);
  });

  test('a commit after the last review narrows the base to it (row 9)', (t) => {
    const { root, phase } = h.project(t);
    h.write(root, `${phase}/02-REVIEW.md`, '---\nstatus: clean\n---\n');
    h.commit(root, 'docs(02): add code review report');
    const reviewed = h.git(root, 'rev-parse', 'HEAD').trim();
    h.write(root, 'src/c.js', 'x\n');
    h.commit(root, 'fix(02-01): more');
    const scope = scopeOf(root, '2');
    assert.ok(scope.files.includes('src/c.js'), scope.files.join());
    assert.ok(reviewed.startsWith(scope.base) || scope.base.startsWith(reviewed.slice(0, 7)), `${scope.base} is not ${reviewed}`);
  });

  test('an empty scope stops, and with --fix and a REVIEW.md goes to the fix (row 10)', (t) => {
    const { root, phase } = h.project(t, { sources: [], summary: null });
    assert.equal(scopeOf(root, '2').action, 'stop');
    assert.equal(scopeOf(root, '2 --fix').action, 'stop', 'no REVIEW.md to fix');
    h.write(root, `${phase}/02-REVIEW.md`, '---\nstatus: issues_found\n---\n');
    assert.equal(scopeOf(root, '2 --fix').action, 'fix');
    assert.equal(scopeOf(root, '2').action, 'stop');
    assert.ok(messagesOf(scopeOf(root, '2')).includes('No source files changed in phase 2. Skipping review.'));
  });

  test('a scope that cannot be read exits 69 (row 10)', (t) => {
    const { root } = h.project(t, { summary: null, sources: [] });
    cleanup(path.join(root, '.git'));
    const run = h.start(root, '2').run;
    const result = h.cli(root, ['query', 'review.scope', '--run', run]);
    assert.equal(result.exitCode, 69, `${result.text}\n${result.stderr}`);
  });

  test('more than 50 files warns; 50 and 49 do not (row 11)', (t) => {
    for (const [count, warns] of [[49, false], [50, false], [51, true]]) {
      const { root } = h.project(t, { sources: sources(count) });
      const scope = scopeOf(root, '2');
      assert.equal(scope.files.length, count);
      assert.equal(messagesOf(scope).includes(`${count} files is a large review scope`), warns, `${count}: ${messagesOf(scope)}`);
    }
  });

  test('--depth is used, an unknown one warns and becomes standard, and deep is lowered above 50 files (rows 5 and 11)', (t) => {
    const { root } = h.project(t);
    for (const depth of ['quick', 'standard', 'deep']) assert.equal(scopeOf(root, `2 --depth=${depth}`).depth, depth);
    assert.equal(scopeOf(root, '2').depth, 'standard');
    const unknown = scopeOf(root, '2 --depth x');
    assert.equal(unknown.depth, 'standard');
    assert.match(messagesOf(unknown), /warning/i);
    for (const [count, expected] of [[49, 'deep'], [50, 'deep'], [51, 'standard']]) {
      assert.equal(scopeOf(h.project(t, { sources: sources(count) }).root, '2 --depth deep').depth, expected, `${count}`);
    }
  });
});

const shaOf = (root, ref = 'HEAD') => h.git(root, 'rev-parse', ref).trim();
// The base that no review moves: the parent of the commit that first added the phase directory.
const phaseStartOf = (root) => shaOf(root, `${h.git(root, 'log', '--format=%H', '--grep=docs(02): plan phase').trim()}^`);
const taskCommits = (...shas) => (shas.length === 0 ? '\n' : ['', '## Task Commits', '',
  ...shas.map((sha, i) => `${i + 1}. **Task ${i + 1}: t** - \`${sha}\``), '', '## Next', ''].join('\n'));
const summaryText = (keyLines, shas = []) => ['---', 'phase: 02-b', ...keyLines, '---', '', '# Summary'].join('\n') + taskCommits(...shas);

describe('#7878: review.scope of a custom phase id', () => {
  // `init` pads AUTH-1 and API-1 both to 01. That is a name of files, and names no phase.
  for (const [other, otherId] of [['API-1-api', 'API-1'], ['01-setup', '1']]) {
    test(`the review of AUTH-1 holds only its own files beside ${other}`, (t) => {
      const { root } = h.project(t, { config: { phase_naming: 'custom' } });
      h.write(root, '.planning/ROADMAP.md', `# Roadmap\n\n## Milestone v1.0\n\n### Phase ${otherId}: Other\n**Goal:** g\n\n### Phase AUTH-1: Login\n**Goal:** g\n`);
      for (const [folder, source] of [[other, 'src/other.js'], ['AUTH-1-login', 'src/login.js']]) {
        const dir = `.planning/phases/${folder}`;
        h.write(root, `${dir}/.gitkeep`, '');
        h.commit(root, `docs: plan ${folder}`);
        // The SUMMARY lists one of the two files: the other is found by the task commit only.
        h.write(root, source, 'module.exports = 1;\n');
        h.write(root, source.replace('.js', '-more.js'), 'module.exports = 2;\n');
        h.commit(root, `feat: work of ${folder}`);
        const sha = h.git(root, 'rev-parse', '--short', 'HEAD').trim();
        h.write(root, `${dir}/01-01-SUMMARY.md`, `---\nkey-files:\n  created:\n    - ${source}\n---\n\n# Summary\n\n## Task Commits\n\n1. **Task 1: t** - \`${sha}\`\n`);
        h.commit(root, `docs: summary of ${folder}`);
      }
      assert.deepEqual(scopeOf(root, 'AUTH-1').files, ['src/login-more.js', 'src/login.js']);
    });
  }
});

describe('#7878: review.scope, a configured value in a message', () => {
  test('a depth with a direction mark is printed escaped', (t) => {
    const { root } = h.project(t, { config: { workflow: { code_review_depth: 'x\u202e' } } });
    const messages = messagesOf(scopeOf(root, '2'));
    assert.ok(messages.includes("Invalid depth 'x\\u202e'"), messages);
    assert.ok(!messages.includes('\u202e'), messages);
  });
});

describe('#7878: review.scope, the phase commits', () => {
  test('a SUMMARY that lists a part of the files is widened by the task commits (row 9)', (t) => {
    const { root, phase } = h.project(t, { summary: null });
    h.write(root, `${phase}/02-01-SUMMARY.md`, summaryText(['key-files:', '  created:', '    - src/a.js'], [shaOf(root)]));
    h.commit(root, 'docs(02-01): summary');
    const scope = scopeOf(root, '2');
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js']);
    assert.ok(messagesOf(scope).includes('SUMMARY scope was missing 1 in-scope file(s)'), messagesOf(scope));
    assert.ok(messagesOf(scope).includes('src/b.js'), messagesOf(scope));
  });

  // One folder can have two spellings: a link here, a short name such as RUNNER~1 on Windows.
  test('a project that is reached through a link misses no file that its SUMMARY lists (row 9)', (t) => {
    const { root } = h.project(t, { summary: ['src/a.js'] });
    const elsewhere = createTempDir('gsd-7878-elsewhere-');
    t.after(() => cleanup(elsewhere));
    const link = path.join(elsewhere, 'link');
    fs.symlinkSync(root, link, 'junction');
    const { run } = h.ok(elsewhere, ['--cwd', link, 'run', 'start', 'code-review', '--stdin'], { input: '2\n' }).json;
    const scope = h.ok(elsewhere, ['--cwd', link, 'query', 'review.scope', '--run', run]).json;
    assert.equal(scope.files.length, 2);
    assert.ok(messagesOf(scope).includes('SUMMARY scope was missing 1 in-scope file(s)'), messagesOf(scope));
    assert.ok(!messagesOf(scope).includes('src/a.js'), messagesOf(scope));
  });

  test('a SUMMARY name through a link below .planning takes no changed file out of the scope (row 9)', (t) => {
    for (const listed of [['.planning/lnk/a.js', 'src/b.js'], ['.planning/lnk/a.js', '.planning/lnk/b.js']]) {
      const { root } = h.project(t, { summary: listed });
      fs.symlinkSync(path.join(root, 'src'), path.join(root, '.planning', 'lnk'), 'junction');
      const scope = scopeOf(root, '2');
      assert.equal(scope.action, 'review', messagesOf(scope));
      assert.deepEqual(scope.files, ['src/a.js', 'src/b.js'], messagesOf(scope));
    }
  });

  test('the scope is the union of the task commits; a commit between them is named and stays out (row 9)', (t) => {
    const { root, phase } = h.project(t, { sources: [], summary: null });
    const add = (rel, message) => {
      h.write(root, rel, `${rel}\n`);
      h.commit(root, message);
      return shaOf(root);
    };
    const alpha = add('src/alpha.js', 'feat(02-01): add alpha');
    add('src/quick-task.js', 'fix(quick): an unrelated quick task in the phase window');
    const beta = add('src/beta.js', 'feat(02-01): add beta');
    h.write(root, `${phase}/02-01-SUMMARY.md`, summaryText(['key-files:', '  created: []'], [alpha, beta]));
    h.commit(root, 'docs(02-01): summary');
    add('src/later-phase.js', 'feat(03-01): a later phase');
    const scope = scopeOf(root, '2');
    assert.deepEqual(scope.files, ['src/alpha.js', 'src/beta.js']);
    assert.ok(messagesOf(scope).includes("NOT this phase's task commits"), messagesOf(scope));
    assert.ok(messagesOf(scope).includes('src/quick-task.js'), messagesOf(scope));
  });

  test('--files takes the phase start as base, also after a review; without it the review is the base (row 9, #6474)', (t) => {
    const { root, phase } = h.project(t);
    const phaseStart = phaseStartOf(root);
    for (const text of ['2', '2 --files src/a.js']) {
      assert.equal(shaOf(root, scopeOf(root, text).base), phaseStart, `no review yet: ${text}`);
    }
    h.write(root, `${phase}/02-REVIEW.md`, '---\nstatus: clean\n---\n');
    h.commit(root, 'docs(02): add code review report');
    const reviewed = shaOf(root);
    h.write(root, 'src/c.js', 'x\n');
    h.commit(root, 'fix(02-01): more');
    const listed = scopeOf(root, '2 --files src/a.js');
    assert.deepEqual(listed.files, ['src/a.js']);
    assert.equal(shaOf(root, listed.base), phaseStart);
    assert.ok(h.git(root, 'diff', '--name-only', `${listed.base}..HEAD`, '--', 'src/a.js').includes('src/a.js'));
    assert.equal(shaOf(root, scopeOf(root, '2').base), reviewed);
  });

  test('a first review skips no SUMMARY; after a review an unchanged one is skipped (row 9)', (t) => {
    const { root, phase } = h.project(t, { summary: ['src/a.js'] });
    const list = (n, file) => h.write(root, `${phase}/02-0${n}-SUMMARY.md`, summaryText(['key-files:', '  created:', `    - ${file}`]));
    list(2, 'src/b.js');
    h.commit(root, 'docs(02-02): summary');
    const first = scopeOf(root, '2');
    assert.deepEqual(first.files, ['src/a.js', 'src/b.js']);
    assert.ok(!messagesOf(first).includes('SUMMARY scope was missing'), messagesOf(first));

    h.write(root, `${phase}/02-REVIEW.md`, '---\nstatus: clean\n---\n');
    h.commit(root, 'docs(02): add code review report');
    h.write(root, 'src/c.js', 'x\n');
    list(3, 'src/c.js');
    h.commit(root, 'feat(02-03): more');
    assert.deepEqual(scopeOf(root, '2').files, ['src/c.js']);
  });

  test('without a committed phase directory the scope is empty, not guessed, and no base is made up (row 10)', (t) => {
    const { root } = h.project(t, { sources: [], summary: null });
    h.git(root, 'reset', '-q', '--mixed', 'HEAD~1');
    h.write(root, 'src/loose.js', 'x\n');
    const result = h.cli(root, ['query', 'review.scope', '--run', h.start(root, '2').run]);
    assert.equal(result.exitCode, 69, result.text);
    assert.ok(result.text.includes('no-summary:no-phase-start-anchor'), result.text);
  });
});

describe('#7878: review.scope, the names of a SUMMARY', () => {
  // #2666: every name is data. Hyphen keys, an em dash, parentheses, quotes, files of the root and files with no extension.
  const ROOT_FILES = ['.gitlab-ci.yml', 'AGENTS.md', 'Containerfile', 'Dockerfile', 'Justfile', 'Makefile', 'Procfile',
    'docker/Dockerfile', 'package.json', 'renovate.json', 'web/Makefile'];
  const SHELL_NAMES = ['src/$(touch pwned).js', 'src/`touch pwned2`.js', 'src/a;b.js', "src/it's.js"];

  for (const eol of ['\n', '\r\n']) {
    test(`each listed file is reviewed and nothing runs, with ${JSON.stringify(eol)} line ends (row 9, #2666)`, (t) => {
      const { root, phase } = h.project(t, { sources: ['src/a.js'], summary: null });
      const work = shaOf(root);
      const listed = [...ROOT_FILES, ...SHELL_NAMES, 'src/dash.js', 'src/paren.js', 'src/both.js', 'src/quoted.js', 'src/modified.js'];
      // CI preloads a module into each node process, and node then reads the package.json of the working folder.
      for (const file of [...listed, 'docs/decided.js', 'docs/pattern.js']) h.write(root, file, file === 'package.json' ? '{}\n' : 'x\n');
      const text = summaryText([
        'key-files:',
        '  created:',
        ...[...ROOT_FILES, ...SHELL_NAMES].map((file) => `    - ${file}`),
        '    - src/dash.js — the entry point',
        '    - src/paren.js (new file)',
        '    - src/both.js (122 lines — 17 assertions)',
        '    - "src/quoted.js"',
        '    - src/gone.js',
        '  modified:',
        '    - src/modified.js',
        'key-decisions:',
        '  - docs/decided.js',
        '  - topic/mode/date filters',
        'patterns-established:',
        '  - docs/pattern.js',
      ], [work]);
      h.write(root, `${phase}/02-01-SUMMARY.md`, text.replaceAll('\n', eol));
      h.commit(root, 'docs(02-01): summary', `${phase}/02-01-SUMMARY.md`);
      const scope = scopeOf(root, '2');
      assert.deepEqual([...scope.files].sort(), [...listed, 'src/a.js'].sort());
      assert.ok(messagesOf(scope).includes('src/gone.js'), messagesOf(scope));
      for (const marker of ['pwned', 'pwned2', 'src/pwned', 'src/pwned2']) assert.ok(!h.exists(root, marker), marker);
    });
  }

  test('a `~/` name is the file of the home directory, and a missing one is dropped and named (row 9)', (t) => {
    const { root, phase } = h.project(t, { sources: ['src/a.js'], summary: null });
    const home = createTempDir('gsd-7878-home-');
    t.after(() => cleanup(home));
    h.write(home, 'notes/kept.js', 'x\n');
    h.write(root, `${phase}/02-01-SUMMARY.md`,
      summaryText(['key-files:', '  created:', '    - ~/notes/kept.js', '    - ~/notes/gone.js'], [shaOf(root)]));
    h.commit(root, 'docs(02-01): summary');
    const run = h.start(root, '2').run;
    const scope = h.ok(root, ['query', 'review.scope', '--run', run], { home }).json;
    const slashed = scope.files.map((file) => file.replace(/\\/g, '/'));
    assert.ok(slashed.includes(`${home.replace(/\\/g, '/')}/notes/kept.js`), slashed.join());
    assert.ok(!slashed.some((file) => file.startsWith('~') || file.endsWith('gone.js')), slashed.join());
    assert.ok(messagesOf(scope).includes('gone.js'), messagesOf(scope));
  });
});

describe('#7878: review.scope, the depth rules of the config', () => {
  const rules = (depth) => ({ workflow: { code_review_depth_overrides: [{ paths: ['src'], depth }] } });

  test('a path rule sets the depth and --depth wins over it (row 5)', (t) => {
    const { root } = h.project(t, { config: rules('deep') });
    assert.equal(scopeOf(root, '2').depth, 'deep');
    assert.equal(scopeOf(root, '2 --depth quick').depth, 'quick');
  });

  test('a rule that is not valid stops the review and names the key (row 5)', (t) => {
    const { root } = h.project(t, { config: rules('x') });
    const result = h.cli(root, ['query', 'review.scope', '--run', h.start(root, '2').run]);
    assert.equal(result.exitCode, 1, result.text);
    assert.ok(`${result.text}\n${result.stderr}`.includes('workflow.code_review_depth_overrides'), result.text);
  });

  test('a configuration that cannot be read is an error, not the default depth', (t) => {
    const { root } = h.project(t);
    const { run } = h.start(root, '2');
    h.write(root, '.planning/config.json', '{ not json');
    const result = h.cli(root, ['query', 'review.scope', '--run', run]);
    assert.notEqual(result.exitCode, 0, result.text);
  });

  test('a depth of the config that is not a word is warned about, like an unknown word', (t) => {
    const { root } = h.project(t, { config: { workflow: { code_review_depth: 5 } } });
    const scope = scopeOf(root, '2');
    assert.equal(scope.depth, 'standard');
    assert.ok(messagesOf(scope).includes("Warning: Invalid depth '5'."), messagesOf(scope));
  });
});

describe('#7878: review.scope, the names it cannot keep or that lead outside', () => {
  test('a SUMMARY file outside the repository stays in the scope and is named (#2352)', (t) => {
    const outside = createTempDir('gsd-7878-outside-');
    t.after(() => cleanup(outside));
    fs.writeFileSync(path.join(outside, 'far.js'), 'x');
    const absolute = path.join(outside, 'far.js').replace(/\\/g, '/');
    const { root, phase } = h.project(t);
    const relative = path.relative(root, absolute).replace(/\\/g, '/');
    assert.ok(relative.startsWith('../'), relative);
    h.write(root, `${phase}/02-02-SUMMARY.md`, ['---', 'key-files:', '  created:', `    - ${absolute}`, `    - ${relative}`, '---', ''].join('\n'));
    const scope = scopeOf(root, '2');
    // Two spellings of one outside file give one entry, stored with its full path.
    assert.ok(scope.files.includes(absolute), scope.files.join());
    assert.ok(!scope.files.includes(relative), scope.files.join());
    assert.ok(scope.messages.includes(`File outside the repository is in the scope: ${absolute}`), messagesOf(scope));
    assert.ok(!messagesOf(scope).includes('in the scope: src/a.js'), messagesOf(scope));
  });

  test('a name with a NUL leaves the scope with a message', (t) => {
    const { root } = h.project(t, { summary: ['src/a.js', 'src/b.js'] });
    h.write(root, '.planning/phases/02-b/02-02-SUMMARY.md', ['---', 'key-files:', '  created:', '    - src/x\0.js', '---', ''].join('\n'));
    const scope = scopeOf(root, '2');
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js']);
    assert.ok(messagesOf(scope).includes('line break or NUL, skipping: "src/x\\u0000.js"'), messagesOf(scope));
  });
});

/** A linked worktree whose `.planning` is in the main checkout only, with a file that only the worktree has. */
function linkedWorktree(t, options) {
  const { root } = h.project(t, options);
  h.write(root, '.gitignore', '.planning/\nnode_modules/\n');
  h.git(root, 'rm', '-r', '-q', '--cached', '.planning');
  h.commit(root, 'chore: planning stays local');
  const parent = createTempDir('gsd-7878-linked-');
  t.after(() => cleanup(parent));
  const linked = path.join(parent, 'wt');
  h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
  h.write(linked, 'src/new.js', 'x\n');
  return { root, linked };
}

describe('#7878: review.scope, the folder of a name', () => {
  test('a linked worktree without its own .planning reviews its own files, with --files and from a SUMMARY', (t) => {
    const { linked } = linkedWorktree(t, { summary: ['src/a.js', 'src/new.js'] });
    assert.deepEqual(scopeOf(linked, '2 --files src/new.js').files, ['src/new.js']);
    const listed = scopeOf(linked, '2');
    assert.ok(listed.files.includes('src/new.js'), messagesOf(listed));
    assert.ok(!messagesOf(listed).includes('deleted files'), messagesOf(listed));
    assert.ok(!messagesOf(listed).includes('File outside the repository'), messagesOf(listed));
  });

  // #8152: the project is a folder of the repository, and the names are relative to the top folder.
  test('a project in a subfolder takes the names of the repository, with --files and from a SUMMARY', (t) => {
    const { root } = h.project(t, { sources: [], summary: null });
    fs.mkdirSync(path.join(root, 'app'));
    h.git(root, 'mv', '.planning', 'app/.planning');
    h.write(root, 'app/src/new.js', 'x\n');
    h.write(root, 'app/.planning/phases/02-b/02-01-SUMMARY.md', ['---', 'key-files:', '  created:', '    - app/src/new.js', '---', ''].join('\n'));
    h.commit(root, 'feat(02-01): work');
    const app = path.join(root, 'app');
    // Not the top folder: the answer gives full paths, so the agent opens the file that was tested.
    const full = fs.realpathSync.native(path.join(app, 'src', 'new.js')).replace(/\\/g, '/');
    assert.deepEqual(scopeOf(app, '2 --files app/src/new.js').files, [full]);
    const listed = scopeOf(app, '2');
    assert.deepEqual(listed.files, [full], messagesOf(listed));
    assert.ok(listed.files_note.includes('relative to '), listed.files_note);
    assert.ok(!messagesOf(listed).includes('deleted files'), messagesOf(listed));
  });

  test('the run record holds names of the top folder, so a file of the same name elsewhere is not taken', (t) => {
    if (process.platform === 'win32') return t.skip('a file link needs a privilege on Windows');
    const outside = createTempDir('gsd-7878-outside-');
    t.after(() => cleanup(outside));
    fs.writeFileSync(path.join(outside, 'secret.js'), 'x');
    const { root } = h.project(t, { sources: [], summary: null });
    fs.mkdirSync(path.join(root, 'app'));
    h.git(root, 'mv', '.planning', 'app/.planning');
    h.write(root, 'app/src/new.js', 'x\n');
    h.write(root, 'app/.planning/phases/02-b/02-01-SUMMARY.md', ['---', 'key-files:', '  created:', '    - src/new.js', '---', ''].join('\n'));
    h.commit(root, 'feat(02-01): work');
    fs.mkdirSync(path.join(root, 'app', 'app', 'src'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'secret.js'), path.join(root, 'app', 'app', 'src', 'new.js'));
    const app = path.join(root, 'app');
    const run = h.start(app, '2').run;
    const scope = h.verb(app, 'review.scope', run);
    assert.deepEqual(scope.files, [fs.realpathSync.native(path.join(app, 'src', 'new.js'))], messagesOf(scope));
    const stored = JSON.parse(h.read(app, `.planning/runs/${run}.json`)).state.scope.files;
    assert.deepEqual(stored, ['app/src/new.js']);
  });

  // planning.sub_repos: the shell stands in a repository of its own below the workspace.
  test('with planning.sub_repos a name of the workspace root is found from the sub-repo and from the root', (t) => {
    const { root } = h.project(t, { sources: [], summary: null, config: { planning: { sub_repos: ['backend'] } } });
    h.write(root, '.gitignore', 'backend/\n');
    h.write(root, '.planning/phases/02-b/02-01-SUMMARY.md', ['---', 'key-files:', '  created:', '    - backend/src/a.js', '---', ''].join('\n'));
    h.commit(root, 'docs(02-01): summary');
    const backend = path.join(root, 'backend');
    h.write(backend, 'src/a.js', 'x\n');
    h.git(backend, 'init', '-q');
    h.commit(backend, 'feat(02-01): work');
    // The helper makes the current folder the home, and no project is looked for above the home.
    const home = createTempDir('gsd-7878-home-');
    t.after(() => cleanup(home));
    for (const [cwd, name] of [[backend, 'src/a.js'], [root, 'backend/src/a.js']]) {
      for (const text of ['2', '2 --files backend/src/a.js']) {
        const run = h.ok(cwd, ['run', 'start', 'code-review', '--stdin'], { input: `${text}\n`, home }).json.run;
        const scope = h.ok(cwd, ['query', 'review.scope', '--run', run], { home }).json;
        assert.ok(scope.files.includes(name), `${cwd} ${text}: ${scope.files.join()}\n${messagesOf(scope)}`);
      }
    }
  });

  // #7888: only the sub-repo of the worktree is read there. `web` has its own repository, `plain` has none (#8113).
  test('in a linked worktree of a sub-repo a name below that sub-repo is the file of the worktree', (t) => {
    const names = ['backend/src/a.js', 'backend/src/new.js', 'web/src/w.js', 'plain/p.js'];
    const { root } = h.project(t, { sources: [], summary: null, config: { planning: { sub_repos: ['backend', 'web', 'plain'] } } });
    // Outside the phase commit, which would put the file in the scope.
    h.write(root, '.gitignore', 'backend/\nweb/\n');
    h.commit(root, 'chore: ignore the sub-repos');
    h.write(root, 'plain/p.js', 'x\n');
    h.write(root, '.planning/phases/02-b/02-01-SUMMARY.md', ['---', 'key-files:', '  created:', ...names.map((name) => `    - ${name}`), '---', ''].join('\n'));
    h.commit(root, 'docs(02-01): summary');
    for (const [folder, file] of [['backend', 'src/a.js'], ['web', 'src/w.js']]) {
      h.write(path.join(root, folder), file, 'x\n');
      h.git(path.join(root, folder), 'init', '-q');
      h.commit(path.join(root, folder), 'chore: base');
    }
    const parent = createTempDir('gsd-7888-sub-tree-');
    const home = createTempDir('gsd-7888-home-');
    t.after(() => { cleanup(parent); cleanup(home); });
    const tree = path.join(parent, 'wt');
    h.git(path.join(root, 'backend'), 'worktree', 'add', '-q', tree, '-b', 'feature');
    h.write(tree, 'src/new.js', 'x\n');
    h.commit(tree, 'feat(02-01): work');

    const full = (rel) => fs.realpathSync.native(path.join(root, rel)).replace(/\\/g, '/');
    for (const [text, wanted] of [
      // Names of the worktree are relative to its top folder; the other files are outside it and keep full paths.
      ['2', ['src/a.js', 'src/new.js', full('web/src/w.js'), full('plain/p.js')]],
      ['2 --files backend/src/new.js', ['src/new.js']],
    ]) {
      const run = h.ok(tree, ['run', 'start', 'code-review', '--stdin'], { input: `${text}\n`, home }).json.run;
      const scope = h.ok(tree, ['query', 'review.scope', '--run', run], { home }).json;
      assert.deepEqual([...scope.files].sort(), [...wanted].sort(), `${text}\n${messagesOf(scope)}`);
    }
  });

  test('a Git Bash drive name is stored in the form of the system (#5519)', () => {
    const { nativeDrive, locateFile } = require('../gsd-core/bin/lib/review-run.cjs');
    const name = nativeDrive('/c/R/src/a.js', path.win32);
    assert.equal(name, 'C:/R/src/a.js');
    const only = (wanted) => (file) => file === wanted;
    assert.equal(locateFile('/c/R/src/a.js', ['C:\\other'], path.win32, only('C:\\R\\src\\a.js')), 'C:\\R\\src\\a.js');
    // The first folder that has the file wins, and a name that no folder has stays in the first one.
    const folders = ['C:\\cur', 'C:\\project', 'C:\\top'];
    assert.equal(locateFile('src/a.js', folders, path.win32, only('C:\\top\\src\\a.js')), 'C:\\top\\src\\a.js');
    assert.equal(locateFile('src/a.js', folders, path.win32, () => true), 'C:\\cur\\src\\a.js');
    assert.equal(locateFile('src/a.js', folders, path.win32, () => false), 'C:\\cur\\src\\a.js');
  });

  test('on Windows, a --files name in the Git Bash form is reviewed', (t) => {
    if (process.platform !== 'win32') return t.skip('the Git Bash form of a drive is a Windows name');
    const { root } = h.project(t);
    const native = `${root.replace(/\\/g, '/')}/src/a.js`;
    const typed = native.replace(/^([a-zA-Z]):/, (_match, drive) => `/${drive.toLowerCase()}`);
    const scope = scopeOf(root, `2 --files="${typed}"`);
    assert.deepEqual([scope.action, scope.files], ['review', ['src/a.js']], messagesOf(scope));
  });
});

/** A project in the folder `app/` of the repository, with phase 2 and a SUMMARY that lists `listed`. */
function subfolderProject(t, listed) {
  const { root } = h.project(t, { sources: [], summary: null });
  fs.mkdirSync(path.join(root, 'app'));
  h.git(root, 'mv', '.planning', 'app/.planning');
  h.write(root, 'app/src/new.js', 'x\n');
  h.write(root, 'app/.planning/phases/02-b/02-01-SUMMARY.md', ['---', 'key-files:', '  created:', ...listed.map((name) => `    - ${name}`), '---', ''].join('\n'));
  h.commit(root, 'feat(02-01): work');
  return { root, app: path.join(root, 'app') };
}

describe('#7878: one name and one rule for each file', () => {
  const full = (file) => fs.realpathSync.native(file).replace(/\\/g, '/');

  test('a planning file stays out, however its name is given', (t) => {
    const names = ['app/.planning/ROADMAP.md', '.planning/ROADMAP.md', 'src/new.js'];
    const { app } = subfolderProject(t, names);
    for (const text of ['2', `2 --files=${names.join(',')}`]) {
      const scope = scopeOf(app, text);
      assert.deepEqual(scope.files, [full(path.join(app, 'src', 'new.js'))], messagesOf(scope));
    }
  });

  test('a name of git that starts with ~ is a path of the checkout, never the home folder', (t) => {
    const { root } = h.project(t, { sources: ['~/x.js'], summary: null });
    const scope = scopeOf(root, '2');
    assert.deepEqual(scope.files, ['./~/x.js'], messagesOf(scope));
  });

  test('--files with a name that two folders have says which file is taken', (t) => {
    const { root, app } = subfolderProject(t, ['src/new.js']);
    h.write(root, 'src/new.js', 'top\n');
    const scope = scopeOf(app, '2 --files src/new.js');
    assert.ok(messagesOf(scope).includes('--files src/new.js: two files have this name, and app/src/new.js is taken'), messagesOf(scope));
  });

  test('--files says the number of files one time, after the planning and deleted files are out', (t) => {
    const { root } = h.project(t);
    const scope = scopeOf(root, '2 --files src/a.js,.planning/ROADMAP.md');
    assert.deepEqual(scope.messages.filter((line) => line.startsWith('File scope:')), ['File scope: 1 files from --files override'], messagesOf(scope));
  });

  test('the note for the reviewer covers the list and the line of each finding', (t) => {
    const { app } = subfolderProject(t, ['src/new.js']);
    const note = scopeOf(app, '2').files_note;
    assert.ok(note.startsWith('In REVIEW.md, write each file relative to '), note);
    assert.ok(note.includes('files_reviewed_list') && note.includes('**File:**'), note);
  });

  test('the files of REVIEW.md get their stored form, and an outside file its note', (t) => {
    const outside = createTempDir('gsd-7878-outside-');
    t.after(() => cleanup(outside));
    fs.writeFileSync(path.join(outside, 'far.js'), 'x');
    const far = path.join(outside, 'far.js').replace(/\\/g, '/');
    const { root, phase } = h.project(t);
    h.write(root, `${phase}/02-REVIEW.md`, ['---', 'status: issues_found', 'files_reviewed_list:', '  - ./src/a.js', `  - ${far}`, '---', '', '### CR-01: x', ''].join('\n'));
    const answer = h.verb(root, 'review.fix-start', h.start(root, '2 --fix').run);
    assert.deepEqual(answer.files, ['src/a.js', far]);
    assert.ok(answer.messages.includes(`File outside the repository is in the scope: ${far}`), messagesOf(answer));
  });

  test('a depth rule gives the same depth from each folder of a sub-repo workspace', (t) => {
    const config = { planning: { sub_repos: ['backend'] }, workflow: { code_review_depth_overrides: [{ paths: ['backend'], depth: 'deep' }] } };
    const { root } = h.project(t, { sources: [], summary: null, config });
    h.write(root, '.gitignore', 'backend/\n');
    const backend = path.join(root, 'backend');
    h.write(backend, 'src/a.js', 'x\n');
    h.git(backend, 'init', '-q');
    h.commit(backend, 'feat(02-01): work');
    const home = createTempDir('gsd-7878-home-');
    t.after(() => cleanup(home));
    for (const cwd of [root, backend]) {
      const run = h.ok(cwd, ['run', 'start', 'code-review', '--stdin'], { input: '2 --files backend/src/a.js\n', home }).json.run;
      assert.equal(h.ok(cwd, ['query', 'review.scope', '--run', run], { home }).json.depth, 'deep', cwd);
    }
  });

  test('a depth rule names a file of another sub-repo also when the workspace is reached through a link', (t) => {
    const config = { planning: { sub_repos: ['backend', 'frontend'] }, workflow: { code_review_depth: 'quick', code_review_depth_overrides: [{ paths: ['frontend'], depth: 'deep' }] } };
    const { root } = h.project(t, { sources: [], summary: null, config });
    for (const name of ['backend', 'frontend']) {
      h.write(root, `${name}/src/a.js`, 'x\n');
      h.git(path.join(root, name), 'init', '-q');
      h.commit(path.join(root, name), 'feat(02-01): work');
    }
    const elsewhere = createTempDir('gsd-7878-elsewhere-');
    t.after(() => cleanup(elsewhere));
    const link = path.join(elsewhere, 'link');
    fs.symlinkSync(root, link, 'junction');
    for (const workspace of [root, link]) {
      const at = ['--cwd', path.join(workspace, 'backend')];
      const { run } = h.ok(elsewhere, [...at, 'run', 'start', 'code-review', '--stdin'], { input: '2 --files frontend/src/a.js\n' }).json;
      const scope = h.ok(elsewhere, [...at, 'query', 'review.scope', '--run', run]).json;
      assert.equal(scope.depth, 'deep', `${workspace}: ${messagesOf(scope)}`);
    }
  });

  test('from a sub-repo, a depth rule names a link of the project, and git names a file that a SUMMARY lists through a link', (t) => {
    const config = { planning: { sub_repos: ['backend', 'frontend'] }, workflow: { code_review_depth: 'quick', code_review_depth_overrides: [{ paths: ['shared'], depth: 'deep' }] } };
    const { root, phase } = h.project(t, { sources: [], summary: null, config });
    h.write(root, '.gitignore', 'backend/\nfrontend/\n');
    for (const name of ['backend', 'frontend']) {
      h.write(root, `${name}/src/a.js`, 'x\n');
      h.git(path.join(root, name), 'init', '-q');
      h.commit(path.join(root, name), 'feat(02-01): work');
    }
    const outside = createTempDir('gsd-7878-outside-');
    t.after(() => cleanup(outside));
    h.write(outside, 'e.js', 'x\n');
    fs.symlinkSync(outside, path.join(root, 'shared'), 'junction');
    fs.symlinkSync(path.join(root, 'frontend', 'src'), path.join(root, 'low'), 'junction');
    const sha = h.git(path.join(root, 'frontend'), 'rev-parse', '--short', 'HEAD').trim();
    h.write(root, `${phase}/02-01-SUMMARY.md`, `---\nkey-files:\n  created:\n    - low/a.js\n    - shared/e.js\n---\n\n# Summary\n\n## Task Commits\n\n1. **Task 1: t** - \`${sha}\`\n`);
    h.commit(root, 'docs(02-01): summary', phase);
    // The search for the project stops at the home folder, so that is not the sub-repo here.
    const home = createTempDir('gsd-7878-home-');
    t.after(() => cleanup(home));
    const backend = path.join(root, 'backend');
    const { run } = h.ok(backend, ['run', 'start', 'code-review', '--stdin'], { input: '2\n', home }).json;
    const scope = h.ok(backend, ['query', 'review.scope', '--run', run], { home }).json;
    assert.equal(scope.depth, 'deep', messagesOf(scope));
    // The files outside the sub-repo of the shell have full paths.
    const others = scope.files.filter((file) => path.isAbsolute(file)).map((file) => file.split('/').slice(-3).join('/')).sort();
    assert.equal(others.length, 2, messagesOf(scope));
    assert.equal(others[0], 'frontend/src/a.js', messagesOf(scope));
    assert.ok(others[1].endsWith('/shared/e.js'), messagesOf(scope));
  });

  test('a deleted file that the SUMMARY and git name is counted one time', (t) => {
    if (process.platform === 'win32') return t.skip('a file link needs a privilege on Windows');
    const { root } = h.project(t, { sources: ['src/a.js'], summary: ['src/pkg.js', 'src/a.js'] });
    fs.mkdirSync(path.join(root, 'd'));
    fs.symlinkSync('../d', path.join(root, 'src', 'pkg.js'));
    h.commit(root, 'feat(02-01): a link to a folder');
    const scope = scopeOf(root, '2');
    assert.ok(scope.messages.includes('Filtered 1 deleted files from review scope:'), messagesOf(scope));
    assert.deepEqual(scope.files, ['src/a.js']);
  });

  test('each filtered planning file is named', (t) => {
    const { root } = h.project(t);
    const scope = scopeOf(root, '2 --files src/a.js,.planning/ROADMAP.md,.planning/STATE.md');
    const at = scope.messages.indexOf('Filtered 2 planning files from review scope:');
    assert.deepEqual(scope.messages.slice(at + 1, at + 3), ['  - .planning/ROADMAP.md', '  - .planning/STATE.md'], messagesOf(scope));
  });

  test('a source file that a link leads into .planning stays in the scope', (t) => {
    const { root } = h.project(t);
    h.write(root, '.planning/lib/evil.js', 'x\n');
    fs.symlinkSync(path.join(root, '.planning', 'lib'), path.join(root, 'src', 'lib'), 'junction');
    const scope = scopeOf(root, '2 --files src/lib/evil.js');
    assert.equal(scope.files.length, 1, messagesOf(scope));
    assert.ok(scope.files[0].endsWith('/evil.js'), scope.files[0]);
  });

  test('a file of a .planning that is a link to a folder outside is a planning file', (t) => {
    const outside = createTempDir('gsd-7878-planning-');
    t.after(() => cleanup(outside));
    const { root } = h.project(t);
    h.write(root, '.planning/notes.md', 'n\n');
    fs.renameSync(path.join(root, '.planning'), path.join(outside, 'planning'));
    fs.symlinkSync(path.join(outside, 'planning'), path.join(root, '.planning'), 'junction');
    h.commit(root, 'chore: planning is elsewhere');
    const scope = scopeOf(root, '2 --files src/a.js,.planning/notes.md');
    assert.deepEqual(scope.files, ['src/a.js'], messagesOf(scope));
    assert.ok(scope.messages.includes('  - .planning/notes.md'), messagesOf(scope));
    assert.ok(!messagesOf(scope).includes('outside repository'), messagesOf(scope));
  });

  test('from a linked worktree, a planning file of the main checkout is a planning file', (t) => {
    const { root, phase } = h.project(t);
    h.write(root, '.gitignore', '.planning/\n');
    h.git(root, 'rm', '-r', '-q', '--cached', '.planning');
    h.commit(root, 'chore: planning stays local');
    const parent = createTempDir('gsd-7878-linked-');
    t.after(() => cleanup(parent));
    const linked = path.join(parent, 'wt');
    h.git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
    const roadmap = full(path.join(root, '.planning', 'ROADMAP.md'));
    h.write(root, `${phase}/02-01-SUMMARY.md`, ['---', 'key-files:', '  created:', '    - src/a.js', `    - ${roadmap}`, '---', ''].join('\n'));
    const scope = scopeOf(linked, '2');
    assert.ok(!scope.files.some((file) => file.endsWith('ROADMAP.md')), messagesOf(scope));
    assert.ok(scope.messages.includes(`  - ${roadmap}`), messagesOf(scope));
  });

  test('a name that starts with - is stored as a path, like one that starts with ~', (t) => {
    const { root } = h.project(t, { sources: ['-x.js'], summary: null });
    const scope = scopeOf(root, '2');
    assert.deepEqual(scope.files, ['./-x.js'], messagesOf(scope));
  });

  test('the answers that can end a run say whether a finish is owed', (t) => {
    const { root, phase } = h.project(t);
    h.write(root, `${phase}/02-REVIEW.md`, ['---', 'status: issues_found', 'files_reviewed_list:', '  - src/a.js', '---', '', '### CR-01: x', ''].join('\n'));
    const { run } = h.start(root, '2 --fix');
    assert.equal(h.verb(root, 'init.code-review', run).finish_owed, false);
    assert.equal(h.verb(root, 'review.scope', run).finish_owed, false);
    h.verb(root, 'review.fix-start', run);
    assert.equal(h.verb(root, 'init.code-review', run).finish_owed, true);
    assert.equal(h.verb(root, 'review.scope', run).finish_owed, true);
  });
});

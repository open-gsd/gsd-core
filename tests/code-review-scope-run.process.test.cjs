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
    assert.deepEqual(scopeOf(root, `2 --files="${absolute}"`).files, [absolute]);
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
    if (result.exitCode === 0) {
      assert.equal(result.json.action, 'stop');
      assert.deepEqual(result.json.files, []);
      assert.ok(!result.json.base, result.json.base);
    } else {
      assert.equal(result.exitCode, 69, result.text);
    }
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
      for (const file of [...listed, 'docs/decided.js', 'docs/pattern.js']) h.write(root, file, 'x\n');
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
    for (const name of [absolute, relative]) {
      assert.ok(scope.files.includes(name), name);
      assert.ok(scope.messages.includes(`File outside the repository is in the scope: ${name}`), messagesOf(scope));
    }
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

// A folder that became a link does not say what its report was named, so the run records its evidence.
describe('#7878: the lane evidence of a run whose phase folder is now a link', { skip: h.BASH_SKIP }, () => {
  // [typed, the number in the ROADMAP, the folder, the configuration]
  const CASES = [
    ['2', '2', 'proj-2-x', {}],
    ['3a', '3A', '03A-login', {}],
    ['AUTH-1', 'AUTH-1', 'AUTH-1-login', { phase_naming: 'custom' }],
    ['CK-05', '05', 'CK-05-login', { project_code: 'CK' }],
  ];
  const roadmapOf = (number) => `# Roadmap\n\n## Milestone v1.0\n\n### Phase ${number}: Login\n**Goal:** g\n`;
  const link = (root, target) => fs.symlinkSync(path.join(root, 'gone'), target, 'junction');

  for (const [typed, number, folder, config] of CASES) {
    for (const verb of [['query', 'review.start'], ['lane-evidence-clear']]) {
      test(`${verb.at(-1)} removes the evidence of ${typed} in ${folder}, and no other`, (t) => {
        const { root, phase: unused } = h.project(t, { sources: [], summary: null, config });
        cleanup(path.join(root, unused));
        h.write(root, '.planning/ROADMAP.md', roadmapOf(number));
        const phase = `.planning/phases/${folder}`;
        h.write(root, `${phase}/.gitkeep`, '');
        h.commit(root, 'docs: plan the phase');
        h.write(root, 'src/a.js', 'module.exports = 1;\n');
        h.commit(root, 'feat: work');
        const tmp = createTempDir('gsd-7878-tmp-');
        t.after(() => cleanup(tmp));
        const stub = path.join(root, 'stub');
        fs.mkdirSync(stub);
        fs.writeFileSync(path.join(stub, 'codex'), '#!/bin/sh\ncat >/dev/null 2>&1\necho "## Review"\necho ok\n', { mode: 0o755 });
        const env = { TMPDIR: tmp, PATH: `${stub}${path.delimiter}${process.env.PATH}` };
        const states = () => fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lane-evidence-')).sort();

        h.ok(root, ['lane-evidence-persist', 'other/REVIEW.md', 'XyZ789', 'auto'], { env, input: 'other\n' });
        const others = states();
        const { run } = h.start(root, `${typed} --codex --files src/a.js`);
        h.verb(root, 'review.scope', run);
        h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
        assert.equal(states().length, 2, 'the dispatch saved the evidence');

        cleanup(path.join(root, phase));
        link(root, path.join(root, phase));
        const result = h.cli(root, [...verb, '--run', run], { env });
        // review.start refuses the link; the clear verb only removes.
        assert.equal(result.exitCode === 0, verb[0] === 'lane-evidence-clear', result.text);
        assert.deepEqual(states(), others);
      });
    }
  }

  test('a custom id without a folder is not found, whatever link has its file prefix', (t) => {
    const { root } = h.project(t, { config: { phase_naming: 'custom' } });
    h.write(root, '.planning/ROADMAP.md', roadmapOf('AUTH-1'));
    link(root, path.join(root, '.planning', 'phases', '01-setup'));
    const { run } = h.start(root, 'AUTH-1');
    const result = h.cli(root, ['query', 'review.scope', '--run', run]);
    assert.notEqual(result.exitCode, 0, result.text);
    assert.ok(result.text.includes('Phase AUTH-1 not found'), result.text);
    assert.ok(!result.text.includes('01-setup'), result.text);
  });
});

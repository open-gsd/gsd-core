'use strict';

// #7878: query review.scope is the three scope blocks of code-review.md as one verb.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { platformSkip } = require('./helpers/bash-probe.cjs');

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
    if (process.platform === 'win32') return platformSkip(t, 'a file link needs a privilege on Windows');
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

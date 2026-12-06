'use strict';

/**
 * #6937 (ADR-4908 section 3): `template`, `frontmatter`, `research-store`, `research-plan` and `verify-path-exists` are in the dispatcher's
 * SKIP_ROOT_RESOLUTION set, so their `cwd` is the directory the command was invoked from, not the project root that owns `.planning`
 * (#2844). Their library functions now take a ProjectContext; the dispatcher hands them the context of that invoking directory, so a
 * relative file argument still resolves against the subdirectory the command runs in, exactly as before.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

describe('commands in SKIP_ROOT_RESOLUTION keep the invoking directory as their root (#6937)', () => {
  test('frontmatter get resolves a relative file against the subdirectory it runs in', () => {
    const dir = createTempProject('gsd-6937-skip-fm-');
    try {
      const sub = path.join(dir, 'sub');
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, 'note.md'), '---\nkey: value\n---\nbody\n');
      const fromSub = runGsdTools(['frontmatter', 'get', 'note.md', '--field', 'key'], sub);
      assert.ok(fromSub.success, fromSub.error);
      assert.match(fromSub.output, /value/);
      const fromRoot = runGsdTools(['frontmatter', 'get', 'note.md', '--field', 'key'], dir);
      assert.ok(!fromRoot.success || !/value/.test(fromRoot.output), 'the file lives in sub/, not at the project root');
    } finally {
      cleanup(dir);
    }
  });

  test('verify-path-exists resolves a relative path against the subdirectory it runs in', () => {
    const dir = createTempProject('gsd-6937-skip-vpe-');
    try {
      const sub = path.join(dir, 'sub');
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, 'note.md'), 'x\n');
      const fromSub = runGsdTools(['verify-path-exists', 'note.md'], sub);
      assert.ok(fromSub.success, fromSub.error);
      assert.equal(JSON.parse(fromSub.output).exists, true);
      const fromRoot = runGsdTools(['verify-path-exists', 'note.md'], dir);
      assert.ok(fromRoot.success, fromRoot.error);
      assert.equal(JSON.parse(fromRoot.output).exists, false);
    } finally {
      cleanup(dir);
    }
  });
});

/**
 * #6898 (ADR-4908 section 3): `legacyDispatchCwd` and the dispatcher `cwd` remap are deleted. The file-path verbs above keep
 * the invoking directory as their base; the project-scoped commands and the workstream-pointer bootstrap take
 * `ctx.projectRoot`, so a run from a subdirectory reads the project's `.planning/` instead of `<subdir>/.planning/`.
 */
describe('project-scoped commands and the workstream pointer use the project root from a subdirectory (#6898)', () => {
  const KEY = 'a'.repeat(64);
  const PUT = ['research-store', 'put', KEY, '--content', 'x', '--source', 's', '--provider', 'p', '--confidence', 'high', '--kind', 'k'];

  test('research-store put from a subdirectory writes under the project .planning', () => {
    const dir = createTempProject('gsd-6898-store-');
    try {
      const sub = path.join(dir, 'sub');
      fs.mkdirSync(sub);
      const put = runGsdTools(PUT, sub);
      assert.ok(put.success, put.error);
      const entry = path.join(dir, '.planning', 'research', '.cache', `${KEY}.json`);
      assert.ok(fs.existsSync(entry), 'the entry lands in the project .planning');
      assert.equal(fs.existsSync(path.join(sub, '.planning')), false, 'no .planning is created in the subdirectory');
      const got = runGsdTools(['research-store', 'get', KEY], sub);
      assert.ok(got.success, got.error);
      const result = JSON.parse(got.output);
      assert.equal(result.hit, true);
      assert.equal(result.entry.content, 'x');
    } finally {
      cleanup(dir);
    }
  });

  test('the active workstream applies from a subdirectory as it does from the project root', () => {
    const dir = createTempProject('gsd-6898-ws-');
    try {
      const sub = path.join(dir, 'sub');
      fs.mkdirSync(sub);
      assert.ok(runGsdTools(['workstream', 'create', 'alpha'], dir).success);
      assert.ok(runGsdTools(['workstream', 'set', 'alpha'], dir).success);
      fs.writeFileSync(path.join(dir, '.planning', 'workstreams', 'alpha', 'config.json'), JSON.stringify({ workflow: { research: false } }));
      const fromRoot = runGsdTools(['config-get', 'workflow.research'], dir);
      const fromSub = runGsdTools(['config-get', 'workflow.research'], sub);
      assert.ok(fromRoot.success && fromSub.success, fromRoot.error || fromSub.error);
      assert.equal(fromRoot.output.trim(), 'false', 'the workstream config applies from the project root');
      assert.equal(fromSub.output.trim(), fromRoot.output.trim(), 'and from a subdirectory');
    } finally {
      cleanup(dir);
    }
  });
});

/**
 * #6898: a linked worktree that owns no `.planning/` used to have its skip-list `cwd` remapped to the main checkout. The
 * file-path verbs now resolve against the directory they are invoked from, and the project-scoped commands use the project
 * root (the main checkout here, through the resolver's main-checkout fallback).
 */
describe('linked worktree without its own .planning (#6898)', () => {
  const { runGit, assertSeamExit } = require('./helpers/process-seam.cjs');
  const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const gitIn = (cwd, ...args) => {
    const r = runGit(['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV });
    assertSeamExit(assert, r);
    return r;
  };

  function linkedWorktree() {
    const main = fs.realpathSync(createTempProject('gsd-6898-linked-'));
    gitIn(main, 'init', '-q');
    fs.writeFileSync(path.join(main, 'README.md'), 'x\n');
    gitIn(main, 'add', 'README.md');
    gitIn(main, 'commit', '-q', '-m', 'init');
    const wt = path.join(path.dirname(main), `${path.basename(main)}-wt`);
    gitIn(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
    return { main, wt };
  }

  test('verify-path-exists resolves a relative path against the linked worktree it runs in', () => {
    const { main, wt } = linkedWorktree();
    try {
      fs.writeFileSync(path.join(wt, 'only-here.md'), 'x\n');
      const result = runGsdTools(['verify-path-exists', 'only-here.md'], wt);
      assert.ok(result.success, result.error);
      assert.equal(JSON.parse(result.output).exists, true);
    } finally {
      cleanup(wt);
      cleanup(main);
    }
  });

  test('frontmatter get reads a file that lives in the linked worktree', () => {
    const { main, wt } = linkedWorktree();
    try {
      fs.writeFileSync(path.join(wt, 'note.md'), '---\nkey: value\n---\nbody\n');
      const result = runGsdTools(['frontmatter', 'get', 'note.md', '--field', 'key'], wt);
      assert.ok(result.success, result.error);
      assert.match(result.output, /value/);
    } finally {
      cleanup(wt);
      cleanup(main);
    }
  });

  test('research-store put from the linked worktree writes under the project .planning of the main checkout', () => {
    const { main, wt } = linkedWorktree();
    try {
      const key = 'b'.repeat(64);
      const put = runGsdTools(['research-store', 'put', key, '--content', 'x', '--source', 's', '--provider', 'p', '--confidence', 'high', '--kind', 'k'], wt);
      assert.ok(put.success, put.error);
      assert.ok(fs.existsSync(path.join(main, '.planning', 'research', '.cache', `${key}.json`)), 'the entry lands in the project .planning');
      assert.equal(fs.existsSync(path.join(wt, '.planning')), false, 'no .planning is created in the linked worktree');
    } finally {
      cleanup(wt);
      cleanup(main);
    }
  });
});

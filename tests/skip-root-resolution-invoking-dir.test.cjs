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
      assert.equal(JSON.parse(got.output).content, 'x');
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

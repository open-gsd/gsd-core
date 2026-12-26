/**
 * Regression test for #1750: orphaned hook files from removed features
 * (e.g., gsd-intel-*.js) should NOT be flagged as stale by gsd-check-update.js.
 *
 * The stale hooks scanner should only check hooks that are part of the current
 * distribution, not every gsd-*.js file in the hooks directory.
 *
 * Migration note (#455): previously used fs.readFileSync + regex on the worker
 * and build-hooks source to extract arrays. Now imports typed exports directly:
 *   - hooks/managed-hooks-registry.cjs  → MANAGED_HOOKS
 *   - scripts/build-hooks.js            → HOOKS_TO_COPY
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { cleanup } = require('./helpers.cjs');
const { homePair } = require('./helpers/isolated-env.cjs');
const { FIXTURE_HOOK_TIMEOUT_SECONDS } = require('./helpers/timeouts.cjs');
const { copyRuntimeFixture, runMinimalInstall } = require('./helpers/install-shared.cjs');
const hooksSurface = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

const CHECK_UPDATE_PATH = path.join(__dirname, '..', 'hooks', 'gsd-check-update.js');
const WORKER_PATH = path.join(__dirname, '..', 'hooks', 'gsd-check-update-worker.js');
const HOOKS_DIR = path.join(__dirname, '..', 'hooks');

// Typed imports — no source-grep needed (#455)
const { MANAGED_HOOKS } = require(path.join(HOOKS_DIR, 'managed-hooks-registry.cjs'));
const { HOOKS_TO_COPY, HOOKS_SUBDIRS_TO_COPY } = require(path.join(__dirname, '..', 'scripts', 'build-hooks.js'));

describe('orphaned hooks stale detection (#1750)', () => {
  test('MANAGED_HOOKS is an array and does not use a broad gsd-* wildcard', () => {
    // The scanner must reference a known set of managed hook filenames,
    // not a broad startsWith('gsd-') filter that catches orphaned files.
    assert.ok(Array.isArray(MANAGED_HOOKS), 'MANAGED_HOOKS must be an array');
    // Each entry is a concrete filename string — no glob/wildcard patterns
    for (const entry of MANAGED_HOOKS) {
      assert.ok(typeof entry === 'string', `MANAGED_HOOKS entry must be a string, got ${typeof entry}`);
      assert.ok(!entry.includes('*'), `MANAGED_HOOKS entry '${entry}' must not contain wildcards`);
      assert.ok(entry.startsWith('gsd-'), `MANAGED_HOOKS entry '${entry}' must start with gsd-`);
    }
  });

  test('gsd-check-update-worker.js imports managed-hooks-registry.cjs (not inline array)', () => {
    // allow-test-rule: structural-regression-guard (#3545) — presence of a
    // require() wire-up and absence of a reintroduced inline array are source
    // structure facts, not runtime behavior; see file header.
    const content = fs.readFileSync(WORKER_PATH, 'utf8');
    assert.ok(
      content.includes('managed-hooks-registry.cjs'),
      'gsd-check-update-worker.js must require managed-hooks-registry.cjs'
    );
    // The inline MANAGED_HOOKS array must no longer be in the worker
    assert.ok(
      !content.includes('const MANAGED_HOOKS = ['),
      'gsd-check-update-worker.js must not define MANAGED_HOOKS inline — it should import from managed-hooks-registry.cjs'
    );
  });

  test('gsd-check-update.js spawns the worker by file path (not inline -e code)', () => {
    // allow-test-rule: structural-regression-guard (#3545) — spawn-target
    // wiring and absence of inline `-e` code are source structure facts, not
    // runtime behavior; see file header.
    const content = fs.readFileSync(CHECK_UPDATE_PATH, 'utf8');
    assert.ok(
      content.includes('gsd-check-update-worker.js'),
      'gsd-check-update.js must reference gsd-check-update-worker.js as the spawn target'
    );
    assert.ok(
      !content.includes("'-e'"),
      'gsd-check-update.js must not use node -e inline code (logic moved to worker file)'
    );
  });

  test('MANAGED_HOOKS includes each JS hook from HOOKS_TO_COPY', () => {
    assert.ok(Array.isArray(HOOKS_TO_COPY), 'HOOKS_TO_COPY must be an array');
    const jsHooks = HOOKS_TO_COPY.filter(h => h.endsWith('.js'));
    assert.ok(jsHooks.length >= 5, `expected at least 5 JS hooks in HOOKS_TO_COPY, got ${jsHooks.length}`);

    for (const hook of jsHooks) {
      assert.ok(
        MANAGED_HOOKS.includes(hook),
        `MANAGED_HOOKS should include '${hook}' from HOOKS_TO_COPY`
      );
    }
  });

  test('MANAGED_HOOKS is a superset of all gsd-* hooks in HOOKS_TO_COPY (all extensions)', () => {
    // Every hook-named file in HOOKS_TO_COPY (matching the gsd-* naming pattern
    // that the registry governs, regardless of extension) must appear in MANAGED_HOOKS.
    // Non-hook support files like managed-hooks-registry.cjs are intentionally
    // excluded from this check because they are not themselves hooks.
    // This catches missing .sh entries as well as .js entries.
    assert.ok(Array.isArray(HOOKS_TO_COPY), 'HOOKS_TO_COPY must be an array');
    const gsdHooks = HOOKS_TO_COPY.filter(h => h.startsWith('gsd-'));
    assert.ok(gsdHooks.length >= 5, `expected at least 5 gsd-* hooks in HOOKS_TO_COPY, got ${gsdHooks.length}`);

    for (const hook of gsdHooks) {
      assert.ok(
        MANAGED_HOOKS.includes(hook),
        `MANAGED_HOOKS should include '${hook}' (from HOOKS_TO_COPY) — add it to hooks/managed-hooks-registry.cjs`
      );
    }
  });

  test('orphaned hook filenames are NOT in MANAGED_HOOKS', () => {
    const orphanedHooks = [
      'gsd-intel-index.js',
      'gsd-intel-prune.js',
      'gsd-intel-session.js',
    ];

    for (const orphan of orphanedHooks) {
      assert.ok(
        !MANAGED_HOOKS.includes(orphan),
        `orphaned hook '${orphan}' must NOT be in MANAGED_HOOKS`
      );
    }
  });

  test('every same-dir require() target of a shipped hook is itself shipped (#606)', () => {
    // Regression guard for #606: gsd-check-update-worker.js does
    // require('./managed-hooks-registry.cjs'), but that sibling was missing from
    // HOOKS_TO_COPY, so the installer never placed it next to the worker and the
    // background worker crashed at runtime with "Cannot find module". The fix added
    // the file to HOOKS_TO_COPY; this guard fails if any shipped hook ever again
    // requires a same-directory file that the installer would not ship.
    //
    // Scope: only *same-directory* relative requires — require('./x') and
    // require('./subdir/x'). A require('../...') target reaches out of the hooks/
    // dir into sibling package dirs (e.g. gsd-core/) whose shipping is governed
    // by package.json "files", not by this allowlist, so it is out of scope here.
    assert.ok(Array.isArray(HOOKS_SUBDIRS_TO_COPY), 'HOOKS_SUBDIRS_TO_COPY must be exported as an array');

    const SAME_DIR_REQUIRE = /require\(\s*['"](\.\/[^'"]+)['"]\s*\)/g;
    const jsHooks = HOOKS_TO_COPY.filter(h => /\.c?js$/.test(h));
    assert.ok(jsHooks.length >= 5, `expected at least 5 JS/CJS hooks in HOOKS_TO_COPY, got ${jsHooks.length}`);

    for (const hook of jsHooks) {
      const source = fs.readFileSync(path.join(HOOKS_DIR, hook), 'utf8');
      for (const match of source.matchAll(SAME_DIR_REQUIRE)) {
        const rel = match[1].slice(2); // strip leading './'
        const slash = rel.indexOf('/');
        if (slash === -1) {
          assert.ok(
            HOOKS_TO_COPY.includes(rel),
            `${hook} requires './${rel}', but '${rel}' is not in HOOKS_TO_COPY — the installer ` +
            `would not place it next to ${hook}, so the require would throw at runtime (the #606 class of bug). ` +
            `Add '${rel}' to HOOKS_TO_COPY in scripts/build-hooks.js.`
          );
        } else {
          const subdir = rel.slice(0, slash);
          assert.ok(
            HOOKS_SUBDIRS_TO_COPY.includes(subdir),
            `${hook} requires './${rel}', but subdirectory '${subdir}' is not in HOOKS_SUBDIRS_TO_COPY — ` +
            `the installer would not ship it. Add '${subdir}' to HOOKS_SUBDIRS_TO_COPY in scripts/build-hooks.js.`
          );
        }
      }
    }
  });
});

// A real local Claude install over a settings file in which one group holds both a GSD command and a user command.
describe('a user hook that shares a group with a GSD hook survives an install (#7329)', () => {
  const NOTIFY = 'bash "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-notify.sh';
  const INTEL = 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-intel-index.js';
  const USER = 'team-audit';
  const USER_2 = 'team-lint';
  const CLEANED = 'Removed orphaned hook registrations';
  const command = (text) => ({ type: 'command', command: text });
  /** A group carrying a field of the user's own, which also marks it in the installed file. */
  const group = (...commands) => ({ matcher: 'Bash', note: 'team', hooks: commands.map(command) });

  const localPath = (root) => path.join(root, '.claude', 'settings.local.json');
  const sharedPath = (root) => path.join(root, '.claude', 'settings.json');
  const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2));
  const groupsOf = (settings, event) => (settings.hooks && settings.hooks[event]) || [];
  /** Matcher, mark and command texts: the installer may add `shell` to a hook it manages (Windows). */
  const shape = (g) => ({ matcher: g.matcher, note: g.note, commands: g.hooks.map((h) => h.command) });
  const eventShapes = (settings) => Object.fromEntries(
    Object.entries(settings.hooks || {}).map(([event, groups]) => [event, groups.map(shape)]));
  const markedGroups = (settings, event) => groupsOf(settings, event).filter((g) => g.note === 'team').map(shape);
  const allCommands = (settings) => Object.values(settings.hooks || {})
    .flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
  const countOf = (settings, text) => allCommands(settings).filter((c) => c === text).length;

  /** A private tree as a local install leaves it. */
  function installedTree(t) {
    const fixture = copyRuntimeFixture({ runtime: 'claude', scope: 'local' });
    t.after(() => cleanup(fixture.root));
    return fixture.root;
  }

  const reinstall = (root) => runMinimalInstall({ runtime: 'claude', scope: 'local', root, extraArgs: ['--no-sdk'] });

  const CLEANUP_CASES = [
    { name: 'orphan before the user command', event: 'PreToolUse', before: [NOTIFY, USER], after: [USER], cleaned: true },
    { name: 'orphan after the user command', event: 'PreToolUse', before: [USER, NOTIFY], after: [USER], cleaned: true },
    { name: 'one orphan between two user commands', event: 'PreToolUse', before: [USER, NOTIFY, USER_2], after: [USER, USER_2], cleaned: true },
    { name: 'a group of one orphan goes', event: 'PreToolUse', before: [NOTIFY], after: null, cleaned: true },
    { name: 'a group of two orphans goes', event: 'PreToolUse', before: [NOTIFY, INTEL], after: null, cleaned: true },
    { name: 'a group without an orphan is unchanged', event: 'PreToolUse', before: [USER, USER_2], after: [USER, USER_2], cleaned: false },
    { name: 'a user command under another event', event: 'UserPromptSubmit', before: [NOTIFY, USER], after: [USER], cleaned: true },
  ];

  for (const { name, event, before, after, cleaned } of CLEANUP_CASES) {
    test(`orphan cleanup: ${name}`, (t) => {
      const root = installedTree(t);
      writeJson(localPath(root), { hooks: { [event]: [group(...before)] } });

      const { stdout } = reinstall(root);

      const settings = readJson(localPath(root));
      assert.deepStrictEqual(markedGroups(settings, event), after === null ? [] : [shape(group(...after))]);
      assert.strictEqual(countOf(settings, NOTIFY) + countOf(settings, INTEL), 0, 'no orphaned command may remain');
      assert.strictEqual(stdout.includes(CLEANED), cleaned, stdout);
    });
  }

  /** The command the install registered for one GSD hook, in the form this install wrote it. */
  function gsdCommand(root, hookFile) {
    const found = allCommands(readJson(localPath(root))).find((c) => c.includes(hookFile));
    assert.ok(found, `the install must register ${hookFile}`);
    return found;
  }

  const sessionGroup = (...commands) => ({ ...group(...commands), matcher: 'startup' });

  test('#338 move: the user command stays in settings.json and only the GSD command moves', (t) => {
    const root = installedTree(t);
    const update = gsdCommand(root, 'gsd-check-update.js');
    fs.unlinkSync(localPath(root));
    writeJson(sharedPath(root), { hooks: { SessionStart: [sessionGroup(update, USER)] } });

    reinstall(root);

    assert.deepStrictEqual(eventShapes(readJson(sharedPath(root))), { SessionStart: [shape(sessionGroup(USER))] });
    const local = readJson(localPath(root));
    assert.deepStrictEqual(markedGroups(local, 'SessionStart'), [shape(sessionGroup(update))]);
    assert.strictEqual(countOf(local, update), 1);
    assert.strictEqual(countOf(local, USER), 0);
  });

  test('#338 move: with the GSD command already local, the user command stays and nothing is added twice', (t) => {
    const root = installedTree(t);
    const update = gsdCommand(root, 'gsd-check-update.js');
    writeJson(sharedPath(root), { hooks: { SessionStart: [sessionGroup(update, USER)] } });

    reinstall(root);

    assert.deepStrictEqual(eventShapes(readJson(sharedPath(root))), { SessionStart: [shape(sessionGroup(USER))] });
    const local = readJson(localPath(root));
    assert.deepStrictEqual(markedGroups(local, 'SessionStart'), []);
    assert.strictEqual(countOf(local, update), 1);
    assert.strictEqual(countOf(local, USER), 0);
  });

  test('#338 move: of two GSD commands in a group, only the one the local file lacks is added', (t) => {
    const root = installedTree(t);
    const update = gsdCommand(root, 'gsd-check-update.js');
    const pathExport = gsdCommand(root, 'gsd-path-export.js');
    writeJson(localPath(root), { hooks: { SessionStart: [{ hooks: [command(update)] }] } });
    writeJson(sharedPath(root), { hooks: { SessionStart: [sessionGroup(update, pathExport, USER)] } });

    reinstall(root);

    assert.deepStrictEqual(eventShapes(readJson(sharedPath(root))), { SessionStart: [shape(sessionGroup(USER))] });
    const local = readJson(localPath(root));
    assert.deepStrictEqual(markedGroups(local, 'SessionStart'), [shape(sessionGroup(pathExport))]);
    assert.strictEqual(countOf(local, update), 1);
    assert.strictEqual(countOf(local, pathExport), 1);
  });

  /** How many registered commands name one hook script, however they spell its path. */
  const scriptCount = (settings, hookFile) => allCommands(settings).filter((c) => c.includes(hookFile)).length;

  test('shared file: a retired and a current GSD hook leave a mixed group, the user command stays', (t) => {
    const root = installedTree(t);
    const update = gsdCommand(root, 'gsd-check-update.js');
    fs.unlinkSync(localPath(root));
    writeJson(sharedPath(root), { hooks: { SessionStart: [sessionGroup(NOTIFY, update, USER)] } });

    reinstall(root);

    assert.deepStrictEqual(eventShapes(readJson(sharedPath(root))), { SessionStart: [shape(sessionGroup(USER))] });
    const local = readJson(localPath(root));
    assert.strictEqual(countOf(local, NOTIFY), 0);
    assert.strictEqual(countOf(local, update), 1);
  });

  test('shared file: a retired GSD hook goes when there is nothing to move', (t) => {
    const root = installedTree(t);
    writeJson(sharedPath(root), { hooks: { PreToolUse: [group(NOTIFY, USER)] } });

    reinstall(root);

    assert.deepStrictEqual(eventShapes(readJson(sharedPath(root))), { PreToolUse: [shape(group(USER))] });
    assert.strictEqual(countOf(readJson(localPath(root)), NOTIFY), 0);
  });

  test('shared file: retired GSD hooks alone leave no empty event or hooks object behind', (t) => {
    const root = installedTree(t);
    writeJson(sharedPath(root), { myKey: true, hooks: { PreToolUse: [group(NOTIFY)] } });

    reinstall(root);

    assert.deepStrictEqual(readJson(sharedPath(root)), { myKey: true });
  });

  const UNTOUCHED_CASES = [
    { name: 'without any GSD hook', settings: () => ({ hooks: { PreToolUse: [group(USER)], Stop: [] } }) },
    { name: 'whose hooks key is an array', settings: (update) => ({ hooks: [sessionGroup(update, USER)] }) },
  ];

  for (const { name, settings } of UNTOUCHED_CASES) {
    test(`a shared file ${name} stays byte for byte`, (t) => {
      const root = installedTree(t);
      const bytes = JSON.stringify(settings(gsdCommand(root, 'gsd-check-update.js')));
      fs.writeFileSync(sharedPath(root), bytes);

      const { stdout } = reinstall(root);

      assert.strictEqual(fs.readFileSync(sharedPath(root), 'utf8'), bytes);
      assert.ok(!stdout.includes('Migrated GSD hook entries'), stdout);
    });
  }

  test('#338 move: a second spelling of a GSD hook is a second hook, and both stay', (t) => {
    const root = installedTree(t);
    const update = gsdCommand(root, 'gsd-check-update.js');
    const other = `node "${path.join(root, '.claude', 'hooks', 'gsd-check-update.js')}"`;
    assert.notStrictEqual(other, update);
    writeJson(localPath(root), { hooks: { SessionStart: [{ matcher: 'startup', hooks: [command(other)] }] } });
    writeJson(sharedPath(root), { hooks: { SessionStart: [sessionGroup(update, USER)] } });

    reinstall(root);

    assert.strictEqual(scriptCount(readJson(localPath(root)), 'gsd-check-update.js'), 2);
    assert.deepStrictEqual(eventShapes(readJson(sharedPath(root))), { SessionStart: [shape(sessionGroup(USER))] });
  });

  for (const event of ['__proto__', 'constructor']) {
    test(`#338 move: an event named ${event} does not stop the install`, (t) => {
      const root = installedTree(t);
      const update = gsdCommand(root, 'gsd-check-update.js');
      fs.unlinkSync(localPath(root));
      writeJson(sharedPath(root), { hooks: { [event]: [sessionGroup(update, USER)] } });

      reinstall(root);

      assert.deepStrictEqual(eventShapes(readJson(sharedPath(root))), { [event]: [shape(sessionGroup(USER))] });
      assert.deepStrictEqual(eventShapes(readJson(localPath(root)))[event], [shape(sessionGroup(update))]);
    });
  }

  const nestedArrays = (depth) => `${'['.repeat(depth)}${']'.repeat(depth)}`;

  /** The deepest nested array `use` accepts in this process, up to `ceiling`. */
  function deepest(use, ceiling = 10000) {
    let low = 0;
    let high = ceiling;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      try {
        use(JSON.parse(nestedArrays(mid)));
        low = mid;
      } catch {
        high = mid;
      }
    }
    return low;
  }

  test('#338 move: a shared guard with a very deeply nested field does not stop the install', (t) => {
    // Deeper than structuredClone can copy, shallower than the installer can write. Both limits depend on the Node
    // version and the platform, so they are measured here; the installer runs as a process of the same Node.
    const copied = deepest(structuredClone);
    const written = deepest((value) => JSON.stringify(value, null, 2));
    if (written - copied < 200) {
      t.skip(`no depth that JSON writes and structuredClone cannot copy (limits ${written} and ${copied})`);
      return;
    }
    const nested = nestedArrays(Math.floor((copied + written) / 2));
    const root = installedTree(t);
    const guard = gsdCommand(root, 'gsd-write-guard.js');
    fs.unlinkSync(localPath(root));
    const settings = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ ...command(guard), extra: 0 }] }] } });
    fs.writeFileSync(sharedPath(root), settings.replace('"extra":0', `"extra":${nested}`));

    reinstall(root);

    assert.ok(allCommands(readJson(localPath(root))).includes(guard), 'the installed guard must be in settings.local.json');
    // A fresh install registers the guard anyway; that it left the shared file is what shows the move ran.
    assert.ok(!allCommands(readJson(sharedPath(root))).includes(guard), 'the guard must have left settings.json');
  });

  test('#338 move: a local event value that is not an array is replaced by the moved hooks', (t) => {
    const root = installedTree(t);
    const update = gsdCommand(root, 'gsd-check-update.js');
    writeJson(localPath(root), { hooks: { SessionStart: {} } });
    writeJson(sharedPath(root), { hooks: { SessionStart: [sessionGroup(update, USER)] } });

    reinstall(root);

    assert.deepStrictEqual(markedGroups(readJson(localPath(root)), 'SessionStart'), [shape(sessionGroup(update))]);
  });

  test('a local event value that is not an array does not stop an install with nothing to move', (t) => {
    const root = installedTree(t);
    writeJson(localPath(root), { hooks: { SessionStart: {}, PreToolUse: 'x' } });

    reinstall(root);

    assert.strictEqual(scriptCount(readJson(localPath(root)), 'gsd-check-update.js'), 1);
  });

  test('#338 move: nothing moves into a local hooks value that is not an object', (t) => {
    const root = installedTree(t);
    const update = gsdCommand(root, 'gsd-check-update.js');
    writeJson(localPath(root), { hooks: [] });
    writeJson(sharedPath(root), { hooks: { SessionStart: [sessionGroup(update, USER)] } });

    reinstall(root);

    assert.deepStrictEqual(eventShapes(readJson(sharedPath(root))), { SessionStart: [shape(sessionGroup(update, USER))] });
  });

  test('a matcher repair leaves the user command under its own matcher, and a second install changes nothing', (t) => {
    const root = installedTree(t);
    const guard = gsdCommand(root, 'gsd-secret-read-guard.js');
    const monitor = gsdCommand(root, 'gsd-context-monitor.js');
    const fresh = readJson(localPath(root));
    const matcherOf = (event, text) => groupsOf(fresh, event).find((g) => g.hooks.some((h) => h.command === text)).matcher;
    writeJson(localPath(root), { hooks: {
      PreToolUse: [{ matcher: 'Read', note: 'team', hooks: [command(guard), command(USER)] }],
      PostToolUse: [{ note: 'team', hooks: [command(monitor), command(USER)] }],
    } });

    reinstall(root);

    const once = readJson(localPath(root));
    assert.deepStrictEqual(markedGroups(once, 'PreToolUse'), [{ matcher: 'Read', note: 'team', commands: [USER] }]);
    assert.deepStrictEqual(markedGroups(once, 'PostToolUse'), [{ matcher: undefined, note: 'team', commands: [USER] }]);
    for (const [event, text] of [['PreToolUse', guard], ['PostToolUse', monitor]]) {
      const own = groupsOf(once, event).filter((g) => g.hooks.some((h) => h.command === text)).map(shape);
      assert.deepStrictEqual(own, [{ matcher: matcherOf(event, text), note: undefined, commands: [text] }]);
    }

    reinstall(root);

    assert.deepStrictEqual(readJson(localPath(root)), once);
  });

  /** The commands registered under one event in groups with this matcher. */
  const under = (settings, event, matcher) => groupsOf(settings, event)
    .filter((g) => g.matcher === matcher).flatMap((g) => g.hooks.map((h) => h.command));

  test('#338 move: a user command that only names a GSD hook file is not dropped for the local guard', (t) => {
    const root = installedTree(t);
    const audit = 'sha256sum .claude/hooks/gsd-write-guard.js >> audit.log';
    writeJson(sharedPath(root), { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [command(audit)] }] } });

    reinstall(root);

    assert.strictEqual(countOf(readJson(sharedPath(root)), audit), 1);
    assert.strictEqual(countOf(readJson(localPath(root)), audit), 0);
  });

  test('#338 move: a local command that only names a GSD hook file does not replace the shared guard', (t) => {
    const root = installedTree(t);
    const guard = gsdCommand(root, 'gsd-write-guard.js');
    const audit = 'sha256sum .claude/hooks/gsd-write-guard.js >> audit.log';
    writeJson(localPath(root), { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [command(audit)] }] } });
    writeJson(sharedPath(root), { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [command(guard)] }] } });

    reinstall(root);

    const local = readJson(localPath(root));
    assert.strictEqual(countOf(local, guard), 1);
    assert.strictEqual(countOf(local, audit), 1);
  });

  test('#338 move: a wide shared matcher is not dropped for a narrower local one', (t) => {
    const root = installedTree(t);
    const guard = gsdCommand(root, 'gsd-worktree-path-guard.js');
    const wide = 'Write|Edit|MultiEdit';
    writeJson(localPath(root), { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [command(guard)] }] } });
    writeJson(sharedPath(root), { hooks: { PreToolUse: [{ matcher: wide, hooks: [command(guard)] }] } });

    reinstall(root);

    assert.deepStrictEqual(under(readJson(localPath(root)), 'PreToolUse', wide), [guard]);
  });

  test('shared file: a statusLine and a statusline hook of the team stay byte for byte', (t) => {
    const root = installedTree(t);
    const bytes = JSON.stringify({
      statusLine: { type: 'command', command: 'node .claude/hooks/statusline.js' },
      hooks: { PreToolUse: [group('node tools/hooks/statusline.js')] },
    });
    fs.writeFileSync(sharedPath(root), bytes);

    reinstall(root);

    assert.strictEqual(fs.readFileSync(sharedPath(root), 'utf8'), bytes);
  });

  test('shared file: a symlinked file with only a retired hook is left, with a warning', (t) => {
    const root = installedTree(t);
    const target = path.join(root, 'team-settings.json');
    const bytes = JSON.stringify({ hooks: { PreToolUse: [group(NOTIFY, USER)] } });
    fs.writeFileSync(target, bytes);
    if (fs.existsSync(sharedPath(root))) fs.unlinkSync(sharedPath(root));
    try {
      fs.symlinkSync(target, sharedPath(root));
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
      t.skip('symlink creation is not available on this platform');
      return;
    }

    const { stdout, stderr } = reinstall(root);

    assert.strictEqual(fs.readFileSync(target, 'utf8'), bytes);
    assert.ok(stderr.includes('settings.json'), stderr);
    assert.ok(!stdout.includes(CLEANED), stdout);
  });

  test('shared file: nothing is claimed when the move is skipped and nothing is written', (t) => {
    const root = installedTree(t);
    const update = gsdCommand(root, 'gsd-check-update.js');
    const bytes = JSON.stringify({ hooks: { SessionStart: [sessionGroup(NOTIFY, update)] } });
    fs.writeFileSync(sharedPath(root), bytes);
    fs.writeFileSync(localPath(root), '{');

    const { stdout } = reinstall(root);

    assert.strictEqual(fs.readFileSync(sharedPath(root), 'utf8'), bytes);
    assert.ok(!stdout.includes(CLEANED), stdout);
  });

  test('a group of three GSD hooks gives each its own matcher, and a second install changes nothing', (t) => {
    const root = installedTree(t);
    const fresh = readJson(localPath(root));
    const hooks = ['gsd-secret-read-guard.js', 'gsd-validate-commit.sh', 'gsd-workflow-guard.js']
      .map((file) => gsdCommand(root, file));
    writeJson(localPath(root), { hooks: { PreToolUse: [{ matcher: 'Bash', note: 'team', hooks: hooks.map(command) }] } });

    reinstall(root);

    const once = readJson(localPath(root));
    for (const text of hooks) {
      const own = groupsOf(once, 'PreToolUse').filter((g) => g.hooks.some((h) => h.command === text));
      const expected = groupsOf(fresh, 'PreToolUse').find((g) => g.hooks.some((h) => h.command === text));
      assert.deepStrictEqual(own.map((g) => [g.matcher, g.hooks.map((h) => h.command)]), [[expected.matcher, [text]]]);
    }

    const { stdout } = reinstall(root);

    assert.deepStrictEqual(readJson(localPath(root)), once);
    assert.doesNotMatch(stdout, /Updated .* matcher/);
  });

  test('#338 move: a local command for a dead path does not replace the shared guard', (t) => {
    const root = installedTree(t);
    const guard = gsdCommand(root, 'gsd-write-guard.js');
    const dead = 'node /old/project/.claude/hooks/gsd-write-guard.js';
    writeJson(localPath(root), { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [command(dead)] }] } });
    writeJson(sharedPath(root), { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [command(guard)] }] } });

    reinstall(root);

    assert.strictEqual(countOf(readJson(localPath(root)), guard), 1);
  });

  test('#338 move: two entries of one group that differ in `if` both move', (t) => {
    const root = installedTree(t);
    const guard = gsdCommand(root, 'gsd-write-guard.js');
    const conditions = ['Write(*.ts)', 'Write(*.md)'];
    fs.unlinkSync(localPath(root));
    writeJson(sharedPath(root), { hooks: { PreToolUse: [
      { matcher: 'Write', hooks: conditions.map((condition) => ({ ...command(guard), if: condition })) },
    ] } });

    reinstall(root);

    const moved = groupsOf(readJson(localPath(root)), 'PreToolUse').flatMap((g) => g.hooks).filter((h) => h.if);
    assert.deepStrictEqual(moved.map((h) => h.if), conditions);
  });

  for (const { name, shared, localMatcher, expected } of [
    { name: 'a local list that holds every shared tool covers it', shared: 'Write', localMatcher: 'Edit|Write', expected: 1 },
    { name: 'a local regex does not cover a shared tool', shared: 'Write', localMatcher: 'Wri.*', expected: 2 },
  ]) {
    test(`#338 move: ${name}`, (t) => {
      const root = installedTree(t);
      const guard = gsdCommand(root, 'gsd-write-guard.js');
      writeJson(localPath(root), { hooks: { PreToolUse: [{ matcher: localMatcher, hooks: [command(guard)] }] } });
      writeJson(sharedPath(root), { hooks: { PreToolUse: [{ matcher: shared, hooks: [command(guard)] }] } });

      reinstall(root);

      assert.strictEqual(countOf(readJson(localPath(root)), guard), expected);
    });
  }

  for (const { name, spelled, expected } of [
    { name: 'the installed command', spelled: (root, installed) => installed, expected: 1 },
    { name: 'another spelling', spelled: (root) => `node "${path.join(root, '.claude', 'hooks', 'gsd-context-monitor.js')}"`, expected: 2 },
  ]) {
    test(`a context monitor without a matcher, ${name}, put back twice stays at ${expected}`, (t) => {
      const root = installedTree(t);
      const text = spelled(root, gsdCommand(root, 'gsd-context-monitor.js'));
      for (const round of [1, 2]) {
        const settings = readJson(localPath(root));
        settings.hooks.PostToolUse.push({ hooks: [command(text)] });
        writeJson(localPath(root), settings);

        reinstall(root);

        const after = readJson(localPath(root));
        // PostToolUse only: the monitor is also registered, by design, under three other events.
        const monitors = groupsOf(after, 'PostToolUse').flatMap((g) => g.hooks)
          .filter((h) => h.command.includes('gsd-context-monitor.js'));
        assert.strictEqual(monitors.length, expected, `after install ${round}`);
      }
    });
  }

  for (const text of [
    'rm -f .claude/hooks/gsd-notify.sh',
    'test -f .claude/hooks/gsd-notify.sh || team-audit',
    'bash .claude/hooks/gsd-notify.sh && team-audit',
  ]) {
    test(`shared file: \`${text}\` stays`, (t) => {
      const root = installedTree(t);
      const bytes = JSON.stringify({ hooks: { PreToolUse: [group(text)] } });
      fs.writeFileSync(sharedPath(root), bytes);

      reinstall(root);

      assert.strictEqual(fs.readFileSync(sharedPath(root), 'utf8'), bytes);
    });
  }

  for (const [event, hookFile, matcher] of [
    ['SessionStart', 'gsd-check-update.js'],
    ['PreToolUse', 'gsd-prompt-guard.js'],
    ['PreToolUse', 'gsd-workflow-guard.js', 'Write|Edit'],
  ]) {
    test(`#338 move: ${hookFile} in the bare form, put back before each install, is added once`, (t) => {
      const root = installedTree(t);
      const bare = `node "$CLAUDE_PROJECT_DIR"/.claude/hooks/${hookFile}`;
      fs.unlinkSync(localPath(root));
      const counts = [1, 2, 3].map(() => {
        writeJson(sharedPath(root), { hooks: { [event]: [
          { ...(matcher ? { matcher } : {}), hooks: [command(bare)] },
        ] } });
        reinstall(root);
        return scriptCount(readJson(localPath(root)), hookFile);
      });

      assert.deepStrictEqual(counts, [1, 1, 1]);
    });
  }

  for (const { name, second } of [
    { name: 'a copy with an `if`', second: (guard) => ({ ...command(guard), if: 'Bash(git *)' }) },
    { name: 'a dead path', second: () => command('node /old/project/.claude/hooks/gsd-secret-read-guard.js') },
  ]) {
    test(`a matcher repair widens the narrow guard although ${name} holds the full matcher`, (t) => {
      const root = installedTree(t);
      const guard = gsdCommand(root, 'gsd-secret-read-guard.js');
      const settings = readJson(localPath(root));
      const full = groupsOf(settings, 'PreToolUse').find((g) => g.hooks.some((h) => h.command === guard)).matcher;
      writeJson(localPath(root), { hooks: { PreToolUse: [
        { matcher: 'Bash', hooks: [command(guard)] },
        { matcher: full, hooks: [second(guard)] },
      ] } });

      reinstall(root);

      const plain = groupsOf(readJson(localPath(root)), 'PreToolUse')
        .filter((g) => g.hooks.some((h) => h.command === guard && !h.if));
      assert.deepStrictEqual(plain.map((g) => g.matcher), [full]);
    });
  }

  test('a matcher repair drops the narrow copy of a guard that runs on everything, then changes nothing', (t) => {
    const root = installedTree(t);
    const guard = gsdCommand(root, 'gsd-secret-read-guard.js');
    writeJson(localPath(root), { hooks: { PreToolUse: [
      { matcher: 'Read', hooks: [command(guard)] },
      { hooks: [command(guard)] },
    ] } });

    reinstall(root);

    const once = readJson(localPath(root));
    const own = groupsOf(once, 'PreToolUse').filter((g) => g.hooks.some((h) => h.command === guard));
    assert.deepStrictEqual(own.map((g) => g.matcher), [undefined]);
    for (const round of [2, 3]) {
      const { stdout } = reinstall(root);
      assert.deepStrictEqual(readJson(localPath(root)), once, `install ${round}`);
      assert.doesNotMatch(stdout, /Updated .* matcher/);
    }
  });

  const NAMED = '"$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-write-guard.js';
  for (const text of [
    `sha256sum ${NAMED}`,
    `cat ${NAMED}`,
    'sha256sum .claude/hooks/gsd-write-guard.js',
    'cat .claude/hooks/gsd-write-guard.js',
    'team-audit;/usr/bin/node .claude/hooks/gsd-write-guard.js',
  ]) {
    test(`#338 move: \`${text}\` is not rewritten into the guard, shared or local`, (t) => {
      const root = installedTree(t);
      const update = gsdCommand(root, 'gsd-check-update.js');
      const local = readJson(localPath(root));
      local.hooks.PreToolUse.push(group(text));
      writeJson(localPath(root), local);
      writeJson(sharedPath(root), { hooks: {
        SessionStart: [sessionGroup(update)],
        PreToolUse: [group(text)],
      } });

      reinstall(root);

      assert.deepStrictEqual(readJson(sharedPath(root)), { hooks: { PreToolUse: [group(text)] } });
      assert.deepStrictEqual(markedGroups(readJson(localPath(root)), 'PreToolUse'), [shape(group(text))]);
    });
  }

  test('every node runner an older installer wrote is still rewritten, and no other first word is', () => {
    const script = '"/home/u/.claude/hooks/gsd-write-guard.js"';
    const rewrite = (text) => {
      const settings = { hooks: { PreToolUse: [{ hooks: [command(text)] }] } };
      hooksSurface.rewriteLegacyManagedNodeHookCommands(settings, hooksSurface.buildNodeRunnerChainToken(),
        { platform: 'darwin', runtime: 'claude' });
      return settings.hooks.PreToolUse[0].hooks[0].command;
    };

    for (const runner of ['node', 'node.exe', '/usr/local/bin/node', '"/usr/bin/node"', "'/usr/bin/node'",
      '"C:/Program Files/nodejs/node.exe"', '"C:\\Program Files\\nodejs\\node.exe"', 'nodejs', '/usr/bin/nodejs',
      'node20', 'node-20', '/usr/local/bin/node-20.11.1', 'bun', '"/home/u/.bun/bin/bun"', 'bun.exe']) {
      assert.match(rewrite(`${runner} ${script}`), /^"\$\(for n in /, runner);
    }
    for (const word of ['cat', '"sha256sum"', '/usr/bin/nodemon', '"/opt/node/bin/cat"', 'bunx']) {
      assert.strictEqual(rewrite(`${word} ${script}`), `${word} ${script}`);
    }
  });

  test('the Windows .sh reconcile takes over a bash call only', () => {
    const expected = '"$CLAUDE_PROJECT_DIR"/.claude/hooks/gsd-validate-commit.sh';
    const script = '"C:/Users/u/.claude/hooks/gsd-validate-commit.sh"';
    const reconcile = (text) => {
      const settings = { hooks: { PreToolUse: [{ hooks: [command(text)] }] } };
      hooksSurface.reconcileManagedShellHookCommands(settings, { 'gsd-validate-commit.sh': expected },
        { platform: 'win32', runtime: 'claude' });
      return settings.hooks.PreToolUse[0].hooks[0].command;
    };

    for (const text of [script, `bash ${script}`, `bash.exe ${script}`, `sh ${script}`, `'/usr/bin/bash' ${script}`,
      `"C:/Program Files/Git/bin/bash.exe" ${script}`, `& "C:\\Program Files\\Git\\bin\\bash.exe" ${script}`]) {
      assert.strictEqual(reconcile(text), expected, text);
    }
    for (const word of ['cat', 'sha256sum', 'node', '"/opt/bash/bin/cat"', 'team-audit;/usr/bin/bash']) {
      assert.strictEqual(reconcile(`${word} ${script}`), `${word} ${script}`);
    }
  });

  test('a Windows chain that runs a command of its own stays as written', () => {
    const text = '"$(for n in "$(team-audit)" "$(command -v node)" /usr/local/bin/node /usr/bin/node; do [ -x "$n" ] && '
      + '{ [ "${n#/}" != "$n" ] || [ "${n#?:}" != "$n" ]; } && printf \'%s\' "$n" && break; done)" '
      + '"C:/Users/u/.claude/hooks/gsd-write-guard.js"';
    const settings = { hooks: { PreToolUse: [{ hooks: [command(text)] }] } };

    hooksSurface.rewriteLegacyManagedNodeHookCommands(settings, hooksSurface.buildNodeRunnerChainToken(),
      { platform: 'win32', runtime: 'claude' });

    assert.strictEqual(settings.hooks.PreToolUse[0].hooks[0].command, text);
  });

  /** The secret read guard as this install registers it: its group, the groups that hold it, another call of it. */
  function secretGuard(root) {
    const groups = () => groupsOf(readJson(localPath(root)), 'PreToolUse')
      .filter((g) => g.hooks.some((h) => h.command.includes('gsd-secret-read-guard.js')));
    const [installed] = groups();
    return { groups, installed, full: installed.matcher, text: installed.hooks[0].command };
  }

  // The installer writes a fixed path in single quotes in a PowerShell command (Windows).
  const elsewhere = (text) => text
    .replace(/"\$env:CLAUDE_PROJECT_DIR(\/[^"]*)"/, "'/old/project$1'")
    .replace('$CLAUDE_PROJECT_DIR', '/old/project');

  for (const [variant, broken] of [
    ['with an `if`', (call) => ({ ...call, if: 'Bash(git *)' })],
    ['with a dead path', (call) => ({ ...call, command: elsewhere(call.command) })],
  ]) {
    for (const [name, have] of [
      ['the working guard is the user group and the full matcher holds one', (full, call) => [
        { matcher: 'Bash|mcp__x', hooks: [call] }, { matcher: full, hooks: [broken(call)] }]],
      ['one is in a user group and the working guard in another', (full, call) => [
        { matcher: 'mcp__y', hooks: [broken(call)] }, { matcher: 'Bash|mcp__x', hooks: [call] }]],
    ]) {
      test(`a matcher repair adds one working guard: ${name} ${variant}`, (t) => {
        const root = installedTree(t);
        const { groups, installed, full, text } = secretGuard(root);
        assert.notStrictEqual(elsewhere(text), text);
        const { shell } = installed.hooks[0];
        const own = have(full, { ...command(text), ...(shell && { shell }) });
        writeJson(localPath(root), { hooks: { PreToolUse: own } });
        // The working guard joins the entry under the full matcher when there is one. #7539: once it stands, a call of a
        // path with no file is removed.
        const dead = variant === 'with a dead path' ? elsewhere(text) : null;
        const joined = own.some((g) => g.matcher === full)
          ? own.map((g) => (g.matcher === full ? { matcher: full, hooks: [...g.hooks, installed.hooks[0]] } : g))
          : [...own, installed];
        const expected = joined.map((g) => ({ ...g, hooks: g.hooks.filter((h) => h.command !== dead) }))
          .filter((g) => g.hooks.length > 0);

        for (const round of [1, 2, 3]) {
          reinstall(root);
          assert.deepStrictEqual(groups(), expected, `install ${round}`);
        }
      });
    }
  }

  test('a matcher repair rewrites a guard baked with another node path to this install\'s command', (t) => {
    const root = installedTree(t);
    const { groups, installed, full, text } = secretGuard(root);
    // The baked node path is the part that differs between releases and machines (chain or PowerShell runner).
    const older = text.replace(/(for n in "|@\(')[^"']*/, '$1/old/release/bin/node');
    assert.notStrictEqual(older, text);
    writeJson(localPath(root), { hooks: { PreToolUse: [{ matcher: full, hooks: [command(older)] }] } });

    reinstall(root);

    const { shell } = installed.hooks[0];
    assert.deepStrictEqual(groups(), [{ matcher: full, hooks: [{ ...command(text), ...(shell && { shell }) }] }]);
  });

  for (const { name, have, want } of [
    { name: 'a group for an extra tool', have: (full) => [full, 'mcp__fs__read_file'] },
    { name: 'a regular expression group', have: (full) => [full, 'mcp__.*__read.*'] },
    { name: 'a wider list', have: (full) => [`${full}|NotebookRead`] },
    { name: 'a group for Bash and another tool', have: () => ['Bash|mcp__x'], want: (full) => ['Bash|mcp__x', full] },
  ]) {
    test(`a matcher repair keeps ${name}, over two installs`, (t) => {
      const root = installedTree(t);
      const guard = gsdCommand(root, 'gsd-secret-read-guard.js');
      const guardGroups = (settings) => groupsOf(settings, 'PreToolUse')
        .filter((g) => g.hooks.some((h) => h.command === guard));
      const full = guardGroups(readJson(localPath(root)))[0].matcher;
      writeJson(localPath(root), { hooks: { PreToolUse: have(full).map(
        (matcher) => ({ matcher, hooks: [command(guard)] })) } });

      reinstall(root);
      const once = readJson(localPath(root));
      assert.deepStrictEqual(guardGroups(once).map((g) => g.matcher), (want || have)(full));

      reinstall(root);
      assert.deepStrictEqual(readJson(localPath(root)), once);
    });
  }

  // A repair row rewrites every call of this install's script, however it is spelled, to the command written today
  // (`own`); every other command stays as written and the installed hook is added: into its entry when it is a call of
  // the script (`call`), else as an entry of its own. No row judges whether an older command would still run. `text`
  // is the installed command, `script` its script word.
  const HOOKS = '.claude/hooks';
  const GUARD = 'gsd-secret-read-guard.js';
  const COMMIT = 'gsd-validate-commit.sh';
  const project = (file) => `"$CLAUDE_PROJECT_DIR"/${HOOKS}/${file}`;
  const own = true;
  const spelled = (name, text) => ({ name, own, hook: (c) => command(text(c)) });
  const foreign = (name, text) => ({ name, own: false, hook: (c) => command(text(c)) });
  const changed = (name, fields) => ({ name, own: false, call: true, hook: (c) => ({ ...command(c.text), ...fields(c) }) });
  const shForm = (name, text) => ({ ...spelled(name, text), file: COMMIT });
  const CALL_TABLE = [
    spelled('the installed command', (c) => c.text),
    spelled('the chain with another node path', (c) => c.text.replace(/(for n in ")[^"]*/, '$1/old/node')),
    spelled('bare node', (c) => `node ${c.script}`),
    spelled('an absolute node', (c) => `/usr/local/bin/node ${c.script}`),
    spelled('a quoted absolute node', (c) => `"/usr/bin/node" ${c.script}`),
    spelled('nodejs', (c) => `nodejs ${c.script}`),
    spelled('node-22', (c) => `/opt/bin/node-22 ${c.script}`),
    spelled('the resolver', (c) => `bash "$CLAUDE_PROJECT_DIR/${HOOKS}/gsd-node-runner.sh" "/usr/bin/node" ${c.script}`),
    spelled('the resolver of another directory', (c) => `bash "/old/hooks/gsd-node-runner.sh" "/usr/bin/node" ${c.script}`),
    spelled('a relative path', () => `node ${HOOKS}/${GUARD}`),
    spelled('a relative path from `./`', () => `node ./${HOOKS}/${GUARD}`),
    spelled('the whole path quoted', () => `node "$CLAUDE_PROJECT_DIR/${HOOKS}/${GUARD}"`),
    spelled('the variable in single quotes', () => `node '$CLAUDE_PROJECT_DIR/${HOOKS}/${GUARD}'`),
    spelled('`${NAME}/`', () => `node \${CLAUDE_PROJECT_DIR}/${HOOKS}/${GUARD}`),
    spelled('the project\'s absolute path', (c) => `node "${c.root}/${HOOKS}/${GUARD}"`),
    spelled('backslashes', () => `node "$CLAUDE_PROJECT_DIR"\\.claude\\hooks\\${GUARD}`),
    spelled('`& ` before the chain', (c) => `& ${c.text}`),
    spelled('bash running the .js', (c) => `bash ${c.script}`),
    // #7539: a call of a path with no file is removed once the installed hook stands.
    { ...foreign('a dead path', (c) => c.text.replace('"$CLAUDE_PROJECT_DIR"', '/old/project')), call: true, gone: true },
    foreign('an unquoted path with a space', (c) => `node ${c.root}/a b/${HOOKS}/${GUARD}`),
    foreign('`sha256sum`', (c) => `sha256sum ${c.script}`),
    foreign('`cat`', (c) => `cat ${c.script}`),
    foreign('`team-audit;`', (c) => `team-audit;node ${c.script}`),
    foreign('`$IFS` in the first word', () => `cat$IFS./${HOOKS}/${GUARD}`),
    foreign('brace expansion', () => `{cat,./${HOOKS}/${GUARD}}`),
    foreign('a substitution', (c) => `node "$(team-audit)/${HOOKS}/${GUARD}" ${c.script}`),
    foreign('a second variable', () => `node ./$X/${HOOKS}/${GUARD}`),
    foreign('a newline after the runner', (c) => `node\n${c.script}`),
    changed('`if`', () => ({ if: 'Bash(git *)' })),
    changed('`async`', () => ({ async: true })),
    changed('`args`', (c) => ({ command: '/gone/node', args: [`${c.root}/${HOOKS}/${GUARD}`] })),
    changed('type `prompt`', () => ({ type: 'prompt', prompt: 'check the call' })),
    shForm('`.sh`: the installed command', (c) => c.text),
    shForm('`.sh`: sh', (c) => `sh ${c.script}`),
    shForm('`.sh`: an absolute bash', (c) => `/bin/bash ${c.script}`),
    shForm('`.sh`: no runner', (c) => c.script),
    shForm('`.sh`: a relative path', () => `bash ${HOOKS}/${COMMIT}`),
    shForm('`.sh`: the whole path quoted', () => `bash "$CLAUDE_PROJECT_DIR/${HOOKS}/${COMMIT}"`),
    { ...foreign('`.sh`: `cat`', (c) => `cat ${c.script}`), file: COMMIT },
    { ...foreign('`.sh`: an option before the script', (c) => `bash -x ${c.script}`), file: COMMIT },
  ];

  /** The hook of `file` as this install registers it, and the groups that hold a call of it. */
  function rowHook(root, file) {
    const groups = () => groupsOf(readJson(localPath(root)), 'PreToolUse')
      .filter((g) => g.hooks.some((h) => JSON.stringify(h).includes(file)));
    const [installed] = groups();
    return { groups, installed, full: installed.matcher, text: installed.hooks[0].command };
  }

  for (const { name, file = GUARD, hook, own: isOwn, call, gone } of CALL_TABLE) {
    // The commands are POSIX shell; Windows has its own rows below.
    test(`own call: ${name} (${isOwn ? 'rewritten' : gone ? 'removed' : 'stays'})`, { skip: process.platform === 'win32' }, (t) => {
      const root = installedTree(t);
      const { groups, installed, full, text } = rowHook(root, file);
      const present = hook({ text, script: project(file), root: fs.realpathSync(root) });
      writeJson(localPath(root), { hooks: { PreToolUse: [{ matcher: full, hooks: [present] }] } });
      const kept = { matcher: full, hooks: [present] };
      const added = call ? [{ ...kept, hooks: [present, installed.hooks[0]] }] : [kept, installed];
      const expected = isOwn ? [{ matcher: full, hooks: [{ ...present, command: text }] }]
        : gone ? [{ matcher: full, hooks: [installed.hooks[0]] }] : added;

      reinstall(root);
      assert.deepStrictEqual(groups(), expected, 'after one install');
      reinstall(root);
      reinstall(root);
      assert.deepStrictEqual(groups(), expected, 'after three installs');
    });
  }

  /** Register into a config directory, as a global install does. */
  function registerGlobal(targetDir, settings, hookOpts) {
    fs.mkdirSync(path.join(targetDir, 'hooks'), { recursive: true });
    for (const file of [...HOOKS_TO_COPY, 'gsd-node-runner.sh']) fs.writeFileSync(path.join(targetDir, 'hooks', file), '');
    const runtime = hookOpts.runtime || 'claude';
    hooksSurface.applySettingsJsonHooks(settings, {
      runtime,
      isGlobal: true,
      targetDir,
      postToolEvent: 'PostToolUse',
      hookEvents: 'claude',
      extendedHookEvents: [],
      hooksSurface: 'settings-json',
      hookOpts: {
        runtime, execPath: '/n/node', existsSync: () => true, env: { ProgramFiles: 'C:/Program Files' }, ...hookOpts,
      },
      localCmd: () => null,
      localShellCmd: () => null,
    });
    hooksSurface.projectPowerShellHookShell(settings); // install.js does this before it writes the file
  }

  const guardGroupsOf = (settings, file) => settings.hooks.PreToolUse
    .filter((g) => g.hooks.some((h) => h.command.includes(file)));
  const backslashed = (text) => text.split('/').join('\\');
  const WINDOWS_FORMS = [
    { name: 'bash', own, text: (script) => `bash "${script}"` },
    { name: 'bash.exe', own, text: (script) => `bash.exe "${script}"` },
    { name: 'the Git Bash path', own, text: (script) => `"C:/Program Files/Git/bin/bash.exe" "${script}"` },
    { name: '`& ` and backslashes', own, text: (script) => `& "C:\\Program Files\\Git\\bin\\bash.exe" "${backslashed(script)}"` },
    { name: 'no runner', own, text: (script) => `"${script}"` },
    // Another folder that holds the script: `elsewhere` creates it.
    { name: 'another installation', own: false, elsewhere: true, text: (script) => `bash "${script}"` },
    { name: 'a path with no file', own: false, gone: true, text: () => 'bash "/x/hooks/gsd-validate-commit.sh"' },
    { name: 'bare node', runtime: 'claude', file: GUARD, own, text: (script) => `node "${script}"` },
  ];

  for (const runtime of ['claude', 'qwen']) {
    for (const form of WINDOWS_FORMS.filter((f) => !f.runtime || f.runtime === runtime)) {
      const file = form.file || COMMIT;
      test(`own call on win32, ${runtime}: ${form.name} (${form.own ? 'rewritten' : form.gone ? 'removed' : 'stays'})`, { skip: process.platform === 'win32' }, (t) => {
        const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7329-'));
        t.after(() => cleanup(targetDir));
        const settings = {};
        registerGlobal(targetDir, settings, { platform: 'win32', runtime });
        const [installed] = guardGroupsOf(settings, file);
        const scriptDir = form.elsewhere ? `${targetDir}-other` : targetDir;
        if (form.elsewhere) {
          t.after(() => cleanup(scriptDir));
          fs.mkdirSync(path.join(scriptDir, 'hooks'), { recursive: true });
          fs.writeFileSync(path.join(scriptDir, 'hooks', file), '');
        }
        const present = { ...command(form.text(`${scriptDir}/hooks/${file}`)), timeout: FIXTURE_HOOK_TIMEOUT_SECONDS };
        const kept = { matcher: installed.matcher, hooks: [present] };
        settings.hooks.PreToolUse = [structuredClone(kept)];
        const { command: written, shell } = installed.hooks[0];
        // #3981: the installer raises the old budget of a blocking guard, which `present` has, to the current one.
        const raised = { ...present, timeout: installed.hooks[0].timeout };
        const expected = form.own
          ? [{ matcher: installed.matcher, hooks: [{ ...raised, command: written, ...(shell && { shell }) }] }]
          : [{ ...kept, hooks: form.gone ? [installed.hooks[0]] : [raised, installed.hooks[0]] }];

        for (const round of [1, 2, 3]) {
          registerGlobal(targetDir, settings, { platform: 'win32', runtime });
          assert.deepStrictEqual(guardGroupsOf(settings, file), expected, `after install ${round}`);
        }
      });
    }
  }

  test('a rewritten call keeps a timeout of its own', { skip: process.platform === 'win32' }, (t) => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7329-'));
    t.after(() => cleanup(targetDir));
    const settings = {};
    registerGlobal(targetDir, settings, { platform: 'win32' });
    const [installed] = guardGroupsOf(settings, COMMIT);
    const [written] = installed.hooks;
    const own = { ...written, command: `bash ${written.command}`, timeout: written.timeout + 1 };
    settings.hooks.PreToolUse = [{ matcher: installed.matcher, hooks: [own] }];

    registerGlobal(targetDir, settings, { platform: 'win32' });

    assert.deepStrictEqual(guardGroupsOf(settings, COMMIT), [
      { matcher: installed.matcher, hooks: [{ ...own, command: written.command }] },
    ]);
  });

  test('of two calls that differ only in the shell key the installer adds, one stays', { skip: process.platform === 'win32' }, (t) => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7329-'));
    t.after(() => cleanup(targetDir));
    const settings = {};
    registerGlobal(targetDir, settings, { platform: 'win32' });
    const [installed] = guardGroupsOf(settings, GUARD);
    const unstamped = { ...installed.hooks[0] };
    delete unstamped.shell;
    settings.hooks.PreToolUse = [{ matcher: installed.matcher, hooks: [unstamped, installed.hooks[0]] }];

    registerGlobal(targetDir, settings, { platform: 'win32' });

    assert.deepStrictEqual(guardGroupsOf(settings, GUARD), [installed]);
  });

  for (const platform of ['linux', 'win32']) {
    test(`a config root shared by two homes keeps one guard of each (${platform})`, { skip: process.platform === 'win32' }, (t) => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7329-'));
      t.after(() => cleanup(base));
      const settings = {};
      const install = (home) => registerGlobal(path.join(base, home, '.claude'), settings, { platform });
      const rows = () => [GUARD, 'gsd-workflow-guard.js', COMMIT].map((file) => guardGroupsOf(settings, file));
      install('a');
      install('b');
      const both = structuredClone(rows());
      assert.deepStrictEqual(both.map((groups) => groups.flatMap((g) => g.hooks).length), [2, 2, 2]);

      for (const home of ['a', 'b', 'a']) {
        install(home);
        assert.deepStrictEqual(rows(), both, `after the install of ${home}`);
      }
    });
  }

  test('a field or matcher nested too deeply to serialize does not stop the install', { skip: process.platform === 'win32' }, (t) => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7329-'));
    t.after(() => cleanup(targetDir));
    // Far past what JSON.stringify accepts with a replacer, which the key uses, so no key is built. Compared by
    // reference only.
    const deep = JSON.parse(nestedArrays(100000));
    const call = { ...command('node /x/hooks/gsd-check-update.js'), extra: deep };
    const settings = { hooks: { SessionStart: [{ hooks: [{ ...call }, { ...call }] }, { matcher: deep, hooks: [{ ...call }] }] } };

    registerGlobal(targetDir, settings, { platform: 'linux' });

    const kept = settings.hooks.SessionStart.flatMap((g) => g.hooks).filter((h) => h.command === call.command);
    assert.strictEqual(kept.length, 3);
    assert.ok(kept.every((h) => h.extra === deep));
  });

  test('of identical GSD calls without a matcher one stays; calls with other timeouts both stay', { skip: process.platform === 'win32' }, (t) => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7329-'));
    t.after(() => cleanup(targetDir));
    const call = { ...command('node /x/hooks/gsd-check-update.js'), timeout: FIXTURE_HOOK_TIMEOUT_SECONDS };
    const longer = { ...call, timeout: FIXTURE_HOOK_TIMEOUT_SECONDS + 1 };
    const reordered = { timeout: call.timeout, command: call.command, type: call.type };
    const settings = { hooks: { SessionStart: [{ hooks: [{ ...call }] }, { hooks: [reordered, { ...longer }] }] } };

    registerGlobal(targetDir, settings, { platform: 'linux' });

    const groups = settings.hooks.SessionStart.filter((g) => g.hooks.some((h) => h.command === call.command));
    assert.deepStrictEqual(groups, [{ hooks: [call] }, { hooks: [longer] }]);
  });

  const commandsNaming = (settings, file) => allCommands(settings).filter((c) => c.includes(file));

  test('a home directory with an apostrophe: the portable spelling is the same guard', { skip: process.platform === 'win32' }, (t) => {
    const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7329-')), "O'Brien");
    const saved = Object.keys(homePair(home)).map((key) => [key, process.env[key]]);
    Object.assign(process.env, homePair(home));
    t.after(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      cleanup(path.dirname(home));
    });
    const targetDir = path.join(home, '.claude');
    const settings = {};
    registerGlobal(targetDir, settings, { platform: 'linux', portableHooks: false });

    for (const round of [1, 2, 3]) {
      registerGlobal(targetDir, settings, { platform: 'linux', portableHooks: true });
      for (const file of [GUARD, 'gsd-workflow-guard.js', 'gsd-validate-commit.sh']) {
        assert.strictEqual(commandsNaming(settings, file).length, 1, `${file} after install ${round}`);
      }
    }
  });

  test('a Windows `.sh` upgrade leaves one commit hook, not two identical ones', { skip: process.platform === 'win32' }, (t) => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7329-'));
    t.after(() => cleanup(targetDir));
    const settings = {};
    registerGlobal(targetDir, settings, { platform: 'win32' });
    const [installed] = settings.hooks.PreToolUse.filter((g) => g.hooks[0].command.includes('gsd-validate-commit.sh'));
    const older = { ...installed.hooks[0], command: `bash ${installed.hooks[0].command}` };
    settings.hooks.PreToolUse = [{ matcher: 'Bash', hooks: [older] }, structuredClone(installed)];

    for (const round of [1, 2, 3]) {
      registerGlobal(targetDir, settings, { platform: 'win32' });
      const own = settings.hooks.PreToolUse.filter((g) => g.hooks.some((h) => h.command.includes('gsd-validate-commit.sh')));
      assert.deepStrictEqual(own, [installed], `after install ${round}`);
    }
  });

  test('#338 move: a group of GSD commands only leaves settings.json', (t) => {
    const root = installedTree(t);
    const update = gsdCommand(root, 'gsd-check-update.js');
    fs.unlinkSync(localPath(root));
    writeJson(sharedPath(root), { myKey: true, hooks: { SessionStart: [sessionGroup(update)] } });

    reinstall(root);

    assert.deepStrictEqual(readJson(sharedPath(root)), { myKey: true });
    assert.strictEqual(countOf(readJson(localPath(root)), update), 1);
  });
});

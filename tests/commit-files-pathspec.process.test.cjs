/**
 * #5211: tests that start a real process (bash fences, the secret-read hook)
 * for the shipped commit scoping. The text-only scanner tests stay in
 * commit-files-pathspec.test.cjs.
 */
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { cleanup } = require('./helpers.cjs');
const { createFixture } = require('./fixtures/index.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { isolatedEnv, createHermeticRoot } = require('./helpers/isolated-env.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { shellDashCPayloads } = require('./helpers/shipped-command-scan.cjs');

describe('shipped prompts scope raw git commit with a pathspec: processes (#5211)', { skip: skipUnless('bash') }, () => {
  const root = path.join(__dirname, '..');
  // `onCleanup` receives the teardown callback (t.after or a finally slot).
  function initFixtureRepo(onCleanup, prefix) {
    // The fixture owner inits the repo and makes one empty initial commit.
    const dir = createFixture({ prefix, git: true, planning: false, projectDoc: false });
    onCleanup(() => cleanup(dir));
    const git = (...a) => gitOrThrow(a, { cwd: dir });
    return { dir, git };
  }

  // Runs a bash fence from `cwd` via the process seam; the script lives in .git so it is never staged or swept.
  function runFence(dir, script, cwd = dir) {
    const file = path.join(dir, '.git', 'fence.sh');
    fs.writeFileSync(file, script);
    // A home inside .git keeps the developer's global git config (gpgsign, hooksPath, identity) out of the fence.
    const home = path.join(dir, '.git', 'fence-home');
    fs.mkdirSync(home, { recursive: true });
    return requireExited(runHook(file, [], { interpreter: 'bash', cwd, env: isolatedEnv({ home }) }), 'bash fence');
  }

  // Body of the first bash fence at or after `marker` in `rel`; `bounded` stops the search at the step's `</step>`.
  const bashFenceAfter = (rel, marker) => {
    const all = splitLines(fs.readFileSync(path.join(root, rel), 'utf8'));
    const from = all.findIndex((l) => l.includes(marker));
    // allow-test-rule: source-text-is-the-product (#5211)
    assert.notEqual(from, -1, `${rel}: ${marker} exists`);
    const scope = all.slice(from);
    const blk = scanFencedBlocks(scope).find((b) => b.infoString === 'bash');
    // allow-test-rule: source-text-is-the-product (#5211)
    assert.ok(blk, `${rel}: bash fence after ${marker}`);
    return scope.slice(blk.openLineIdx + 1, blk.closeLineIdx);
  };
  // The fast fence with the task's two paths filled in for its placeholders.
  const fastFence = (p1, p2) => {
    const body = bashFenceAfter('gsd-core/workflows/fast.md', '<step name="commit">');
    // drop the gsd_run resolver line; each case stubs it with the config value under test
    return body.slice(body.findIndex((l) => l.startsWith('COMMIT_DOCS='))).join('\n').split('{path1}').join(p1).split('{path2}').join(p2);
  };
  test('fast.md commit fence (scratch repo): commit_docs=true commits a named .planning path, commit_docs=false excludes it', (t) => {
    for (const docs of ['true', 'false']) {
      const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-5489f-');
      fs.mkdirSync(path.join(dir, '.planning'));
      fs.writeFileSync(path.join(dir, 'code'), 'c');
      fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), 'p');
      const seed = git('rev-parse', 'HEAD');
      const r = runFence(dir, `gsd_run() { echo ${docs}; }\n${fastFence('code', '.planning/STATE.md')}`);
      if (docs === 'false') {
        // A named .planning path is refused: nothing is committed.
        assert.notEqual(r.exitCode, 0);
        assert.equal(git('rev-parse', 'HEAD'), seed);
        fs.writeFileSync(path.join(dir, 'more'), 'm');
        const ok = runFence(dir, `gsd_run() { echo false; }\n${fastFence('code', 'more')}`);
        assert.equal(ok.exitCode, 0, ok.stderr);
      } else assert.equal(r.exitCode, 0, r.stderr);
      const head = git('show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
      assert.deepStrictEqual(head, docs === 'false' ? ['code', 'more'] : ['.planning/STATE.md', 'code']);
    }
  });
  test('fast.md commit fence (scratch repo): another session\'s staged and unstaged work stays out of the commit', (t) => {
    const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-5489f2-');
    for (const f of ['code', 'gone', 'unstaged']) fs.writeFileSync(path.join(dir, f), 's');
    git('add', '-A'); git('commit', '-q', '-m', 'seed');
    fs.writeFileSync(path.join(dir, 'staged'), 'f'); git('add', 'staged');
    fs.writeFileSync(path.join(dir, 'unstaged'), 'f');
    fs.writeFileSync(path.join(dir, 'code'), 'c'); cleanup(path.join(dir, 'gone'));
    const r = runFence(dir, `gsd_run() { echo true; }\n${fastFence('code', 'gone')}`);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepStrictEqual(git('show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['code', 'gone']);
    assert.equal(git('diff', '--cached', '--name-only').trim(), 'staged');
    assert.equal(git('diff', '--name-only').trim(), 'unstaged');
    // A `git mv` leaves the old path in neither the index nor the tree; the new file still has to be staged.
    git('mv', 'code', 'renamed');
    fs.writeFileSync(path.join(dir, 'new'), 'n');
    const moved = runFence(dir, `gsd_run() { echo true; }\n${fastFence('code', 'renamed').split("':(literal)renamed'").join("':(literal)renamed' ':(literal)new'")}`);
    assert.equal(moved.exitCode, 0, moved.stderr);
    assert.deepStrictEqual(git('show', '--name-only', '--no-renames', '--format=', 'HEAD').trim().split('\n').sort(), ['code', 'new', 'renamed']);
  });
  test('the stop-tracking recipe refuses a staged submodule bump under diff.ignoreSubmodules=all', (t) => {
    const recipe = bashFenceAfter('gsd-core/references/planning-config.md', '**Existing tracked files:**').join('\n');
    const gitlink = (git, sha) => git('update-index', '--add', '--cacheinfo', `160000,${sha},sub`);
    const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-5211-sub-');
    fs.mkdirSync(path.join(dir, '.planning'));
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), 's');
    git('add', '.planning/STATE.md'); gitlink(git, 'a'.repeat(40)); git('commit', '-q', '-m', 'seed');
    git('config', 'diff.ignoreSubmodules', 'all');
    gitlink(git, 'b'.repeat(40));
    // Control: git exits 0 here (it throws on 1), so only the pin lets a guard see the bump.
    git('diff', '--cached', '--quiet', '--', ':!.planning');
    const r = runFence(dir, recipe);
    assert.equal(r.exitCode, 1, 'the guard refuses the staged gitlink bump');
    assert.equal(Number(git('rev-list', '--count', 'HEAD')), 2, 'nothing is committed');
  });
  test('pr-branch.md preflight refuses a staged foreign path', (t) => {
    const all = splitLines(fs.readFileSync(path.join(root, 'gsd-core/workflows/pr-branch.md'), 'utf8'));
    const from = all.findIndex((l) => l.startsWith('DIRTY=$(git status'));
    // allow-test-rule: source-text-is-the-product (#5211)
    assert.notEqual(from, -1, 'the preflight exists');
    const len = all.slice(from).findIndex((l) => l === 'fi');
    // allow-test-rule: source-text-is-the-product (#5211)
    assert.notEqual(len, -1, 'the preflight closes with fi');
    const pre = all.slice(from, from + len + 1).join('\n');
    const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-5489b-');
    fs.writeFileSync(path.join(dir, 'seed'), 's'); git('add', 'seed'); git('commit', '-q', '-m', 'seed');
    assert.equal(runFence(dir, pre).exitCode, 0);
    fs.writeFileSync(path.join(dir, 'stray'), 'x'); git('add', 'stray');
    assert.equal(runFence(dir, pre).exitCode, 1);
  });
  for (const rel of ['agents/gsd-debug-session-manager.md', 'agents/gsd-debug-session-manager.compact.md']) {
    test(`${rel} fix commit (scratch repo): commits only the named path and a second run commits nothing`, (t) => {
      // allow-test-rule: source-text-is-the-product (#5211)
      // The prompt line is the command the session manager runs; the test runs it with a real path for the placeholder.
      const line = splitLines(fs.readFileSync(path.join(root, rel), 'utf8')).find((l) => l.includes('diff HEAD --quiet')).trim();
      const cmd = line.split(`':(literal)<file fix touched>'`).join(`':(literal)a b'`);
      const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-2568-');
      fs.writeFileSync(path.join(dir, 'a b'), 'a'); fs.writeFileSync(path.join(dir, 'other'), 'o');
      git('add', '-A'); git('commit', '-q', '-m', 'seed');
      fs.writeFileSync(path.join(dir, 'a b'), 'a2'); fs.writeFileSync(path.join(dir, 'other'), 'o2');
      git('add', 'other');
      assert.equal(runFence(dir, cmd).exitCode, 0);
      assert.deepStrictEqual(git('show', '--name-only', '--format=', 'HEAD').trim().split('\n'), ['a b']);
      assert.equal(git('diff', '--cached', '--name-only').trim(), 'other');
      const head = git('rev-parse', 'HEAD');
      assert.equal(runFence(dir, cmd).exitCode, 0);
      assert.equal(git('rev-parse', 'HEAD'), head);
      // From a subdirectory under diff.relative, a fix outside that directory is still a change.
      git('config', 'diff.relative', 'true');
      fs.writeFileSync(path.join(dir, 'a b'), 'a3');
      const outside = line.split(`':(literal)<file fix touched>'`).join(`':(literal)../a b'`);
      assert.equal(runFence(dir, `mkdir sub && cd sub\n${outside}`).exitCode, 0);
      assert.notEqual(git('rev-parse', 'HEAD'), head);
      // A staged submodule bump is a change even under diff.ignoreSubmodules=all.
      git('clone', '-q', '.', 'sm');
      git('add', 'sm'); git('commit', '-q', '-m', 'seed sm');
      gitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'bump'], { cwd: path.join(dir, 'sm') });
      git('add', 'sm'); git('config', 'diff.ignoreSubmodules', 'all');
      const before = git('rev-parse', 'HEAD');
      assert.equal(runFence(dir, line.split(`':(literal)<file fix touched>'`).join(`':(literal)sm'`)).exitCode, 0);
      assert.notEqual(git('rev-parse', 'HEAD'), before);
    });
  }
  test('the executor WIP example (scratch repo): run from a subdirectory it leaves nothing uncommitted', (t) => {
    // allow-test-rule: source-text-is-the-product (#5211)
    const line = splitLines(fs.readFileSync(path.join(root, 'agents/gsd-executor.md'), 'utf8')).find((l) => l.includes('chore(wip): scratch'));
    const cmd = line.slice(line.indexOf('git add -A'), line.indexOf('`', line.indexOf('git add -A')));
    const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-5211-wip-');
    fs.writeFileSync(path.join(dir, 'root-file'), 'r');
    assert.equal(runFence(dir, `mkdir sub && cd sub && echo s > sub-file\n${cmd}`).exitCode, 0);
    assert.equal(git('status', '--porcelain').trim(), '');
  });
  test('stop-tracking recipe (scratch repo): a failed git rm commits nothing', (t) => {
    const fence = bashFenceAfter('gsd-core/references/planning-config.md', '**Existing tracked files:**').join('\n');
    // The tracked case is the positive control: the same wrapper must log the commit when `git rm` succeeds.
    for (const tracked of [true, false]) {
      const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-5489q-');
      if (tracked) { fs.mkdirSync(path.join(dir, '.planning')); fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), 's'); }
      fs.writeFileSync(path.join(dir, 'code'), 'c');
      git('add', '-A'); git('commit', '-q', '-m', 'seed');
      // With no tracked .planning file `git rm -r --cached .planning/` fails and the && must stop the commit.
      // An empty index makes `git commit` fail anyway, so a wrapper records whether the recipe ran it.
      const log = path.join(dir, 'commit.log');
      const r = runFence(dir, `git() { [ "$1" = commit ] && echo commit >> '${log}'; command git "$@"; }\n${fence}`);
      assert.equal(fs.existsSync(log), tracked, r.stderr);
      if (!tracked) {
        assert.notEqual(r.exitCode, 0);
      }
    }
  });
  test('stop-tracking recipe (scratch repo): a staged foreign file refuses it; a clean index untracks .planning', (t) => {
    const fence = bashFenceAfter('gsd-core/references/planning-config.md', '**Existing tracked files:**').join('\n');
    for (const foreign of [true, false]) {
      const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-5489p-');
      fs.mkdirSync(path.join(dir, '.planning'));
      fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), 's'); fs.writeFileSync(path.join(dir, 'code'), 'c');
      git('add', '-A'); git('commit', '-q', '-m', 'seed');
      if (foreign) { fs.writeFileSync(path.join(dir, 'stray'), 'x'); git('add', 'stray'); }
      const r = runFence(dir, fence);
      assert.equal(r.exitCode, foreign ? 1 : 0, r.stderr);
      assert.equal(Number(git('rev-list', '--count', 'HEAD')), foreign ? 2 : 3);
      assert.equal(git('ls-files', '.planning').trim() === '', !foreign);
    }
  });
  test('stop-tracking recipe (scratch repo): from a subdirectory under diff.relative a staged file outside it refuses it', (t) => {
    const fence = bashFenceAfter('gsd-core/references/planning-config.md', '**Existing tracked files:**').join('\n');
    const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-5489r-');
    for (const d of ['app/.planning', 'other']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    for (const f of ['app/.planning/STATE.md', 'other/o']) fs.writeFileSync(path.join(dir, f), 's');
    git('add', '-A'); git('commit', '-q', '-m', 'seed');
    git('config', 'diff.relative', 'true');
    fs.writeFileSync(path.join(dir, 'other', 'o'), 'o2'); git('add', 'other/o');
    const r = runFence(dir, fence, path.join(dir, 'app'));
    assert.equal(r.exitCode, 1, r.stderr);
    assert.equal(Number(git('rev-list', '--count', 'HEAD')), 2);
    assert.equal(git('diff', '--cached', '--name-only').trim(), 'other/o');
  });

  test('executor step-4 single-repo commit (scratch repo): foreign staged file stays staged', (t) => {
    const fence = bashFenceAfter('agents/gsd-executor.md', '**Otherwise (standard single-repo):**').join('\n')
      .replace("':(literal){step-2 path}'", "':(literal)src/a.ts' ':(literal)src/[b].ts'");
    const { dir, git } = initFixtureRepo((f) => t.after(f), 'gsd-5489e-');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src/a.ts'), 'a'); fs.writeFileSync(path.join(dir, 'stray'), 's');
    git('add', '-A'); git('commit', '-q', '-m', 'seed');
    fs.writeFileSync(path.join(dir, 'src/a.ts'), 'a2'); fs.writeFileSync(path.join(dir, 'src/[b].ts'), 'b'); fs.writeFileSync(path.join(dir, 'src/b.ts'), 'b');
    fs.writeFileSync(path.join(dir, 'stray'), 's2');
    git('add', 'src/a.ts', 'src/[b].ts', 'src/b.ts', 'stray');
    const r = runFence(dir, fence);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepStrictEqual(git('show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['src/[b].ts', 'src/a.ts']);
    assert.equal(git('diff', '--cached', '--name-only').trim(), 'src/b.ts\nstray');
  });
  // Last on purpose: the fail-first proof reports the first failing title, which should be a prompt-fence row.
  test('parity: the scanner sees every -c cluster the secret guard sees', (t) => {
    const home = createHermeticRoot('gsd-5211-hook-');
    t.after(() => cleanup(home));
    const hook = (command) => requireExited(runHook(path.join(__dirname, '..', 'hooks', 'gsd-secret-read-guard.js'), [], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }), env: isolatedEnv({ home }),
    }), command).exitCode;
    for (const flag of ['-c', '-lc', '-ec', '-euc', '-xec']) {
      assert.equal(hook(`bash ${flag} 'cat .env'`), 2, `hook blocks bash ${flag}`);
      assert.equal(shellDashCPayloads(`bash ${flag} 'git commit -m x'`).length, 1, `scanner reads bash ${flag}`);
    }
  });
});

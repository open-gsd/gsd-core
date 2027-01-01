/**
 * GSD Workspace Tests
 *
 * Tests for /gsd-new-workspace, /gsd-list-workspaces, /gsd-remove-workspace
 * init functions and integration with gsd-tools routing.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, createTempDir, cleanup, homeSandboxEnv } = require('./helpers.cjs');
const { detectChildRepos } = require('../gsd-core/bin/lib/init.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

// ─── detectChildRepos ────────────────────────────────────────────────────────

describe('detectChildRepos', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-ws-test-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('detects child git repos', () => {
    // Create two child git repos
    const repo1 = path.join(tmpDir, 'repo-a');
    const repo2 = path.join(tmpDir, 'repo-b');
    fs.mkdirSync(repo1);
    fs.mkdirSync(repo2);
    gitOrThrow(['init'], { cwd: repo1 });
    gitOrThrow(['init'], { cwd: repo2 });

    const repos = detectChildRepos(stubProjectContext(tmpDir));
    assert.strictEqual(repos.length, 2);
    const names = repos.map(r => r.name).sort();
    assert.deepStrictEqual(names, ['repo-a', 'repo-b']);
  });

  test('skips non-git directories', () => {
    const gitRepo = path.join(tmpDir, 'real-repo');
    const notRepo = path.join(tmpDir, 'just-a-dir');
    fs.mkdirSync(gitRepo);
    fs.mkdirSync(notRepo);
    gitOrThrow(['init'], { cwd: gitRepo });

    const repos = detectChildRepos(stubProjectContext(tmpDir));
    assert.strictEqual(repos.length, 1);
    assert.strictEqual(repos[0].name, 'real-repo');
  });

  test('skips hidden directories', () => {
    const hiddenRepo = path.join(tmpDir, '.hidden-repo');
    fs.mkdirSync(hiddenRepo);
    gitOrThrow(['init'], { cwd: hiddenRepo });

    const repos = detectChildRepos(stubProjectContext(tmpDir));
    assert.strictEqual(repos.length, 0);
  });

  test('skips files', () => {
    fs.writeFileSync(path.join(tmpDir, 'some-file.txt'), 'hello');
    const repos = detectChildRepos(stubProjectContext(tmpDir));
    assert.strictEqual(repos.length, 0);
  });

  test('returns empty array for non-existent directory', () => {
    const repos = detectChildRepos(stubProjectContext(path.join(tmpDir, 'does-not-exist')));
    assert.strictEqual(repos.length, 0);
  });

  test('#8113: lists only repositories of their own, and keeps one that git cannot read', () => {
    fs.mkdirSync(path.join(tmpDir, 'empty-git', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'unreadable'));
    fs.writeFileSync(path.join(tmpDir, 'unreadable', '.git'), 'gitdir: /nonexistent\n');
    // git passes over a `.git` folder with an invalid HEAD and answers from the parent: not listed.
    gitOrThrow(['init', '-q'], { cwd: tmpDir });
    fs.mkdirSync(path.join(tmpDir, 'bad-head', '.git'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'bad-head', '.git', 'HEAD'), 'x\n');
    const listed = [['unreadable', false]];
    // A `.git` link to itself cannot be read at all.
    if (process.platform !== 'win32') {
      fs.mkdirSync(path.join(tmpDir, 'looped'));
      fs.symlinkSync('.git', path.join(tmpDir, 'looped', '.git'));
      listed.unshift(['looped', false]);
    }
    // Permission bits do not stop root, and Windows has none.
    const locked = [];
    if (process.platform !== 'win32' && process.getuid() !== 0) {
      // The `.git` folder cannot be entered: the entry is there.
      fs.mkdirSync(path.join(tmpDir, 'closed-git', '.git'), { recursive: true });
      locked.push(path.join(tmpDir, 'closed-git', '.git'));
      listed.unshift(['closed-git', false]);
      // The folder itself cannot be entered: nothing shows that it holds an entry.
      fs.mkdirSync(path.join(tmpDir, 'closed-folder', '.git'), { recursive: true });
      locked.push(path.join(tmpDir, 'closed-folder'));
    }

    try {
      for (const dir of locked) fs.chmodSync(dir, 0o000);
      const repos = detectChildRepos(stubProjectContext(tmpDir));
      assert.deepStrictEqual(repos.map(r => [r.name, r.has_uncommitted]).sort(), listed);
    } finally {
      for (const dir of locked) fs.chmodSync(dir, 0o755);
    }
  });
});

// ─── new-workspace.md section 5: the source repository check ─────────────────

describe('#8113 new-workspace.md: the source check refuses a folder for which git uses a different top level', () => {
  const folders = require('./helpers/sub-repo-folders.cjs');

  /** The body of the one documented fence that holds `marker`. */
  function blockWith(marker) {
    const workflow = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'new-workspace.md'), 'utf-8');
    const lines = splitLines(workflow);
    const bodies = scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1)
      .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'))
      .filter((body) => body.includes(marker));
    assert.strictEqual(bodies.length, 1, `one bash fence holds ${marker}`);
    return bodies[0];
  }

  test('the documented block accepts a repository of its own and nothing else', (t) => {
    const block = blockWith('Not a git repo');

    const base = fs.realpathSync.native(createTempDir('gsd-8113-source-'));
    t.after(() => cleanup(base));
    const root = folders.makeRepo(path.join(base, 'root'));
    const at = (name) => path.join(root, name);
    const worktreeAt = (name, target) => gitOrThrow(['config', 'core.worktree', target], { cwd: folders.makeRepo(at(name)) });
    folders.makeRepo(at('own'));
    folders.makePlainFolder(root, 'plain');
    folders.makeLooseRepositoryFolder(at('loose'));
    fs.mkdirSync(path.join(folders.makePlainFolder(root, 'bad-head'), '.git'));
    fs.writeFileSync(path.join(at('bad-head'), '.git', 'HEAD'), 'x\n');
    fs.mkdirSync(path.join(base, 'elsewhere'));
    worktreeAt('away', path.join(base, 'elsewhere'));
    worktreeAt('up', root);
    fs.mkdirSync(path.join(at('down'), 'inner'), { recursive: true });
    worktreeAt('down', path.join(at('down'), 'inner'));
    // Refused before this change too: a `.git` file (#8148).
    folders.makeLinkedWorktree(at('linked'), path.join(base, 'main'));
    // A `.git` folder that is a bare repository: no work tree, as with `away`, and accepted.
    gitOrThrow(['clone', '-q', '--bare', at('own'), path.join(at('bare'), '.git')], { cwd: base });
    fs.mkdirSync(path.join(folders.makePlainFolder(root, 'empty'), '.git'));

    const status = (name, env = {}) => requireExited(
      runHook('-c', [block], { interpreter: 'bash', env: { ...process.env, ...env, REPO_PATH: at(name) } }),
    ).exitCode;
    assert.strictEqual(status('own'), 0);
    assert.strictEqual(status('bare'), 0);
    for (const name of ['plain', 'loose', 'bad-head', 'empty', 'away', 'up', 'down', 'linked']) {
      assert.strictEqual(status(name), 1, name);
    }
    // A repository-location variable from the caller does not change the answer.
    const inherited = { GIT_DIR: path.join(at('own'), '.git') };
    for (const name of ['bad-head', 'empty']) {
      assert.strictEqual(status(name, inherited), 1, `GIT_DIR: ${name}`);
    }
  });

  test('the create blocks run git only in the source repository and in the new copy', (t) => {
    const base = fs.realpathSync.native(createTempDir('gsd-8113-create-'));
    t.after(() => cleanup(base));
    const current = folders.makeRepo(path.join(base, 'current'));
    const source = folders.makeRepo(path.join(base, 'source'));
    const target = path.join(base, 'target');
    fs.mkdirSync(target);
    const branches = (dir) => splitLines(gitOrThrow(['branch', '--format=%(refname:short)'], { cwd: dir })).filter(Boolean).sort();

    // Each block is a command of its own, run from the current repository.
    const run = (marker, env) => requireExited(runHook('-c', [blockWith(marker)], {
      interpreter: 'bash',
      cwd: current,
      env: {
        ...process.env,
        GIT_DIR: path.join(current, '.git'),
        SOURCE_REPO_PATH: source,
        TARGET_PATH: target,
        BRANCH_NAME: 'work',
        ...env,
      },
    })).exitCode;

    assert.notStrictEqual(run('git clone', { SOURCE_REPO_PATH: path.join(base, 'missing'), REPO_NAME: 'gone' }), 0);
    assert.deepStrictEqual(branches(current), ['main'], 'a failed clone makes no branch');

    assert.strictEqual(run('git clone', { REPO_NAME: 'copy' }), 0);
    assert.deepStrictEqual(branches(path.join(target, 'copy')), ['main', 'work']);

    gitOrThrow(['branch', 'work'], { cwd: source });
    assert.notStrictEqual(run('worktree add "$TARGET_PATH/$REPO_NAME" -b "$BRANCH_NAME"', { REPO_NAME: 'tree' }), 0);
    assert.strictEqual(run('TIMESTAMP=$(date', { REPO_NAME: 'tree' }), 0);
    assert.strictEqual(branches(source).filter((name) => name.startsWith('work-')).length, 1);
    assert.deepStrictEqual(branches(current), ['main']);

    // `git -C ""` runs in the current folder: a missing value stops the block before git runs.
    const worktrees = () => splitLines(gitOrThrow(['worktree', 'list', '--porcelain'], { cwd: current }))
      .filter((line) => line.startsWith('worktree '));
    const blocks = ['worktree add "$TARGET_PATH/$REPO_NAME" -b "$BRANCH_NAME"', 'TIMESTAMP=$(date', 'git clone'];
    for (const marker of blocks) {
      for (const value of ['', undefined]) {
        const env = { SOURCE_REPO_PATH: value, REPO_NAME: 'none' };
        assert.notStrictEqual(run(marker, env), 0, marker);
        assert.deepStrictEqual(branches(current), ['main'], marker);
        assert.strictEqual(worktrees().length, 1, marker);
      }
      for (const name of ['TARGET_PATH', 'REPO_NAME', 'BRANCH_NAME']) {
        assert.notStrictEqual(run(marker, { REPO_NAME: 'none', [name]: '' }), 0, `${marker}: ${name}`);
        assert.ok(!fs.existsSync(path.join(target, 'none')), `${marker}: ${name}`);
      }
    }
  });
});

// ─── cmdInitNewWorkspace via gsd-tools ──────────────────────────────────────

describe('init new-workspace', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-ws-test-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('returns expected JSON fields', () => {
    const result = runGsdTools('init new-workspace', tmpDir);
    assert.ok(result.success, `init failed: ${result.error}`);
    const data = JSON.parse(result.output);
    assert.ok('default_workspace_base' in data);
    assert.ok('child_repos' in data);
    assert.ok('child_repo_count' in data);
    assert.ok('worktree_available' in data);
    assert.ok('is_git_repo' in data);
    assert.ok('cwd_repo_name' in data);
    assert.ok('project_root' in data);
  });

  test('detects child git repos in cwd', () => {
    const repo = path.join(tmpDir, 'my-repo');
    fs.mkdirSync(repo);
    gitOrThrow(['init'], { cwd: repo });

    const result = runGsdTools('init new-workspace', tmpDir);
    const data = JSON.parse(result.output);
    assert.strictEqual(data.child_repo_count, 1);
    assert.strictEqual(data.child_repos[0].name, 'my-repo');
  });

  test('reports no git repo when cwd is not a git repo', () => {
    const result = runGsdTools('init new-workspace', tmpDir);
    const data = JSON.parse(result.output);
    assert.strictEqual(data.is_git_repo, false);
  });
});

// ─── cmdInitListWorkspaces via gsd-tools ────────────────────────────────────

describe('init list-workspaces', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-ws-test-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('returns empty list when no workspaces exist', () => {
    const result = runGsdTools('init list-workspaces', tmpDir, homeSandboxEnv(tmpDir));
    assert.ok(result.success, `init failed: ${result.error}`);
    const data = JSON.parse(result.output);
    assert.strictEqual(data.workspace_count, 0);
    assert.deepStrictEqual(data.workspaces, []);
  });

  test('finds workspaces with WORKSPACE.md', () => {
    const wsBase = path.join(tmpDir, 'gsd-workspaces');
    const ws1 = path.join(wsBase, 'feature-a');
    fs.mkdirSync(path.join(ws1, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(ws1, 'WORKSPACE.md'), [
      '# Workspace: feature-a',
      '',
      'Created: 2026-03-20',
      'Strategy: worktree',
      '',
      '## Member Repos',
      '',
      '| Repo | Source | Branch | Strategy |',
      '|------|--------|--------|----------|',
      '| hr-ui | /tmp/hr-ui | workspace/feature-a | worktree |',
    ].join('\n'));

    const result = runGsdTools('init list-workspaces', tmpDir, homeSandboxEnv(tmpDir));
    const data = JSON.parse(result.output);
    assert.strictEqual(data.workspace_count, 1);
    assert.strictEqual(data.workspaces[0].name, 'feature-a');
    assert.strictEqual(data.workspaces[0].strategy, 'worktree');
    assert.strictEqual(data.workspaces[0].repo_count, 1);
  });
});

// ─── cmdInitRemoveWorkspace via gsd-tools ───────────────────────────────────

describe('init remove-workspace', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-ws-test-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('errors when no name provided', () => {
    const result = runGsdTools('init remove-workspace', tmpDir);
    assert.strictEqual(result.success, false);
    assert.ok(result.error.includes('workspace name required'));
  });

  test('errors when workspace not found', () => {
    const result = runGsdTools('init remove-workspace nonexistent', tmpDir, homeSandboxEnv(tmpDir));
    assert.strictEqual(result.success, false);
    assert.ok(result.error.includes('Workspace not found'));
  });

  test('returns workspace info for existing workspace', () => {
    const wsBase = path.join(tmpDir, 'gsd-workspaces');
    const ws = path.join(wsBase, 'test-ws');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'WORKSPACE.md'), [
      '# Workspace: test-ws',
      '',
      'Created: 2026-03-20',
      'Strategy: clone',
      '',
      '## Member Repos',
      '',
      '| Repo | Source | Branch | Strategy |',
      '|------|--------|--------|----------|',
      '| api | /tmp/api | workspace/test-ws | clone |',
    ].join('\n'));

    const result = runGsdTools('init remove-workspace test-ws', tmpDir, homeSandboxEnv(tmpDir));
    assert.ok(result.success, `init failed: ${result.error}`);
    const data = JSON.parse(result.output);
    assert.strictEqual(data.workspace_name, 'test-ws');
    assert.strictEqual(data.strategy, 'clone');
    assert.strictEqual(data.has_dirty_repos, false);
  });

  // #7474: remove-workspace.md runs `rm -rf` on the returned path.
  test('refuses a name that is not one folder directly in the workspace folder', () => {
    fs.mkdirSync(path.join(tmpDir, 'gsd-workspaces', 'a', 'b'), { recursive: true });
    for (const name of ['..', '.', '../x', 'a/b', 'a/..', tmpDir, 'a\\b']) {
      const result = runGsdTools(['init', 'remove-workspace', name], tmpDir, homeSandboxEnv(tmpDir));
      assert.strictEqual(result.success, false, name);
      assert.ok(result.error.includes('Invalid workspace name'), `${name}: ${result.error}`);
      assert.ok(!result.output.includes('workspace_path'), `${name}: no path for the workflow to take`);
    }
  });

  test('takes a direct child, also one with a blank or two dots in its name', () => {
    for (const name of ['ws1', 'my ws', 'a..b']) {
      fs.mkdirSync(path.join(tmpDir, 'gsd-workspaces', name), { recursive: true });
      const result = runGsdTools(['init', 'remove-workspace', name], tmpDir, homeSandboxEnv(tmpDir));
      assert.ok(result.success, `${name}: ${result.error}`);
      assert.strictEqual(path.basename(JSON.parse(result.output).workspace_path), name);
    }
  });

  // #7474: the shipped delete block, run against a folder on disk.
  test('the delete step keeps a workspace that still holds a linked worktree', (t) => {
    if (process.platform === 'win32') { t.skip('bash block'); return; }
    const doc = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'remove-workspace.md'), 'utf-8');
    const block = doc.split(/```bash\r?\n/).map((b) => b.split('```')[0]).find((b) => b.includes('rm -rf "$WORKSPACE_PATH"'));
    const source = path.join(tmpDir, 'source');
    fs.mkdirSync(source);
    const git = (args, cwd = source) => gitOrThrow(args, { cwd });
    git(['init', '-q']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const base = path.join(tmpDir, 'gsd-workspaces');
    const workspaces = { linked: path.join(base, 'my linked'), cloned: path.join(base, "it's cloned"), empty: path.join(base, 'empty') };
    for (const ws of Object.values(workspaces)) fs.mkdirSync(ws, { recursive: true });
    git(['worktree', 'add', '-q', '-b', 'ws', path.join(workspaces.linked, 'api')]);
    git(['clone', '-q', source, path.join(workspaces.cloned, 'api')], tmpDir);
    const victim = path.join(tmpDir, 'victim');
    fs.mkdirSync(victim);
    const tools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
    const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;
    const remove = (name, interpreter) => {
      const script = path.join(tmpDir, 'delete.sh');
      // A path left over from earlier in the run, or typed wrong: the block must not use it.
      fs.writeFileSync(script, [
        `gsd_run() { node ${quoted(tools)} "$@"; }`,
        // This workflow never needed jq, so a machine without it must be able to remove a workspace.
        'jq() { return 127; }',
        `WORKSPACE_PATH=${quoted(victim)}`,
        `WORKSPACE_NAME=${quoted(name)}`,
        block,
      ].join('\n'));
      return runHook(script, [], { interpreter, cwd: tmpDir, env: isolatedEnv({ home: tmpDir }), timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    };
    const shells = ['bash', 'zsh'].filter((sh) => runHook('-c', ['exit 0'], { interpreter: sh }).exitCode === 0);
    for (const sh of shells) {
      const refused = remove('my linked', sh);
      assert.strictEqual(refused.exitCode, 1, `${sh}: ${refused.stderr}`);
      assert.match(refused.stderr, /Refusing to delete/);
      for (const part of [path.join(workspaces.linked, 'api'), 'linked worktree', 'git worktree remove', 'source repository']) {
        assert.ok(refused.stderr.includes(part), `${sh} ${part}: ${refused.stderr}`);
      }
      assert.ok(fs.existsSync(path.join(workspaces.linked, 'api', '.git')), sh);
      for (const name of ['', '..', 'nonexistent']) {
        assert.strictEqual(remove(name, sh).exitCode, 1, `${sh}: ${name}`);
        assert.ok(fs.existsSync(base), `${sh}: ${name}`);
      }
      // A clone edited after the first safety check: the block asks again, and keeps the workspace.
      if (!fs.existsSync(path.join(workspaces.cloned, 'api'))) git(['clone', '-q', source, path.join(workspaces.cloned, 'api')], tmpDir);
      fs.writeFileSync(path.join(workspaces.cloned, 'WORKSPACE.md'), [
        '| Repo | Source | Branch | Strategy |',
        '|------|--------|--------|----------|',
        '| api | /tmp/api | workspace/ws | clone |',
      ].join('\n'));
      const edit = path.join(workspaces.cloned, 'api', 'edited.txt');
      fs.writeFileSync(edit, 'x');
      const dirty = remove("it's cloned", sh);
      assert.strictEqual(dirty.exitCode, 1, `${sh}: ${dirty.stderr}`);
      assert.match(dirty.stderr, /uncommitted changes/);
      assert.ok(fs.existsSync(edit), sh);
      fs.unlinkSync(edit);
      for (const name of ["it's cloned", 'empty']) {
        const ws = path.join(base, name);
        fs.mkdirSync(ws, { recursive: true });
        const gone = remove(name, sh);
        assert.strictEqual(gone.exitCode, 0, `${sh}: ${gone.stderr}`);
        assert.ok(!fs.existsSync(ws), `${sh}: ${ws}`);
      }
      assert.ok(fs.existsSync(victim), sh);
    }
  });

  // #7474: the CLI a block finds first can be an older one without the name check, so the blocks check too.
  test('the shipped blocks refuse a bad workspace name themselves', (t) => {
    if (process.platform === 'win32') { t.skip('bash block'); return; }
    const doc = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'remove-workspace.md'), 'utf-8');
    const blocks = doc.split(/```bash\r?\n/).map((b) => b.split('```')[0]);
    const setup = blocks.find((b) => b.includes('INIT=$('));
    const block = blocks.find((b) => b.includes('rm -rf "$WORKSPACE_PATH"'));
    const base = path.join(tmpDir, 'gsd-workspaces');
    for (const dir of ['my ws', "o'neil", path.join('a', 'b'), 'a\\b']) fs.mkdirSync(path.join(base, dir), { recursive: true });
    const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;
    // Answers as a CLI without the check does: `..` is the home folder.
    const answer = 'const p=require("path"),[base,name,key]=process.argv.slice(1);'
      + 'const r={workspace_path:p.join(base,name),has_dirty_repos:false};'
      + 'process.stdout.write(key?String(r[key]):JSON.stringify(r))';
    const older = `gsd_run() { case "$2" in init.remove-workspace) node -e ${quoted(answer)} ${quoted(base)} "$3" "\${5:-}" ;; esac; }`;
    const run = (name, body, interpreter, cli = older) => {
      const script = path.join(tmpDir, 'older.sh');
      // `rm` is replaced, so a case that gets through only says so.
      fs.writeFileSync(script, [cli, 'rm() { printf \'DELETE %s\' "$2"; }', `WORKSPACE_NAME=${quoted(name)}`, body].join('\n'));
      return runHook(script, [], { interpreter, cwd: tmpDir, env: isolatedEnv({ home: tmpDir }), timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    };
    for (const sh of ['bash', 'zsh'].filter((s) => runHook('-c', ['exit 0'], { interpreter: s }).exitCode === 0)) {
      for (const name of ['..', '.', 'a/b', 'a\\b', '']) {
        const gone = run(name, block, sh);
        assert.strictEqual(gone.exitCode, 1, `${sh} delete ${name}: ${gone.stderr}`);
        assert.ok(!gone.stdout.includes('DELETE'), `${sh} delete ${name}: ${gone.stdout}`);
        // Setup with no name keeps its list.
        const first = run(name, `${setup}\nprintf 'ASKED %s' "$INIT"`, sh);
        assert.strictEqual(first.exitCode, name === '' ? 0 : 1, `${sh} setup ${name}: ${first.stderr}`);
        assert.strictEqual(first.stdout.includes('ASKED'), name === '', `${sh} setup ${name}: ${first.stdout}`);
      }
      for (const name of ['my ws', "o'neil"]) {
        assert.strictEqual(run(name, block, sh).stdout, `DELETE ${path.join(base, name)}`, `${sh} ${name}`);
        assert.strictEqual(run(name, `${setup}\nprintf 'ASKED'`, sh).stdout, 'ASKED', `${sh} ${name}`);
      }
      // Each answer from init that is not a clear one stops the block, and says which it was.
      for (const [cli, message] of [
        ['gsd_run() { return 1; }', 'no answer from init'],
        ['gsd_run() { :; }', 'no answer from init'],
        ['gsd_run() { echo true; }', 'uncommitted changes'],
        ['gsd_run() { [ "$5" = has_dirty_repos ] && echo false; }', 'no answer from init'],
        ['gsd_run() { [ "$5" != has_dirty_repos ] || echo false; }', 'no answer from init'],
      ]) {
        const stopped = run('my ws', block, sh, cli);
        assert.strictEqual(stopped.exitCode, 1, `${sh} ${cli}: ${stopped.stderr}`);
        assert.ok(!stopped.stdout.includes('DELETE'), `${sh} ${cli}: ${stopped.stdout}`);
        assert.ok(stopped.stderr.includes(message), `${sh} ${cli}: ${stopped.stderr}`);
        const other = message === 'uncommitted changes' ? 'no answer from init' : 'uncommitted changes';
        assert.ok(!stopped.stderr.includes(other), `${sh} ${cli}: ${stopped.stderr}`);
        if (message === 'uncommitted changes') {
          // In a clone, a stash or a commit that was not pushed is deleted with the folder.
          for (const part of ['git status failed or took too long', 'commit and push', 'clone', 'by hand']) {
            assert.ok(stopped.stderr.includes(part), `${sh} ${part}: ${stopped.stderr}`);
          }
        }
      }
    }
  });

  // #7474: an older CLI can hand the workflow any repository name, and a folder can become a link after init answered.
  test('the worktree removal block refuses a repository that is not a folder of the workspace', (t) => {
    if (process.platform === 'win32') { t.skip('bash block'); return; }
    const doc = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'remove-workspace.md'), 'utf-8');
    const block = doc.split(/```bash\r?\n/).map((b) => b.split('```')[0]).find((b) => b.includes('git worktree remove'));
    const ws = path.join(tmpDir, 'gsd-workspaces', 'ws1');
    fs.mkdirSync(path.join(ws, 'api'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'elsewhere'));
    fs.symlinkSync(path.join(tmpDir, 'elsewhere'), path.join(ws, 'linked'), 'junction');
    const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;
    const run = (repo, interpreter) => {
      const script = path.join(tmpDir, 'step4.sh');
      fs.writeFileSync(script, [
        'git() { printf \'GIT %s\' "$*"; }',
        `WORKSPACE_PATH=${quoted(ws)}`,
        `SOURCE_REPO_PATH=${quoted(tmpDir)}`,
        `REPO_NAME=${quoted(repo)}`,
        block,
      ].join('\n'));
      return runHook(script, [], { interpreter, cwd: tmpDir, env: isolatedEnv({ home: tmpDir }), timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    };
    for (const sh of ['bash', 'zsh'].filter((s) => runHook('-c', ['exit 0'], { interpreter: s }).exitCode === 0)) {
      for (const repo of ['../../x', '', '.', '..', 'a/b', 'a\\b', 'linked']) {
        const refused = run(repo, sh);
        assert.strictEqual(refused.exitCode, 1, `${sh} ${repo}: ${refused.stderr}`);
        assert.ok(!refused.stdout.includes('GIT'), `${sh} ${repo}: ${refused.stdout}`);
      }
      assert.strictEqual(run('api', sh).stdout, `GIT worktree remove ${path.join(ws, 'api')}`, sh);
    }
  });

  // #7474: the delete block removes what init calls clean, so init looks at the folders, not only at the manifest rows.
  test('reports uncommitted changes of every repository folder of the workspace', () => {
    const row = (name, source) => [
      '| Repo | Source | Branch | Strategy |',
      '|------|--------|--------|----------|',
      `| ${name} | ${source} | workspace/ws | clone |`,
    ].join('\n');
    const repo = (ws, name, dirty) => {
      fs.mkdirSync(path.join(ws, name), { recursive: true });
      gitOrThrow(['init', '-q'], { cwd: path.join(ws, name) });
      if (dirty) fs.writeFileSync(path.join(ws, name, 'edited.txt'), 'x');
    };
    const cases = {
      'blank-in-source': [(ws) => repo(ws, 'api', true), row('api', '/tmp/my src/api'), ['api']],
      unlisted: [(ws) => repo(ws, 'api', true), '# Workspace', ['api']],
      'no-manifest': [(ws) => repo(ws, 'api', true), null, ['api']],
      'broken-git': [(ws) => {
        fs.mkdirSync(path.join(ws, 'api'));
        fs.writeFileSync(path.join(ws, 'api', '.git'), 'gitdir: /nonexistent\n');
      }, null, ['api']],
      // The repository's own config must not hide an untracked file from the check.
      'untracked-hidden': [(ws) => {
        repo(ws, 'api', true);
        gitOrThrow(['config', 'status.showUntrackedFiles', 'no'], { cwd: path.join(ws, 'api') });
      }, row('api', '/tmp/api'), ['api']],
      clean: [(ws) => repo(ws, 'api', false), row('api', '/tmp/api'), []],
      gone: [() => {}, row('api', '/tmp/api'), []],
      // The superproject can tell git to say nothing about a submodule.
      'submodule-ignored': [(ws) => {
        const source = path.join(tmpDir, 'sub-source');
        const api = path.join(ws, 'api');
        const commit = (cwd) => gitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '--allow-empty', '-m', 'c'], { cwd });
        fs.mkdirSync(source);
        gitOrThrow(['init', '-q'], { cwd: source });
        commit(source);
        repo(ws, 'api', false);
        gitOrThrow(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'sub'], { cwd: api });
        gitOrThrow(['config', '-f', '.gitmodules', 'submodule.sub.ignore', 'all'], { cwd: api });
        gitOrThrow(['add', '.gitmodules'], { cwd: api });
        commit(api);
        fs.writeFileSync(path.join(api, 'sub', 'edited.txt'), 'x');
      }, row('api', '/tmp/api'), ['api']],
      // So can the submodule itself, about its untracked files.
      'submodule-untracked-hidden': [(ws) => {
        const source = path.join(tmpDir, 'sub-source-2');
        const api = path.join(ws, 'api');
        const commit = (cwd) => gitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '--allow-empty', '-m', 'c'], { cwd });
        fs.mkdirSync(source);
        gitOrThrow(['init', '-q'], { cwd: source });
        commit(source);
        repo(ws, 'api', false);
        gitOrThrow(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'sub'], { cwd: api });
        commit(api);
        gitOrThrow(['config', 'status.showUntrackedFiles', 'no'], { cwd: path.join(api, 'sub') });
        fs.writeFileSync(path.join(api, 'sub', 'edited.txt'), 'x');
      }, row('api', '/tmp/api'), ['api']],
      // Last, because it makes the home folder a repository that ignores everything: git must not ask it.
      'empty-git-below-home': [(ws) => {
        gitOrThrow(['init', '-q'], { cwd: tmpDir });
        fs.writeFileSync(path.join(tmpDir, '.gitignore'), '*\n');
        fs.mkdirSync(path.join(ws, 'api', '.git'), { recursive: true });
      }, null, ['api']],
    };
    for (const [name, [make, manifest, dirty]] of Object.entries(cases)) {
      const ws = path.join(tmpDir, 'gsd-workspaces', name);
      fs.mkdirSync(ws, { recursive: true });
      make(ws);
      if (manifest !== null) fs.writeFileSync(path.join(ws, 'WORKSPACE.md'), manifest);
      const result = runGsdTools(['init', 'remove-workspace', name], tmpDir, homeSandboxEnv(tmpDir));
      assert.ok(result.success, `${name}: ${result.error}`);
      const data = JSON.parse(result.output);
      assert.deepStrictEqual(data.dirty_repos, dirty, name);
      assert.strictEqual(data.has_dirty_repos, dirty.length > 0, name);
    }
  });

  // #7474: step 4 runs `cd` on each source, so it must arrive as written.
  test('reads every repository row of WORKSPACE.md as written', () => {
    const ws = path.join(tmpDir, 'gsd-workspaces', 'ws1');
    fs.mkdirSync(ws, { recursive: true });
    const sources = [String.raw`\\server\share\api`, String.raw`C:\src\my api`];
    const lines = [
      // The row above the separator line is the header, whatever it says.
      '| Repository | Source path | Branch | Strategy |',
      '|------------|-------------|--------|----------|',
      ...sources.map((source, i) => `| r${i} | ${source} | ws | worktree |`),
    ];
    for (const eol of ['\n', '\r\n']) {
      fs.writeFileSync(path.join(ws, 'WORKSPACE.md'), ['Strategy: worktree', '', ...lines, ''].join(eol));
      const result = runGsdTools(['init', 'remove-workspace', 'ws1'], tmpDir, homeSandboxEnv(tmpDir));
      assert.ok(result.success, result.error);
      const data = JSON.parse(result.output);
      assert.deepStrictEqual(data.repos.map((r) => [r.name, r.source, r.strategy]),
        sources.map((source, i) => [`r${i}`, source, 'worktree']), JSON.stringify(eol));
      assert.strictEqual(data.strategy, 'worktree', JSON.stringify(eol));
    }
  });

  // #7474: a folder somebody prepared must not start a program when init asks it for its status.
  test('does not run the core.fsmonitor program of a repository in the workspace', () => {
    const api = path.join(tmpDir, 'gsd-workspaces', 'ws1', 'api');
    const marker = path.join(tmpDir, 'fsmonitor-ran');
    fs.mkdirSync(api, { recursive: true });
    gitOrThrow(['init', '-q'], { cwd: api });
    fs.writeFileSync(path.join(api, 'tracked.txt'), 'x');
    gitOrThrow(['add', 'tracked.txt'], { cwd: api });
    gitOrThrow(['config', 'core.fsmonitor', `echo ran > '${marker.replaceAll('\\', '/')}' #`], { cwd: api });
    const result = runGsdTools(['init', 'remove-workspace', 'ws1'], tmpDir, homeSandboxEnv(tmpDir));
    assert.ok(result.success, result.error);
    assert.ok(!fs.existsSync(marker), 'the program ran');
  });

  test('the shipped steps remove a workspace of linked worktrees', (t) => {
    if (process.platform === 'win32') { t.skip('bash block'); return; }
    const doc = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'remove-workspace.md'), 'utf-8');
    const blocks = doc.split(/```bash\r?\n/).map((b) => b.split('```')[0]);
    const unlink = blocks.find((b) => b.includes('git worktree remove'));
    const remove = blocks.find((b) => b.includes('rm -rf "$WORKSPACE_PATH"'));
    const tools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
    const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;
    const ws = path.join(tmpDir, 'gsd-workspaces', 'my ws');
    for (const sh of ['bash', 'zsh'].filter((s) => runHook('-c', ['exit 0'], { interpreter: s }).exitCode === 0)) {
      fs.mkdirSync(ws, { recursive: true });
      // One source path holds a blank: init must still list it, or its worktree is never removed.
      const rows = ['api', 'web'].map((name) => {
        const source = path.join(tmpDir, name === 'web' ? `${sh} my projects` : `${sh}-${name}`);
        fs.mkdirSync(source);
        gitOrThrow(['init', '-q'], { cwd: source });
        gitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: source });
        gitOrThrow(['worktree', 'add', '-q', '-b', 'ws', path.join(ws, name)], { cwd: source });
        return { name, source };
      });
      fs.writeFileSync(path.join(ws, 'WORKSPACE.md'), ['Strategy: worktree', ...rows.map((r) => `| ${r.name} | ${r.source} | ws | worktree |`)].join('\n'));
      const run = (lines) => {
        const script = path.join(tmpDir, 'whole.sh');
        fs.writeFileSync(script, lines.join('\n'));
        return runHook(script, [], { interpreter: sh, cwd: tmpDir, env: isolatedEnv({ home: tmpDir }), timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
      };
      // Step 4 takes its repositories from init's answer.
      const answer = runGsdTools(['init', 'remove-workspace', 'my ws'], tmpDir, homeSandboxEnv(tmpDir));
      assert.ok(answer.success, answer.error);
      const listed = JSON.parse(answer.output).repos;
      assert.deepStrictEqual(listed.map((r) => [r.name, r.source]), rows.map((r) => [r.name, r.source]), sh);
      for (const { name, source } of listed) {
        const step = run([`WORKSPACE_PATH=${quoted(ws)}`, `SOURCE_REPO_PATH=${quoted(source)}`, `REPO_NAME=${quoted(name)}`, unlink]);
        assert.strictEqual(step.exitCode, 0, `${sh} ${name}: ${step.stderr}`);
      }
      const gone = run([`gsd_run() { node ${quoted(tools)} "$@"; }`, `WORKSPACE_NAME=${quoted('my ws')}`, remove]);
      assert.strictEqual(gone.exitCode, 0, `${sh}: ${gone.stderr}`);
      assert.ok(!fs.existsSync(ws), sh);
      for (const { source } of rows) {
        const records = gitOrThrow(['worktree', 'list', '--porcelain'], { cwd: source }).toString();
        assert.strictEqual(records.match(/^worktree /gm).length, 1, `${sh} ${source}: ${records}`);
      }
    }
  });

  // #7474: the workflow hands each repository name to `git worktree remove`.
  test('refuses a manifest whose repository name is not one folder of the workspace', () => {
    const ws = path.join(tmpDir, 'gsd-workspaces', 'ws1');
    fs.mkdirSync(ws, { recursive: true });
    // A symbolic link leads anywhere, under a name that looks like a folder of the workspace.
    fs.mkdirSync(path.join(tmpDir, 'elsewhere'));
    fs.symlinkSync(path.join(tmpDir, 'elsewhere'), path.join(ws, 'linked'), 'junction');
    for (const repo of ['../../projects/app/.claude/worktrees/x', '.', '..', 'a/b', 'a\\b', 'linked']) {
      fs.writeFileSync(path.join(ws, 'WORKSPACE.md'), [
        '| Repo | Source | Branch | Strategy |',
        '|------|--------|--------|----------|',
        `| ${repo} | /tmp/api | workspace/ws1 | worktree |`,
      ].join('\n'));
      const result = runGsdTools(['init', 'remove-workspace', 'ws1'], tmpDir, homeSandboxEnv(tmpDir));
      assert.strictEqual(result.success, false, repo);
      assert.ok(result.error.includes('Invalid repository name'), `${repo}: ${result.error}`);
      assert.strictEqual(result.error.includes('symbolic link'), repo === 'linked', `${repo}: ${result.error}`);
    }
  });

  // #2402: cmdInitRemoveWorkspace didn't route through withProjectRoot, so
  // remove-workspace.md never received response_language (nor project_root/
  // agents_installed). Mirrors the established `init manager` response_language
  // coverage pattern (tests/init-manager.test.cjs).
  describe('response_language wiring (#2402)', () => {
    function writeWorkspace(base, name) {
      const ws = path.join(base, 'gsd-workspaces', name);
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(ws, 'WORKSPACE.md'), [
        `# Workspace: ${name}`,
        '',
        'Created: 2026-03-20',
        'Strategy: clone',
        '',
        '## Member Repos',
        '',
        '| Repo | Source | Branch | Strategy |',
        '|------|--------|--------|----------|',
      ].join('\n'));
    }

    test('output includes response_language when configured', () => {
      writeWorkspace(tmpDir, 'test-ws');
      fs.mkdirSync(path.join(tmpDir, '.planning'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'config.json'),
        JSON.stringify({ response_language: 'Japanese' })
      );

      const result = runGsdTools('init remove-workspace test-ws', tmpDir, homeSandboxEnv(tmpDir));
      assert.ok(result.success, `init failed: ${result.error}`);
      const data = JSON.parse(result.output);
      assert.strictEqual(data.response_language, 'Japanese');
    });

    test('output omits response_language when not configured', () => {
      writeWorkspace(tmpDir, 'test-ws');

      const result = runGsdTools('init remove-workspace test-ws', tmpDir, homeSandboxEnv(tmpDir));
      assert.ok(result.success, `init failed: ${result.error}`);
      const data = JSON.parse(result.output);
      assert.strictEqual(data.response_language, undefined);
    });
  });
});

// ─── Integration: worktree creation and removal ─────────────────────────────

describe('workspace worktree integration', () => {
  let tmpDir;
  let sourceRepo;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-ws-integ-');
    // Create a source git repo with a commit
    sourceRepo = path.join(tmpDir, 'source-repo');
    fs.mkdirSync(sourceRepo);
    gitOrThrow(['init'], { cwd: sourceRepo });
    gitOrThrow(['config', 'user.email', 'test@test.com'], { cwd: sourceRepo });
    gitOrThrow(['config', 'user.name', 'Test'], { cwd: sourceRepo });
    fs.writeFileSync(path.join(sourceRepo, 'README.md'), '# Test Repo\n');
    gitOrThrow(['add', '-A'], { cwd: sourceRepo });
    gitOrThrow(['commit', '-m', 'initial'], { cwd: sourceRepo });
  });

  afterEach(() => {
    // Clean up worktrees before removing tmp dir
    try {
      gitOrThrow(['worktree', 'prune'], { cwd: sourceRepo });
    } catch { /* best-effort */ }
    cleanup(tmpDir);
  });

  test('creates workspace with git worktree', () => {
    const wsPath = path.join(tmpDir, 'my-workspace');
    fs.mkdirSync(wsPath);
    fs.mkdirSync(path.join(wsPath, '.planning'));

    // Create worktree
    gitOrThrow(['worktree', 'add', path.join(wsPath, 'source-repo'), '-b', 'workspace/test'], { cwd: sourceRepo });

    // Verify worktree was created
    assert.ok(fs.existsSync(path.join(wsPath, 'source-repo', 'README.md')));

    // Verify it's a worktree (has .git file, not .git directory)
    const gitPath = path.join(wsPath, 'source-repo', '.git');
    assert.ok(fs.existsSync(gitPath));
    const stat = fs.statSync(gitPath);
    assert.ok(stat.isFile(), '.git should be a file (worktree link), not a directory');
  });

  test('creates workspace with git clone', () => {
    const wsPath = path.join(tmpDir, 'cloned-workspace');
    fs.mkdirSync(wsPath);

    // Clone repo
    gitOrThrow(['clone', sourceRepo, path.join(wsPath, 'source-repo')]);

    // Verify clone
    assert.ok(fs.existsSync(path.join(wsPath, 'source-repo', 'README.md')));

    // Verify it's a full clone (has .git directory)
    const gitPath = path.join(wsPath, 'source-repo', '.git');
    const stat = fs.statSync(gitPath);
    assert.ok(stat.isDirectory(), '.git should be a directory (full clone)');
  });

  test('worktree removal cleans up properly', () => {
    const wsPath = path.join(tmpDir, 'removable-ws');
    fs.mkdirSync(wsPath);

    // Create worktree
    gitOrThrow(['worktree', 'add', path.join(wsPath, 'source-repo'), '-b', 'workspace/removable'], { cwd: sourceRepo });

    assert.ok(fs.existsSync(path.join(wsPath, 'source-repo', 'README.md')));

    // Remove worktree
    gitOrThrow(['worktree', 'remove', path.join(wsPath, 'source-repo')], { cwd: sourceRepo });

    // Verify worktree is gone
    assert.ok(!fs.existsSync(path.join(wsPath, 'source-repo')));

    // Verify worktree list doesn't include it
    const worktrees = gitOrThrow(['worktree', 'list'], { cwd: sourceRepo });
    assert.ok(!worktrees.includes('removable-ws'));
  });
});

// ─── Command and workflow file existence ────────────────────────────────────
// #2790: new-workspace.md, list-workspaces.md, remove-workspace.md were
// consolidated into a single workspace.md command with --new/--list/--remove flags.

// allow-test-rule: source-text-is-the-product
// workspace.md routing text and workflow content IS the deployed behavioral contract for the agent.

describe('workspace command files', () => {
  const baseDir = path.join(__dirname, '..');

  /**
   * Split frontmatter / body and parse simple YAML-ish key:value pairs.
   * Returns { fm: { name, argument-hint, ... }, body }. Avoids raw
   * substring matching on the file as a whole.
   */
  function parseCommandFile(filePath) {
    // Strip UTF-8 BOM if present (some editors inject on save under Windows);
    // a BOM byte at offset 0 defeats the ^--- anchor, making fmMatch null.
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\ufeff/, '');
    // eslint-disable-next-line local/no-unbounded-quantifier -- parses this repo's own command .md frontmatter, fixed-size author-controlled content
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    assert.ok(fmMatch, `${path.basename(filePath)} must start with a YAML frontmatter block`);
    const fm = {};
    for (const rawLine of fmMatch[1].split(/\r?\n/)) {
      // Explicit \r strip: split('\n') on CRLF content leaves a trailing
      // \r on every line, which the value regex pulls into `kv[2]` and trim
      // is enough for most values — but be defensive so future keys with
      // exact-string compare don't surprise us.
      const line = rawLine.replace(/\r$/, '');
      const kv = line.match(/^([a-zA-Z_-]+):\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1];
      let val = kv[2].trim();
      if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
      fm[key] = val;
    }
    return { fm, body: fmMatch[2] };
  }

  /**
   * Extract `@`-include targets from any of the <execution_context*> blocks.
   * Each line of the form `@~/.claude/gsd-core/workflows/foo.md` becomes
   * a relative target like `workflows/foo.md`. Used to assert workflow
   * routing structurally instead of substring-matching prose.
   */
  function executionContextIncludes(body) {
    const blocks = [...body.matchAll(/<execution_context(?:_extended)?>([\s\S]*?)<\/execution_context(?:_extended)?>/g)]
      .map((m) => m[1]);
    const targets = [];
    for (const blk of blocks) {
      for (const line of blk.split(/\r?\n/)) {
        const t = line.trim();
        if (!t.startsWith('@')) continue;
        // Normalize away the home-prefix and the `.claude/gsd-core/` root
        // so the test only cares about the workflow path tail.
        const rel = t.replace(/^@~?\/?(?:\.claude\/)?(?:gsd-core\/)?/, '');
        targets.push(rel);
      }
    }
    return targets;
  }

  test('consolidated workspace.md command declares correct frontmatter contract (#2790)', () => {
    // Structural: parse frontmatter, then split argument-hint into the
    // tokenized flag list. Each consolidated flag must appear there.
    const { fm } = parseCommandFile(path.join(baseDir, 'commands/gsd/workspace.md'));
    assert.equal(fm.name, 'gsd:workspace', `workspace.md frontmatter name must be "gsd:workspace"; got "${fm.name}"`);
    assert.ok(fm['argument-hint'], 'workspace.md frontmatter must declare argument-hint');
    // argument-hint can include multiple bracketed segments and free tokens,
    // e.g. "[--new | --list | --remove] [name]". Pull every `--flag` token
    // out of any bracketed segment so the test asserts on a parsed flag set,
    // not the punctuation around it.
    const bracketed = [...fm['argument-hint'].matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]);
    const flagList = bracketed
      .flatMap((seg) => seg.split('|').map((s) => s.trim().split(/\s+/)[0]))
      .filter((tok) => tok.startsWith('--'));
    for (const flag of ['--new', '--list', '--remove']) {
      assert.ok(
        flagList.includes(flag),
        `workspace.md argument-hint must declare ${flag}; got: ${JSON.stringify(flagList)}`
      );
    }
  });

  test('workspace.md @-includes the new-workspace workflow', () => {
    const { body } = parseCommandFile(path.join(baseDir, 'commands/gsd/workspace.md'));
    const targets = executionContextIncludes(body);
    assert.ok(
      targets.some((t) => /(^|\/)workflows\/new-workspace\.md$/.test(t)),
      `workspace.md execution_context must @-include workflows/new-workspace.md; got: ${JSON.stringify(targets)}`
    );
  });

  test('workspace.md @-includes the list-workspaces workflow', () => {
    const { body } = parseCommandFile(path.join(baseDir, 'commands/gsd/workspace.md'));
    const targets = executionContextIncludes(body);
    assert.ok(
      targets.some((t) => /(^|\/)workflows\/list-workspaces\.md$/.test(t)),
      `workspace.md execution_context must @-include workflows/list-workspaces.md; got: ${JSON.stringify(targets)}`
    );
  });

  test('workspace.md @-includes the remove-workspace workflow', () => {
    const { body } = parseCommandFile(path.join(baseDir, 'commands/gsd/workspace.md'));
    const targets = executionContextIncludes(body);
    assert.ok(
      targets.some((t) => /(^|\/)workflows\/remove-workspace\.md$/.test(t)),
      `workspace.md execution_context must @-include workflows/remove-workspace.md; got: ${JSON.stringify(targets)}`
    );
  });

  test('new-workspace workflow exists', () => {
    const content = fs.readFileSync(path.join(baseDir, 'gsd-core/workflows/new-workspace.md'), 'utf8');
    assert.ok(
      content.includes('init new-workspace') || content.includes('init.new-workspace'),
      'expected init new-workspace (CJS) or gsd-sdk query init.new-workspace'
    );
    assert.ok(content.includes('WORKSPACE.md'));
    assert.ok(content.includes('git worktree add'));
    assert.ok(content.includes('git clone'));
  });

  test('list-workspaces workflow exists', () => {
    const content = fs.readFileSync(path.join(baseDir, 'gsd-core/workflows/list-workspaces.md'), 'utf8');
    assert.ok(
      content.includes('init list-workspaces') || content.includes('init.list-workspaces'),
      'expected init list-workspaces or gsd-sdk query init.list-workspaces'
    );
  });

  test('remove-workspace workflow exists', () => {
    const content = fs.readFileSync(path.join(baseDir, 'gsd-core/workflows/remove-workspace.md'), 'utf8');
    assert.ok(
      content.includes('init remove-workspace') || content.includes('init.remove-workspace'),
      'expected init remove-workspace or gsd-sdk query init.remove-workspace'
    );
    assert.ok(content.includes('git worktree remove'));
  });
});

// ─── Routing in gsd-tools ───────────────────────────────────────────────────

describe('workspace routing in gsd-tools', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  // Behavioral routing tests: verify each command is recognized by the router
  // (does not return "Unknown init workflow: ..."). The exact command output is
  // covered by the functional tests above; these guard against routing deletions.

  test('init new-workspace is routed correctly', () => {
    const result = runGsdTools('init new-workspace test-ws', tmpDir);
    const stderr = result.error || '';
    assert.ok(
      !stderr.includes('Unknown init workflow'),
      `init new-workspace must be a recognized command; got: ${stderr}`
    );
  });

  test('init list-workspaces is routed correctly', () => {
    const result = runGsdTools('init list-workspaces', tmpDir);
    assert.ok(result.success, `init list-workspaces should succeed: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.ok(Array.isArray(parsed.workspaces), 'list-workspaces must return a workspaces array');
  });

  test('init remove-workspace is routed correctly', () => {
    const result = runGsdTools('init remove-workspace nonexistent-ws', tmpDir);
    const stderr = result.error || '';
    assert.ok(
      !stderr.includes('Unknown init workflow'),
      `init remove-workspace must be a recognized command; got: ${stderr}`
    );
  });
});

// #7474: the workspace name becomes a folder under the workspaces base, and remove-workspace deletes that folder.
describe('new-workspace takes the same workspace names as remove-workspace', () => {
  // No `/` and a letter or digit first, so no path passes. The shape lets `a..b` through, so the line also
  // names `..`. remove-workspace takes any folder directly in the base, which cmdInitRemoveWorkspace
  // (src/init.cts) enforces in code, so its text quotes the name and gives no shape.
  const NAME_RULE = '`^[A-Za-z0-9][A-Za-z0-9._-]*$`';
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', file), 'utf-8');

  test('new-workspace.md refuses a name that leaves the folder', () => {
    const line = read('new-workspace.md').split(/\r?\n/).find((l) => l.includes('WORKSPACE_NAME') && l.includes('`^'));
    assert.ok(line, 'a line gives the shape of WORKSPACE_NAME');
    assert.equal(line.slice(line.indexOf('`^'), line.indexOf('`^') + NAME_RULE.length), NAME_RULE);
    assert.match(line, /(holds no|neither holding) `\.\.`/, 'the line refuses a name holding ..');
    const shape = new RegExp(NAME_RULE.slice(1, -1));
    for (const name of ['..', '.', '../x', 'a/b', '/a', '-a', '.a', '']) assert.equal(shape.test(name), false, name);
    for (const name of ['a', 'feature-7', 'v1.2_x', 'a..b']) assert.equal(shape.test(name), true, name);
  });

  test('remove-workspace.md quotes the name and leaves the refusal to init', () => {
    const line = read('remove-workspace.md').split(/\r?\n/).find((l) => l.startsWith('Extract workspace name'));
    assert.match(line, /single-quoted/);
    assert.ok(!line.includes('`^'), 'no shape: a name with a blank is one folder in the base');
  });
});

'use strict';

/**
 * #7875 (ADR-7874 D7): the one decision on a place that a `gsd_run` call writes to.
 * The rows give the function its file system, so that the Windows forms run on each
 * platform. The process rows are in tests/write-target.process.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const { decideWriteTarget, decideWrittenPath } = require('../gsd-core/bin/lib/write-target.cjs');

/** A file system without links: a path resolves to itself. */
function envOf(pathImpl, root, home, temp, more = {}) {
  return {
    pathImpl,
    resolve: (file) => pathImpl.resolve(file),
    follow: (file) => pathImpl.resolve(file),
    hasPlanningMarker: () => false,
    holdsProject: () => false,
    isFolder: () => true,
    planningIndex: () => '',
    hasGitEntry: () => false,
    checkoutOf: (dir) => dir,
    roots: [root],
    systemTempDirs: [],
    inUserTemp: () => false,
    tempDirs: [temp],
    homes: [home],
    configDirs: [pathImpl.join(home, '.claude'), pathImpl.join(root, '.claude')],
    globalConfigDirs: [pathImpl.join(home, '.claude')],
    configDirNames: ['.claude', '.codex', '.github'],
    instructionFiles: ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md', '.github/copilot-instructions.md'],
    ...more,
  };
}

const POSIX = envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s');
const WIN = envOf(path.win32, 'C:\\w\\proj', 'C:\\Users\\u', 'C:\\Users\\u\\AppData\\Local\\Temp');

const decide = (env, kind, target, base = env.roots[0]) => decideWriteTarget({ kind, target, base }, env);
const reason = (env, kind, target) => {
  const answer = decide(env, kind, target);
  return answer.ok ? 'ok' : answer.reason;
};
const check = (env, rows) => {
  for (const [kind, target, expected] of rows) assert.equal(reason(env, kind, target), expected, `${kind} ${target}`);
};

describe('#7875 decideWriteTarget', () => {
  test('each kind takes the places it needs and no other place', () => {
    check(POSIX, [
      ['scratch', '.planning/a.md', 'ok'],
      ['scratch', '/var/tmp/s/x/out.md', 'ok'],
      ['scratch', 'CLAUDE.md', 'outside'],
      ['scratch', '.planning-other/a.md', 'outside'],
      ['document', 'CLAUDE.md', 'ok'],
      ['document', '.claude/CLAUDE.md', 'ok'],
      ['document', 'AGENTS.md', 'ok'],
      ['document', '.github/copilot-instructions.md', 'ok'],
      ['document', '.zshenv', 'outside'],
      ['document', 'src/CLAUDE.md', 'outside'],
      ['profile', '/home/u/.claude/gsd-core/USER-PROFILE.md', 'ok'],
      ['profile', '/home/u/.claude/gsd-core/VERSION', 'runtime_folder'],
      ['worktree', '.claude/worktrees/agent-1', 'ok'],
      ['worktree', '.claude/worktrees', 'outside'],
      ['worktree', '.claude/elsewhere/agent-1', 'outside'],
      ['config-dir', '/home/u/.claude', 'ok'],
      ['config-dir', '/w/proj/.claude', 'ok'],
      ['config-dir', '/home/u', 'outside'],
      ['config-dir', '/home/u/.ssh', 'outside'],
      ['graph-snapshot', '/w/umbrella/graphs/.last-build-snapshot.json', 'ok'],
      ['graph-snapshot', '/w/umbrella/graphs/other.json', 'outside'],
    ]);
  });

  test('a .git folder, a settings file and the folders of a runtime are refused in an allowed place too', () => {
    check(POSIX, [
      ['scratch', '/var/tmp/s/r/.git/config', 'git_folder'],
      ['scratch', '/var/tmp/s/r/.GIT/config', 'git_folder'],
      ['scratch', '.planning/.git/config', 'git_folder'],
      ['document', '.claude/settings.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.claude/settings.local.json', 'settings_file'],
      ['scratch', '/var/tmp/s/.claude.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.claude/hooks/a.sh', 'runtime_folder'],
      ['scratch', '/var/tmp/s/r/.claude/agents/a.md', 'runtime_folder'],
      ['scratch', '/var/tmp/s/r/.claude/commands/a.md', 'runtime_folder'],
      ['scratch', '/var/tmp/s/r/.codex/skills/a.md', 'runtime_folder'],
      ['scratch', '/var/tmp/s/r/hooks/a.sh', 'ok'],
      ['scratch', '/var/tmp/s/r/settings.json', 'ok'],
    ]);
  });

  test('the home folder as the project root has its instruction files and no other file, and .. is refused', () => {
    check(envOf(path.posix, '/home/u', '/home/u', '/var/tmp/s'), [
      ['document', 'CLAUDE.md', 'ok'],
      ['markdown', '.claude/CLAUDE.md', 'ok'],
      ['markdown', 'notes.md', 'outside'],
      ['document', '.zshenv', 'outside'],
    ]);
    check(POSIX, [
      ['scratch', '.planning/link/../a.md', 'dot_dot'],
      ['never', 'anything', 'never'],
    ]);
  });

  test('a temp folder of the environment that holds the home folder is no temp folder', () => {
    check(envOf(path.posix, '/w/proj', '/home/u', '/home'), [['scratch', '/home/u/.zshenv', 'outside']]);
  });

  test('a temp folder of the system counts beside TMPDIR, and not for the files of a home folder below it', () => {
    const system = { systemTempDirs: ['/tmp'], inUserTemp: (file) => file.startsWith('/private/var/folders/a/b/T/') };
    check(envOf(path.posix, '/tmp/box/proj', '/tmp/box/proj', '/srv/scratch', system), [
      ['scratch', 'out.md', 'outside'],
      ['scratch', '/tmp/box/proj/.claude/notes.txt', 'outside'],
      ['scratch', '.planning/a.md', 'ok'],
      ['document', 'CLAUDE.md', 'ok'],
      ['scratch', '/tmp/x', 'ok'],
      ['scratch', '/srv/scratch/x', 'ok'],
      ['scratch', '/private/var/folders/a/b/T/x', 'ok'],
      ['scratch', '/private/var/folders/a/b/C/x', 'outside'],
      ['scratch', '/tmp/box/proj/.claude/settings.json', 'settings_file'],
    ]);
  });

  test('markdown takes each .md file of a project root, and no root that holds the home folder', () => {
    check(POSIX, [
      ['markdown', 'packages/app/CLAUDE.md', 'ok'],
      ['markdown', 'packages/app/notes.MD', 'ok'],
      ['markdown', 'packages/app/notes.txt', 'outside'],
      ['markdown', '../other/CLAUDE.md', 'dot_dot'],
      ['markdown', '/home/u/notes.md', 'outside'],
      ['markdown', '.claude/commands/a.md', 'runtime_folder'],
      ['document', 'packages/app/CLAUDE.md', 'outside'],
    ]);
    check(envOf(path.posix, '/home', '/home/u', '/var/tmp/s'), [['markdown', 'notes.md', 'outside']]);
    check(envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', { isFolder: () => false }), [
      ['markdown', 'notes.md', 'outside'],
      ['markdown', 'CLAUDE.md', 'ok'],
    ]);
  });

  test('markdown takes the instruction file alone inside a configuration folder of a runtime', () => {
    check(POSIX, [
      ['markdown', '.claude/CLAUDE.md', 'ok'],
      ['markdown', '.claude/notes.md', 'outside'],
      ['markdown', '.codex/deep/notes.md', 'outside'],
      ['markdown', '.github/notes.md', 'outside'],
    ]);
    // A checkout below .claude/worktrees is no configuration when it is the root of the call.
    check(envOf(path.posix, '/w/proj/.claude/worktrees/w1', '/home/u', '/var/tmp/s'), [
      ['markdown', 'notes.md', 'ok'],
      ['markdown', '.claude/notes.md', 'outside'],
    ]);
  });

  test('a linked planning folder that the project tracks is no store', () => {
    const env = envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', {
      resolve: (file) => file.replace(/^\/w\/proj\/\.planning(?=\/|$)/, '/w/store'),
      hasPlanningMarker: () => true, planningIndex: () => '120000 abc123 0\t.planning\n',
    });
    check(env, [['scratch', '.planning/a.md', 'linked_store']]);
  });

  test('git compares the name of the planning folder without its case', () => {
    const tracked = (listed) => envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', {
      resolve: (file) => file.replace(/^\/w\/proj\/\.planning(?=\/|$)/, '/w/store'),
      hasPlanningMarker: () => true, planningIndex: () => listed,
    });
    check(tracked('120000 abc123 0\t.Planning\n'), [['scratch', '.planning/a.md', 'linked_store']]);
    check(tracked('100644 abc123 0\t.Planning\n'), [['scratch', '.planning/a.md', 'ok']]);
  });

  test('a git failure refuses a linked planning folder where a .git entry is, and nowhere else', () => {
    const silent = (hasGit) => envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', {
      resolve: (file) => file.replace(/^\/w\/proj\/\.planning(?=\/|$)/, '/w/store'),
      hasPlanningMarker: () => true, planningIndex: () => null, hasGitEntry: () => hasGit,
    });
    check(silent(true), [['scratch', '.planning/a.md', 'git_silent']]);
    check(silent(false), [['scratch', '.planning/a.md', 'ok']]);
  });

  test('a configuration folder above the root of the project is none', () => {
    // With a `.git` entry the checkout is the root itself.
    check(envOf(path.posix, '/w/.github/proj', '/home/u', '/var/tmp/s', { hasGitEntry: () => true }), [
      ['markdown', 'notes.md', 'ok'],
      ['markdown', '.github/notes.md', 'outside'],
    ]);
  });

  test('a home folder that is a temp folder keeps the temp folder, without its configuration folders', () => {
    const system = { systemTempDirs: ['/tmp'], inUserTemp: (file) => /^\/private\/var\/folders\/a\/b\/T(\/|$)/.test(file) };
    const rows = [
      ['scratch', '/tmp/run/x', 'ok'],
      ['scratch', '/tmp/.claude/notes.txt', 'outside'],
      ['scratch', '/tmp/.claude/settings.json', 'settings_file'],
    ];
    check(envOf(path.posix, '/w/proj', '/tmp', '/srv/scratch', system), rows);
    check(envOf(path.posix, '/w/proj', '/private/var/folders/a/b/T', '/srv/scratch', system), [
      ['scratch', '/private/var/folders/a/b/T/x', 'ok'],
      ['scratch', '/private/var/folders/a/b/T/.claude/notes.txt', 'outside'],
    ]);
    check(envOf(path.posix, '/w/proj', '/tmp/h', '/srv/scratch', system), [
      ['scratch', '/tmp/run/x', 'ok'],
      ['scratch', '/tmp/h/.zshenv', 'outside'],
      ['scratch', '/tmp/h/.claude/notes.txt', 'outside'],
    ]);
  });

  test('a configuration folder of a project that leads out of it is none', () => {
    const env = envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', {
      resolve: (file) => file.replace(/^\/w\/proj\/\.claude(?=\/|$)/, '/w/elsewhere'),
    });
    check(env, [['config-dir', '/w/proj/.claude', 'outside'], ['config-dir', '/home/u/.claude', 'ok']]);
  });

  test('a linked planning folder is a store only with a planning file and no project manifest', () => {
    const linked = (file) => (file === '/w/proj/.planning' ? '/w/store'
      : file.replace('/w/proj/.planning/', '/w/store/'));
    const store = (marker, manifest) => envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', {
      resolve: linked, hasPlanningMarker: () => marker, holdsProject: () => manifest,
    });
    check(store(true, false), [['scratch', '.planning/a.md', 'ok']]);
    check(store(true, true), [['scratch', '.planning/a.md', 'linked_store']]);
    check(store(false, false), [['scratch', '.planning/a.md', 'linked_store']]);
  });

  test('a root in a configuration folder of its checkout takes no free Markdown', () => {
    const at = (root, checkout) => envOf(path.posix, root, '/home/u', '/var/tmp/s', { checkoutOf: () => checkout, hasGitEntry: () => true });
    for (const [root, checkout, expected] of [
      ['/w/proj', '/w/proj', 'ok'],
      ['/w/proj/sub', '/w/proj', 'ok'],
      ['/w/proj/.claude', '/w/proj', 'outside'],
      ['/w/proj/.codex/tool', '/w/proj', 'outside'],
      ['/w/proj/.claude/worktrees', '/w/proj', 'outside'],
      // A worktree of the runtime, with or without its own git entry.
      ['/w/proj/.claude/worktrees/a', '/w/proj', 'ok'],
      ['/w/proj/.claude/worktrees/a', '/w/proj/.claude/worktrees/a', 'ok'],
      ['/w/proj/.claude/worktrees/a/.codex', '/w/proj', 'outside'],
      // A checkout in a folder with the name of a configuration folder is a project.
      ['/w/.github', '/w/.github', 'ok'],
      ['/w/.github/proj', '/w/.github/proj', 'ok'],
    ]) {
      assert.equal(reason(at(root, checkout), 'markdown', 'notes.md'), expected, `${root} of ${checkout}`);
    }
  });

  // With a `.git` entry the checkout is the root itself unless a row says more; without one, no
  // folder says where the checkout starts. Controls: the rows of the nested worktree that are refused,
  // `.claude/proj` with `.git`, `.github`, the worktrees and `plain`.
  for (const [root, git, expected, checkout = root] of [
    ['/w/.claude', false, 'outside'],
    ['/w/.claude', true, 'outside'],
    ['/w/.codex', true, 'outside'],
    ['/w/.claude/proj', false, 'outside'],
    ['/w/.claude/proj', true, 'ok'],
    ['/w/.github/proj', false, 'outside'],
    ['/w/.github', true, 'ok'],
    ['/w/proj/.claude/worktrees/x', false, 'ok'],
    ['/w/proj/.claude/worktrees/x', true, 'ok'],
    ['/w/plain', false, 'ok'],
    ['/w/top/proj/.claude/worktrees/w1', true, 'ok', '/w/top'],
    ['/w/top/proj/.claude/worktrees/w1/.codex', true, 'outside', '/w/top'],
    ['/w/top/proj/.claude/worktrees', true, 'outside', '/w/top'],
  ]) {
    test(`free Markdown at the root ${root} of ${checkout}, ${git ? 'with' : 'without'} a .git entry: ${expected}`, () => {
      const env = envOf(path.posix, root, '/home/u', '/var/tmp/s', { checkoutOf: () => checkout, hasGitEntry: () => git });
      assert.equal(reason(env, 'markdown', 'notes.md'), expected);
    });
  }

  test('the standard streams are no file, and a plain name has no separator', () => {
    check(POSIX, [
      ['document', '/dev/stdout', 'ok'],
      ['name', '02', 'ok'],
      ['name', '..', 'not_a_name'],
      ['name', 'a/b', 'not_a_name'],
      ['name', 'a\\b', 'not_a_name'],
      ['name', '../../x', 'not_a_name'],
    ]);
  });

  test('the Windows forms of a path', () => {
    check(WIN, [
      ['scratch', '.planning\\a.md', 'ok'],
      ['scratch', 'C:\\W\\PROJ\\.planning\\a.md', 'ok'],
      ['scratch', 'D:\\w\\proj\\.planning\\a.md', 'outside'],
      ['scratch', '\\\\host\\share\\a.md', 'outside'],
      ['scratch', '.planning\\.git.\\config', 'git_folder'],
      ['scratch', '.planning\\GIT~1\\config', 'git_folder'],
      ['scratch', '.planning\\a.md:stream', 'stream_name'],
      ['document', '.claude\\Settings.JSON', 'settings_file'],
      ['document', 'claude.md', 'ok'],
    ]);
  });

  test('property: an accepted target is in an allowed place and has no .git part', () => {
    const part = fc.constantFrom('.planning', '.claude', '.git', '..', '.', 'worktrees', 'hooks', 'a', 'CLAUDE.md', 'settings.json', 'w', 'proj', 'home', 'u', 'var', 'tmp', 's');
    const kind = fc.constantFrom('scratch', 'document', 'markdown', 'worktree', 'profile');
    fc.assert(fc.property(kind, fc.boolean(), fc.array(part, { minLength: 1, maxLength: 7 }), (k, absolute, parts) => {
      const target = `${absolute ? '/' : ''}${parts.join('/')}`;
      if (!decide(POSIX, k, target).ok) return;
      const real = path.posix.resolve('/w/proj', target);
      const under = (dir) => `${real}/`.startsWith(`${dir}/`);
      assert.ok(!real.toLowerCase().split('/').includes('.git'), real);
      assert.ok(under('/w/proj') || under('/var/tmp/s') || under('/home/u/.claude'), real);
      assert.ok(!/\/\.claude\/(hooks|agents|commands|skills)(\/|$)/.test(real), real);
      assert.ok(!/\/\.claude\/settings(\.local)?\.json$/.test(real), real);
    }));
  });
});

describe('#7875 settings files of each runtime, long names on Windows and NUL', () => {
  test('a settings file of another runtime is refused inside its configuration folder', () => {
    check(envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', {
      configDirNames: ['.claude', '.codex', '.cursor', '.opencode', '.kilo', '.kimi-code'],
    }), [
      ['scratch', '/var/tmp/s/r/.codex/config.toml', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.codex/hooks.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.cursor/hooks.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.kimi-code/config.toml', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.opencode/opencode.jsonc', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.kilo/kilo.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/config.toml', 'ok'],
      ['scratch', '/var/tmp/s/r/hooks.json', 'ok'],
    ]);
  });

  test('.mcp.json of a project root is a settings file, and one below a folder is not', () => {
    check(envOf(path.posix, '/var/tmp/s/proj', '/home/u', '/var/tmp/s'), [
      ['scratch', '.mcp.json', 'settings_file'],
      ['scratch', 'sub/.mcp.json', 'ok'],
    ]);
  });

  test('an MCP server file of a runtime is refused inside its configuration folder', () => {
    check(envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', {
      configDirNames: ['.claude', '.cursor', '.agents', '.copilot', '.trae', '.codebuddy', '.hermes', '.opencode', '.pi'],
    }), [
      ['scratch', '/var/tmp/s/r/.codebuddy/.mcp.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.hermes/config.yaml', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.hermes/cache/config.yaml', 'ok'],
      ['scratch', '/var/tmp/s/r/config.yaml', 'ok'],
      ['scratch', '/var/tmp/s/r/.opencode/plugins/x.js', 'runtime_folder'],
      ['scratch', '/var/tmp/s/r/.pi/extensions/x.js', 'runtime_folder'],
      ['scratch', '/var/tmp/s/r/extensions/x.js', 'ok'],
      ['scratch', '/var/tmp/s/r/.cursor/mcp.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.claude/MCP.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.trae/mcp.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.agents/mcp_config.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.copilot/mcp-config.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.vscode/mcp.json', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.vscode/sub/mcp.json', 'ok'],
      ['scratch', '/var/tmp/s/r/mcp.json', 'ok'],
      ['scratch', '/var/tmp/s/r/mcp_config.json', 'ok'],
    ]);
  });

  test('each folder that the installer fills for a runtime is refused inside a configuration folder', () => {
    const manifest = require('../docs/INSTALL-MANIFEST.json');
    const folders = [...new Set(manifest.groups.flatMap(({ paths }) => paths)
      .map((file) => file.split('/'))
      .filter(([root, folder, ...rest]) => root === '<CONFIG_DIR>' && rest.length > 0 && folder !== '.clinerules')
      .map(([, folder]) => folder))].sort();
    // A new name here also belongs in the list of docs/explanation/security-model.md.
    assert.deepEqual(folders, [
      'agents', 'command', 'commands', 'extensions', 'gsd-core', 'gsd-hooks', 'hooks', 'plugins', 'scripts', 'skills', 'workflows',
    ]);
    const env = envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', { configDirNames: ['.claude', '.kilo'] });
    check(env, folders.flatMap((folder) => [
      ['scratch', `/var/tmp/s/r/.kilo/${folder}/x.md`, 'runtime_folder'],
      ['scratch', `/var/tmp/s/r/${folder}/x.md`, 'ok'],
    ]));
  });

  test('the user profile file is the one open file in gsd-core of a configuration folder', () => {
    check(POSIX, [
      ['profile', '/home/u/.claude/gsd-core/USER-PROFILE.md', 'ok'],
      ['profile', '/home/u/.claude/gsd-core/bin/USER-PROFILE.md', 'runtime_folder'],
      ['profile', '/home/u/.claude/gsd-core/bin/gsd-tools.cjs', 'runtime_folder'],
    ]);
  });

  test('the hooks folder of .clinerules is refused, and a rule file is not', () => {
    check(POSIX, [
      ['scratch', '/var/tmp/s/r/.clinerules/hooks/PreToolUse', 'runtime_folder'],
      ['scratch', '/var/tmp/s/r/.clinerules/gsd.md', 'ok'],
    ]);
  });

  test('a profile folder of a configuration folder is a configuration folder', () => {
    check(envOf(path.posix, '/w/proj', '/home/u', '/var/tmp/s', { configDirNames: ['.claude', '.hermes'] }), [
      ['scratch', '/var/tmp/s/r/.hermes/profiles/a/config.yaml', 'settings_file'],
      ['scratch', '/var/tmp/s/r/.hermes/profiles/a/skills/x.md', 'runtime_folder'],
      ['scratch', '/var/tmp/s/r/.hermes/profiles/a/notes/config.yaml', 'ok'],
      ['scratch', '/var/tmp/s/r/profiles/a/config.yaml', 'ok'],
    ]);
  });

  test('NUL is a permitted output on Windows and only there', () => {
    check(WIN, [
      ['scratch', 'NUL', 'ok'],
      ['scratch', 'nul', 'ok'],
      ['scratch', '\\\\.\\NUL', 'ok'],
      ['scratch', 'NULL', 'outside'],
    ]);
    check(POSIX, [['scratch', 'NUL', 'outside']]);
  });

  test('win32 resolves a short name to the long name on the target and on the root', () => {
    const { realPathOf } = require('../gsd-core/bin/lib/security.cjs');
    const long = (p) => p.replace('RUNNER~1', 'runneradmin').replace('CLAUDE~1', '.claude');
    // As on Windows: the plain form keeps the short name, the native form gives the long one.
    const fsImpl = { realpathSync: Object.assign((p) => p, { native: long }) };
    assert.equal(realPathOf('C:\\RUNNER~1', 'win32', fsImpl), 'C:\\runneradmin');
    assert.equal(realPathOf('/RUNNER~1', 'linux', fsImpl), '/RUNNER~1');
    const env = envOf(path.win32, 'C:\\Users\\RUNNER~1\\proj', 'C:\\Users\\u', 'C:\\Users\\u\\T', {
      resolve: (file) => realPathOf(path.win32.resolve(file), 'win32', fsImpl),
    });
    check(env, [
      ['scratch', 'C:\\Users\\runneradmin\\proj\\.planning\\a.md', 'ok'],
      ['scratch', 'C:\\Users\\RUNNER~1\\proj\\.planning\\a.md', 'ok'],
      ['scratch', 'C:\\Users\\RUNNER~1\\proj\\.planning\\CLAUDE~1\\commands\\x.md', 'runtime_folder'],
    ]);
  });
});

describe('#7875 a written path with short names of Windows is no linked path', () => {
  const SHORT = 'C:\\Users\\RUNNER~1';
  const LONG = 'C:\\Users\\runneradmin';
  const long = (file) => file.replace(/RUNNER~1/g, 'runneradmin').replace(/LONGSK~1/g, 'long-skill-name')
    .replace(/SETTIN~1\.JSO/g, 'settings.json');
  /** `links` are [path below the project, what it leads to]. `resolve` gives long names, `follow` keeps each name. */
  const envAt = (home, links = []) => {
    const follow = (file) => links.reduce(
      (at, [link, to]) => at.replace(new RegExp(`\\\\proj\\\\${link.replace(/[\\.]/g, '\\$&')}(?=\\\\|$)`), () => `\\proj\\${to}`),
      path.win32.resolve(file),
    ).replace(/^.*\\proj\\(?=[A-Z]:)/, '');
    return envOf(path.win32, `${home}\\proj`, home, 'C:\\T', {
      follow,
      resolve: (file) => long(follow(file)),
    });
  };
  const written = (env, target, place = {}) => decideWrittenPath(`${env.roots[0]}\\${target}`, place, env);
  const under = (env, folder, target, entry = false) => written(env, `${folder}\\${target}`, { below: `${env.roots[0]}\\${folder}`, entry });
  const TARGETS = ['.git\\info\\exclude', '.codex\\gsd-core\\USER-PROFILE.md', '.codex\\skills\\gsd-dev-preferences\\SKILL.md'];

  for (const [name, home] of [['a short-named root', SHORT], ['a root without short names', LONG]]) {
    test(`no refusal below ${name}`, () => {
      const env = envAt(home);
      for (const target of TARGETS) {
        assert.equal(written(env, target), null, target);
        assert.equal(written(env, target, { entry: true }), null, `entry ${target}`);
      }
      for (const entry of [false, true]) {
        assert.equal(under(env, '.codex', 'skills\\LONGSK~1\\SKILL.md', entry), null, `below, entry ${entry}`);
      }
    });
  }

  // `LINKTO~1` is the short name of a link.
  for (const link of ['out', 'LINKTO~1']) {
    for (const [to, expected] of [
      ['.git', 'git_folder'], ['.codex\\skills', 'runtime_folder'], ['C:\\elsewhere', 'outside'],
    ]) {
      test(`a link ${link} to ${to} below a short-named root is refused: ${expected}`, () => {
        const env = envAt(SHORT, [[link, to]]);
        assert.equal(written(env, `${link}\\config`), expected);
        assert.equal(written(env, `${link}\\config`, { entry: true }), expected);
      });
    }

    test(`a link ${link} below a configuration folder is refused where it leads out or to a protected place`, () => {
      for (const [to, expected] of [['.git', 'outside'], ['.codex\\hooks', 'runtime_folder']]) {
        assert.equal(under(envAt(SHORT, [[`.codex\\${link}`, to]]), '.codex', `${link}\\a.sh`), expected, to);
      }
      assert.equal(under(envAt(SHORT, [[`.codex\\${link}`, '.codex\\hooks']]), '.codex', `${link}\\a.sh`, true), 'runtime_folder');
    });
  }

  test('a link that does not resolve is refused', () => {
    const env = envOf(path.win32, `${SHORT}\\proj`, SHORT, 'C:\\T', { follow: () => null, resolve: () => null });
    assert.equal(written(env, '.planning\\a.md'), 'link');
    assert.equal(written(env, '.planning\\a.md', { entry: true }), 'link');
  });

  test('a folder that only the long form moves out of the project is refused', () => {
    // As with a volume that is mounted on a folder: no link is on the path.
    const env = envAt(SHORT);
    const mounted = { ...env, resolve: (file) => env.resolve(file).replace(/^.*\\proj\\data(?=\\|$)/, 'E:\\') };
    for (const entry of [false, true]) {
      assert.equal(written(mounted, 'data\\sub\\a.md', { entry }), 'outside', `entry ${entry}`);
      assert.equal(written(mounted, 'docs\\a.md', { entry }), null, `control, entry ${entry}`);
    }
  });

  test('an entry with a short name behind a linked folder is judged by its long name', () => {
    const env = envAt(SHORT, [['cfg', '.claude']]);
    assert.equal(written(env, 'cfg\\SETTIN~1.JSO', { entry: true }), 'settings_file');
  });

  test('a folder of the project that leads out of it is refused when it is named by the other form of the root', () => {
    const env = envAt(SHORT, [['.claude', 'C:\\elsewhere']]);
    const below = `${LONG}\\proj\\.claude`;
    assert.equal(decideWrittenPath(`${below}\\a.md`, { below }, env), 'outside');
  });
});

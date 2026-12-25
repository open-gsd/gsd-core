'use strict';

/**
 * #6905: every resolver include tells an agent to `source` the installed launcher snippet. The
 * installer used to rewrite paths in Markdown only, so most installed snippets could not find the
 * install they shipped in and the guard led to a shell with no `gsd_run`.
 *
 * Each case runs the real installer into an empty project and home, takes the guard that one installed
 * workflow and one installed agent give, and runs it in a fresh bash with nothing but node and the
 * system tools on PATH. `GSD_TOOLS` must land inside that install.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runHook, runNode } = require('./helpers/process-seam.cjs');
const { gitOrThrow, GIT_FIXTURE_TIMEOUT_MS } = require('./helpers/git-fixture.cjs');
const { isolatedEnv, isolatedPath } = require('./helpers/isolated-env.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const INSTALL_SCRIPT = path.join(__dirname, '..', 'bin', 'install.js');
const SNIPPET = '_runtime-launcher.snippet.sh';
const LOCAL_DIRS = {
  claude: '.claude', codex: '.codex', copilot: '.github', antigravity: '.agents', augment: '.augment',
  codebuddy: '.codebuddy', cursor: '.cursor', hermes: '.hermes', kilo: '.kilo', opencode: '.opencode', pi: '.pi',
  qwen: '.qwen', trae: '.trae', windsurf: '.windsurf', zcode: '.zcode', cline: '',
};

const { path: cleanPath, nodeBinDir } = isolatedPath({ without: ['gsd_run'] });
const roots = [nodeBinDir];
after(() => { for (const r of roots) cleanup(r); });

// Cline has no agent files of its own; its agents are read from the gsd-core payload.
const NO_AGENT_FILES = new Set(['cline']);

/** `nested` puts the project in a package of the repository instead of at its top; `git: false` makes no repository. */
function sandbox({ nested = '', git = true } = {}) {
  // realpath: macOS tmpdir is a symlink and git prints the resolved form.
  const root = fs.realpathSync(createTempDir('gsd-6905-'));
  roots.push(root);
  const repo = path.join(root, 'project');
  const box = { root, repo, home: path.join(root, 'home'), project: path.join(repo, nested) };
  fs.mkdirSync(box.home);
  fs.mkdirSync(path.join(box.project, 'sub'), { recursive: true });
  if (git) gitOrThrow(['init', '-q'], { cwd: repo, timeoutMs: GIT_FIXTURE_TIMEOUT_MS });
  box.env = isolatedEnv({ home: box.home, path: cleanPath });
  return box;
}

function install(box, args) {
  const r = runNode([INSTALL_SCRIPT, ...args], { cwd: box.project, env: box.env, timeoutMs: INSTALL_TIMEOUT_MS });
  assert.equal(r.exitCode, 0, `install ${args.join(' ')} exited ${r.exitCode}: ${r.stderr}`);
}

/** The guard is the code span that names the snippet; a TOML agent escapes its quotes. */
function guardOf(file) {
  const text = fs.readFileSync(file, 'utf8');
  const line = splitLines(text).find((l) => l.includes(SNIPPET));
  assert.ok(line, `${file} must carry the source line`);
  const guard = line.split('`').find((span) => span.includes(SNIPPET));
  return file.endsWith('.toml') ? guard.replace(/\\"/g, '"') : guard;
}

/** Every form the agent is installed in: Codex writes a Markdown and a TOML copy by separate paths. */
function installedAgents(installRoot) {
  const agents = fs.readdirSync(path.join(installRoot, 'agents'), { recursive: true })
    .filter((f) => /^gsd-planner\.(?:agent\.md|md|toml)$/.test(path.basename(f)));
  assert.ok(agents.length > 0, `no gsd-planner agent under ${installRoot}`);
  return agents.map((f) => path.join(installRoot, 'agents', f));
}

/** Follow the installed instructions from each directory; by default the project root and one below it. */
function assertGuardFinds(box, installRoot, { cwds = [box.project, path.join(box.project, 'sub')], agent = true } = {}) {
  const core = path.join(installRoot, 'gsd-core');
  const files = [path.join(core, 'workflows', 'onboard.md'), ...(agent ? installedAgents(installRoot) : [])];
  for (const guard of new Set(files.map(guardOf))) {
    for (const cwd of cwds) {
      const r = runHook('-c', [`${guard}\ntype gsd_run >/dev/null && printf 'GSD_TOOLS=%s\\n' "$GSD_TOOLS"`], {
        interpreter: 'bash', cwd, env: box.env,
      });
      const found = /^GSD_TOOLS=(.*)$/m.exec(r.stdout);
      assert.ok(found, `${guard} left gsd_run undefined in ${cwd}: ${r.stderr}`);
      assert.equal(fs.realpathSync(path.resolve(cwd, found[1])), path.join(core, 'bin', 'gsd-tools.cjs'));
    }
  }
  // The reference promises the two installed copies are the same block.
  const snippet = fs.readFileSync(path.join(core, 'workflows', SNIPPET), 'utf8').trim();
  const reference = splitLines(fs.readFileSync(path.join(core, 'references', 'gsd-run-resolver.md'), 'utf8'));
  assert.ok(reference.includes(snippet), 'the installed snippet must equal the block in the installed reference');
}

// The resolver suites skip their bash tests on Windows the same way.
describe('#6905: the installed source line defines gsd_run', { skip: process.platform === 'win32' }, () => {
  for (const [runtime, dir] of Object.entries(LOCAL_DIRS)) {
    test(`${runtime} --local`, () => {
      const box = sandbox();
      install(box, [`--${runtime}`, '--local']);
      assertGuardFinds(box, path.join(box.project, dir), { agent: !NO_AGENT_FILES.has(runtime) });
    });
  }

  // Relative includes leave the launcher only its own probes, which know .claude and .codex. The guard
  // must hand it any other runtime's directory, in a package of a monorepo and outside git alike.
  for (const [runtime, dir] of Object.entries(LOCAL_DIRS)) {
    test(`${runtime} --local --relative-includes, nested in a repository and outside git`, () => {
      for (const layout of [{ nested: 'pkg' }, { git: false }]) {
        const box = sandbox(layout);
        install(box, [`--${runtime}`, '--local', '--relative-includes']);
        assertGuardFinds(box, path.join(box.project, dir), { agent: !NO_AGENT_FILES.has(runtime) });
      }
    });
  }

  for (const runtime of ['claude', 'codex', 'cursor', 'kilo']) {
    test(`${runtime} --global --config-dir`, () => {
      const box = sandbox();
      const configDir = path.join(box.root, 'custom');
      install(box, [`--${runtime}`, '--global', '--config-dir', configDir]);
      assertGuardFinds(box, configDir);
    });
  }

  // A local install in one package of a monorepo is a supported layout. The odd name checks quoting.
  for (const args of [['--copilot'], ['--antigravity'], ['--claude', '--relative-includes']]) {
    const dir = LOCAL_DIRS[args[0].slice(2)];
    test(`${args.join(' ')} --local, nested in a repository`, () => {
      const box = sandbox({ nested: path.join('packages', "my $app's") });
      install(box, [...args, '--local']);
      assertGuardFinds(box, path.join(box.project, dir));
    });

    test(`${args.join(' ')} --local, from a linked worktree without its own copy`, () => {
      for (const nested of ['', 'pkg']) {
        const box = sandbox({ nested });
        install(box, [...args, '--local']);
        const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
        gitOrThrow([...identity, 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: box.repo, timeoutMs: GIT_FIXTURE_TIMEOUT_MS });
        const worktree = path.join(box.root, 'worktree');
        gitOrThrow(['worktree', 'add', '-q', worktree], { cwd: box.repo, timeoutMs: GIT_FIXTURE_TIMEOUT_MS });
        const cwd = path.join(worktree, nested, 'sub');
        fs.mkdirSync(cwd, { recursive: true });
        assertGuardFinds(box, path.join(box.project, dir), { cwds: [worktree, cwd] });
      }
    });
  }

  for (const [runtime, dir] of [['kimi', '.config/agents'], ['kimi-code', '.kimi-code'], ['pi', '.pi/agent']]) {
    test(`${runtime} --global`, () => {
      const box = sandbox();
      install(box, [`--${runtime}`, '--global']);
      assertGuardFinds(box, path.join(box.home, dir));
    });
  }

  test('with Claude and Copilot both global in one home, each finds its own install', () => {
    const box = sandbox();
    install(box, ['--claude', '--global']);
    install(box, ['--copilot', '--global']);
    assertGuardFinds(box, path.join(box.home, '.claude'));
    assertGuardFinds(box, path.join(box.home, '.copilot'));
  });
});

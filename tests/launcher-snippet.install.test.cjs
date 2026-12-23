'use strict';

/**
 * #6905: every resolver include tells an agent to `source` the installed launcher snippet. The
 * installer used to rewrite paths in Markdown only, so most installed snippets could not find the
 * install they shipped in and the guard led to a shell with no `gsd_run`.
 *
 * Each case runs the real installer into an empty project and home, takes the `source` line the
 * installed workflow gives an agent, and runs it in a fresh bash with nothing but node and the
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
  codebuddy: '.codebuddy', cursor: '.cursor', hermes: '.hermes', kilo: '.kilo', opencode: '.opencode',
  qwen: '.qwen', trae: '.trae', windsurf: '.windsurf', zcode: '.zcode', cline: '',
};

const { path: cleanPath, nodeBinDir } = isolatedPath({ without: ['gsd_run'] });
const roots = [nodeBinDir];
after(() => { for (const r of roots) cleanup(r); });

function sandbox() {
  // realpath: macOS tmpdir is a symlink and git prints the resolved form.
  const root = fs.realpathSync(createTempDir('gsd-6905-'));
  roots.push(root);
  const box = { root, home: path.join(root, 'home'), project: path.join(root, 'project') };
  fs.mkdirSync(box.home);
  fs.mkdirSync(path.join(box.project, 'sub'), { recursive: true });
  gitOrThrow(['init', '-q'], { cwd: box.project, timeoutMs: GIT_FIXTURE_TIMEOUT_MS });
  box.env = isolatedEnv({ home: box.home, path: cleanPath });
  return box;
}

function install(box, args) {
  const r = runNode([INSTALL_SCRIPT, ...args], { cwd: box.project, env: box.env, timeoutMs: INSTALL_TIMEOUT_MS });
  assert.equal(r.exitCode, 0, `install ${args.join(' ')} exited ${r.exitCode}: ${r.stderr}`);
}

/** Follow the installed instruction from the project root and from a subdirectory of it. */
function assertGuardFinds(box, installRoot) {
  const core = path.join(installRoot, 'gsd-core');
  const workflow = splitLines(fs.readFileSync(path.join(core, 'workflows', 'onboard.md'), 'utf8'));
  const line = workflow.find((l) => l.includes(SNIPPET));
  assert.ok(line, 'the installed onboard.md must carry the source line');
  const guard = line.split('`').find((span) => span.startsWith('source "'));
  for (const cwd of [box.project, path.join(box.project, 'sub')]) {
    const r = runHook('-c', [`${guard}\ntype gsd_run >/dev/null && printf 'GSD_TOOLS=%s\\n' "$GSD_TOOLS"`], {
      interpreter: 'bash', cwd, env: box.env,
    });
    const found = /^GSD_TOOLS=(.*)$/m.exec(r.stdout);
    assert.ok(found, `${guard} left gsd_run undefined in ${cwd}: ${r.stderr}`);
    assert.equal(fs.realpathSync(found[1]), path.join(core, 'bin', 'gsd-tools.cjs'));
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
      assertGuardFinds(box, path.join(box.project, dir));
    });
  }

  test('claude --local --relative-includes', () => {
    const box = sandbox();
    install(box, ['--claude', '--local', '--relative-includes']);
    assertGuardFinds(box, path.join(box.project, '.claude'));
  });

  for (const runtime of ['claude', 'codex', 'cursor', 'kilo']) {
    test(`${runtime} --global --config-dir`, () => {
      const box = sandbox();
      const configDir = path.join(box.root, 'custom');
      install(box, [`--${runtime}`, '--global', '--config-dir', configDir]);
      assertGuardFinds(box, configDir);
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

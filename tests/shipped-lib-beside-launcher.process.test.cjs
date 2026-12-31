'use strict';

/**
 * #7875 (ADR-7874 D7 point 3): a shipped shell block loads a GSD file only from
 * beside `gsd_run`. A cloned repository must not supply the file that runs.
 * Each lookup stands between `# gsd-resolve-lib begin <file>` and
 * `# gsd-resolve-lib end`; these tests run those lines, as shipped, in a project
 * that holds a planted file at each place that an earlier search read.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { shellFences } = require('../scripts/lib/shipped-markdown.cjs');

const ROOT = path.resolve(__dirname, '..');
const lib = (file) => `gsd-core/bin/lib/${file}`;
const dirIn = (variable, file) => `"\${${variable}:+$${variable}/${file}}"`;

// [text, file, path below the install, the word that holds the file, a miss: 'stop' | 'warn' | 'silent']
const SITES = [
  ['gsd-core/workflows/code-review.md', 'code-review-flags.cjs', lib, dirIn('GSD_LIB_DIR', 'code-review-flags.cjs'), 'stop'],
  ['gsd-core/workflows/code-review.md', 'code-review-depth.cjs', lib, dirIn('GSD_LIB_DIR', 'code-review-depth.cjs'), 'stop'],
  ['gsd-core/workflows/code-review.md', 'fallow-runner.cjs', lib, dirIn('GSD_LIB_DIR', 'fallow-runner.cjs'), 'warn'],
  ['gsd-core/workflows/code-review/steps/structural-pre-pass.md', 'fallow-runner.cjs', lib, dirIn('GSD_LIB_DIR', 'fallow-runner.cjs'), 'stop'],
  ['gsd-core/workflows/review.md', 'pattern.cjs', lib, dirIn('GSD_LIB_DIR', 'pattern.cjs'), 'stop'],
  ['gsd-core/workflows/spec-phase.md', 'edge-probe.cjs', lib, '"$EDGE_PROBE_JS"', 'stop'],
  ['gsd-core/workflows/ui-phase.md', 'ui-consideration-probe.cjs', lib, '"$UI_PROBE_JS"', 'stop'],
  ['gsd-core/references/specless-probe-fallback.md', 'spec-section.cjs', lib, '"$SPEC_SECTION_JS"', 'stop'],
  ['gsd-core/references/specless-probe-fallback.md', 'edge-probe.cjs', lib, '"$EDGE_PROBE_JS"', 'stop'],
  ['gsd-core/workflows/pause-work.md', 'gsd-pause-hook.js', (file) => `hooks/${file}`, '"$AP_HOOK"', 'silent'],
  ['commands/gsd/autopause.md', 'gsd-pause-hook.js', (file) => `hooks/${file}`, '"$AP_HOOK"', 'silent'],
  ['capabilities/external-job/fragments/execute-wave-post.md', 'slurm-adapter.cjs', (file) => `gsd-core/bin/${file}`, '"$SLURM_ADAPTER"', 'stop'],
];

/** A path as the shell on each OS reads it. */
const posix = (file) => file.replace(/\\/g, '/');

/** The lines of the lookup of `file` in the shipped text. */
function lookup(text, file) {
  const lines = fs.readFileSync(path.join(ROOT, text), 'utf8').split(/\r?\n/);
  const begin = lines.findIndex((line) => line.trim().startsWith(`# gsd-resolve-lib begin ${file} `));
  assert.notEqual(begin, -1, `${text} has no lookup of ${file}`);
  const end = lines.findIndex((line, at) => at > begin && line.trim() === '# gsd-resolve-lib end');
  assert.notEqual(end, -1, `${text}: the lookup of ${file} does not end`);
  return lines.slice(begin, end + 1).join('\n');
}

function put(file, body = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

/** A real install beside `gsd_run`, and a project and a home that hold planted files of the same names. */
function sandbox(t) {
  const dir = createTempDir('gsd-7875-lib-');
  t.after(() => cleanup(dir));
  const install = path.join(dir, 'install');
  const bin = path.join(install, 'gsd-core', 'bin');
  const project = path.join(dir, 'project');
  const home = path.join(dir, 'home');
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'gsd-core', 'bin', 'gsd_run'), path.join(bin, 'gsd_run'));
  fs.chmodSync(path.join(bin, 'gsd_run'), 0o755);
  for (const [, file, at] of SITES) {
    put(path.join(install, at(file)));
    for (const base of [project, path.join(project, '.claude'), path.join(project, '.codex'),
      path.join(home, '.claude'), path.join(home, '.codex')]) {
      put(path.join(base, at(file)), 'planted');
    }
    put(path.join(project, 'bin', 'lib', file), 'planted');
    put(path.join(project, '.claude', 'bin', 'lib', file), 'planted');
    put(path.join(project, 'lib', file), 'planted');
  }
  // node through a private folder: the folder of the real node can also hold a global gsd_run.
  const tools = path.join(dir, 'tools');
  fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, 'node'), `#!/bin/sh\nexec "${posix(process.execPath)}" "$@"\n`, { mode: 0o755 });
  return { install, bin, project, home, tools };
}

/** Run `script` with PATH holding the folder of `gsd_run` (when `launchers` is given), node and the system tools. */
function run(box, script, launchers) {
  // PATH is set inside the shell: `pwd` spells a folder the way that shell's PATH needs, Git Bash included.
  const folder = (dir) => `$(cd '${posix(dir)}' && pwd)`;
  const entries = [launchers && folder(launchers), folder(box.tools), '/usr/bin', '/bin'].filter(Boolean);
  const env = isolatedEnv({
    home: box.home,
    base: {},
    override: {
      RUNTIME_DIR: box.project,
      CLAUDE_CONFIG_DIR: path.join(box.home, '.claude'),
      CODEX_HOME: path.join(box.home, '.codex'),
    },
  });
  return requireExited(
    runHook('-c', [`PATH="${entries.join(':')}"\n${script}`], {
      interpreter: 'bash', cwd: box.project, env, timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    }),
    'lookup',
  );
}

/** Print the word; Git Bash spells a path in its own way, which `cygpath` turns back. */
const printed = (word) => `\nfound=${word}\n`
  + 'if [ -n "$found" ] && command -v cygpath >/dev/null 2>&1; then found="$(cygpath -m "$found")"; fi\n'
  + 'printf \'%s\' "$found"';

/** The same file on disk: Windows spells one folder in two ways. */
function assertSameFile(actual, expected) {
  assert.notEqual(actual, '', 'the lookup found no file');
  const identity = (file) => {
    const { dev, ino } = fs.statSync(file, { bigint: true });
    return { dev: String(dev), ino: String(ino) };
  };
  assert.deepEqual(identity(actual), identity(expected), `${actual} is not ${expected}`);
}

describe('#7875 a shipped block loads a GSD file only from beside gsd_run', () => {
  for (const [text, file, at, word, miss] of SITES) {
    test(`${text}: ${file} comes from beside gsd_run, not from the project or the home`, (t) => {
      const box = sandbox(t);
      const result = run(box, lookup(text, file) + printed(word), box.bin);
      assert.equal(result.exitCode, 0, result.stderr);
      assertSameFile(result.stdout, path.join(box.install, at(file)));
    });

    test(`${text}: without gsd_run on PATH no ${file} is loaded`, (t) => {
      const box = sandbox(t);
      const result = run(box, lookup(text, file) + printed(word), '');
      assert.equal(result.stdout, '', 'no planted file is taken');
      if (miss === 'stop') assert.notEqual(result.exitCode, 0, 'the block stops');
      else assert.equal(result.exitCode, 0, result.stderr);
      if (miss !== 'silent') {
        assert.ok(result.stderr.includes('ERROR') && result.stderr.includes(file), result.stderr);
        assert.ok(result.stderr.includes('gsd_run'), result.stderr);
      }
    });

    test(`${text}: a quoted full path in place of the name finds ${file}`, (t) => {
      // ADR-7874 D7: for a runtime with no PATH hook the installer writes the full path there.
      const box = sandbox(t);
      const block = lookup(text, file);
      assert.ok(block.includes('command -v gsd_run '), block);
      const written = block.replace('command -v gsd_run ', `command -v '${posix(path.join(box.bin, 'gsd_run'))}' `);
      const result = run(box, written + printed(word), '');
      assert.equal(result.exitCode, 0, result.stderr);
      assertSameFile(result.stdout, path.join(box.install, at(file)));
    });
  }

  test('a gsd_run shell function is not read as a path', (t) => {
    // `command -v` prints the bare name of a function; its folder is ".", the current directory.
    const box = sandbox(t);
    const [text, file, , word] = SITES[1];
    const result = run(box, `gsd_run() { :; }\n${lookup(text, file)}${printed(word)}`, '');
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout, '');
  });
});

/** The whole shipped block of `text` that holds `words`. */
function blockOf(text, words) {
  const block = shellFences(fs.readFileSync(path.join(ROOT, text), 'utf8')).find((fence) => fence.body.includes(words));
  assert.ok(block, `${text} has no block with ${words}`);
  return block.body;
}

/** A module that records that it ran. It answers for both libraries that the blocks below load. */
const planted = (marker) => `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`
  + 'exports.normalizeFallowReportFile = () => ({});\n';

describe('#7875 a whole block runs no file of the project when the lookup finds nothing', () => {
  const API_COVERAGE = 'capabilities/ai-integration/fragments/api-coverage-plan-pre.md';
  for (const [name, define] of [['a gsd_run shell function', 'gsd_run() { :; }\n'], ['no gsd_run', '']]) {
    test(`${API_COVERAGE}: with ${name} the lib folder of the project is not run`, (t) => {
      const box = sandbox(t);
      const marker = path.join(box.project, 'marker');
      put(path.join(box.project, 'lib', 'api-coverage.cjs'), planted(marker));
      const result = run(box, `${define}PHASE=1\nPHASE_DIR=.\n${blockOf(API_COVERAGE, 'API_COVERAGE_BIN=""')}`, '');
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(fs.existsSync(marker), false);
    });
  }

  test('gsd-core/workflows/code-review.md: without the lookup, node_modules of the project is not loaded', (t) => {
    const box = sandbox(t);
    const marker = path.join(box.project, 'marker');
    put(path.join(box.project, 'node_modules', 'fallow-runner.cjs'), planted(marker));
    put(path.join(box.project, 'FALLOW.json'), '{}');
    const block = blockOf('gsd-core/workflows/code-review.md', 'FALLOW_NORMALIZED_PATH=');
    const result = run(box, `FALLOW_JSON_PATH=FALLOW.json\nPHASE_DIR=.\n${block}`, '');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(fs.existsSync(marker), false);
  });
});

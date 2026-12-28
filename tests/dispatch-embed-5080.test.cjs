/**
 * #5080 — execute-phase by-path dispatch embeds (`workflow.dispatch_embed`).
 *
 * `path` mode replaces two per-dispatch verbatim copies with references:
 *   - the <execution_context> procedure files become an absolute-path list the
 *     executor is told to Read in full;
 *   - the bound sequential root-pin guard is written once per run to a file in the
 *     checkout's git dir, ending in a line that prints its ok line
 *     (`gsd-root-pin-ok-<cksum of the guard text>`); each <project_root_pin> block carries one line that
 *     requires exit 0 and that output and otherwise prints FATAL and exits 1.
 *
 * The rows run the shipped routing step, which reads the key, in a temp project, and the write step and the block
 * line against real git fixtures; the rows that run the block line put a write on the next line of the same shell, as
 * an executor running the pin and a commit in one call would.
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, createTempGitProject, cleanup } = require('./helpers.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { skipUnless, platformSkip } = require('./helpers/bash-probe.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { VALID_DISPATCH_EMBED_MODES } = require('../gsd-core/bin/lib/config.cjs');

const ROOT = path.join(__dirname, '..');
// allow-test-rule: source-text-is-the-product (#5080)
// execute-phase.md, its routing and root-pin steps and worktree-path-safety.md are the deployed prompts, and the bash
// snippets extracted from them are what the orchestrator and the executor run.
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const executePhaseSrc = read('gsd-core', 'workflows', 'execute-phase.md');
const routingSrc = read('gsd-core', 'workflows', 'execute-phase', 'steps', 'per-plan-executor-routing.md');
const pinStepSrc = read('gsd-core', 'workflows', 'execute-phase', 'steps', 'sequential-root-pin.md');
const safetySrc = read('gsd-core', 'references', 'worktree-path-safety.md');

const PIN_MARKER = '# gsd:guard=supplied-root-pin';
const shellQuote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
const bashPath = (p) => p.split(path.sep).join('/');

const BASH_SKIP = skipUnless('bash');
const ON_WINDOWS = process.platform === 'win32';
const FILE_LIMIT_SKIP = ON_WINDOWS ? platformSkip('ulimit -f is POSIX-only') : false;
const NEWLINE_PATH_SKIP = ON_WINDOWS ? platformSkip('a path cannot hold a newline on Windows') : false;
const APPEND_LIMIT_SKIP = process.platform === 'darwin'
  ? platformSkip('macOS: the ulimit -f premise probe fails on macos-latest') : FILE_LIMIT_SKIP;

/** The <execution_context> block of the executor dispatch prompt, opening tag line first. */
function executionContextBlock() {
  const start = executePhaseSrc.indexOf('       <execution_context>\n');
  const end = executePhaseSrc.indexOf('</execution_context>', start);
  assert.ok(start >= 0 && end > start, 'execute-phase.md must keep an <execution_context> block');
  return executePhaseSrc.slice(start, end);
}

/** Run per-plan-executor-routing.md's shipped block in `project`, resolver line included, against this checkout's CLI.
 * `gsdWs` is the run's workstream assignment, empty when it names none. */
function runRoutingStep(project, gsdWs = '') {
  const block = routingSrc.split('```bash\n').find((b) => b.includes('gsd_run query resolve-agent'));
  assert.ok(block, 'per-plan-executor-routing.md must ship its resolution block');
  // Sourced from a file: Windows argument quoting does not keep the resolver line's \" sequences in a `bash -c` string.
  const file = path.join(project, 'routing-step.sh');
  fs.writeFileSync(file, block.split('```')[0]);
  const res = bash(
    `unset CLAUDE_ENV_FILE\nRUNTIME_DIR=${shellQuote(bashPath(ROOT))}\nGSD_WS=${shellQuote(gsdWs)}\nPHASE_NUMBER=01\nplan_id=01-01\n. ${shellQuote(bashPath(file))}`,
    project,
  );
  const lines = (key) => splitLines(res.stdout).filter((l) => l.startsWith(`${key}=`));
  return { res, embed: lines('DISPATCH_EMBED'), source: lines('DISPATCH_EMBED_SOURCE') };
}

/** The shipped step-0p guard: the ```bash block that starts with the marker. */
function extractPinGuard() {
  const body = safetySrc.split('```bash\n').find((b) => b.startsWith(PIN_MARKER));
  assert.ok(body, 'worktree-path-safety.md must ship the supplied-root-pin guard');
  return body.split('```')[0].trim();
}

/** The guard bound per the composition contract (single-quoted literal). */
function bindGuard(pin) {
  return extractPinGuard().split('{PINNED_ROOT}').join(shellQuote(pin));
}

/** The by-path block line a document ships: its one ```bash block that starts `if ! GSD_PIN_OUT=$(`. */
function byPathLine(src, name) {
  const blocks = src.split('```bash\n').filter((b) => b.startsWith('if ! GSD_PIN_OUT=$('));
  assert.equal(blocks.length, 1, `${name} must ship the by-path block line once`);
  return blocks[0].split('```')[0].trim();
}

/** The <project_root_pin> line for a guard file and its ok line, from `src` (sequential-root-pin.md unless given). */
function blockLineFor({ file, ok }, src = pinStepSrc) {
  return byPathLine(src, 'the source')
    .replace("'<absolute value of $ROOT_PIN_FILE>'", shellQuote(bashPath(file)))
    .replace("'<value of ROOT_PIN_OK>'", shellQuote(ok));
}

function bash(script, cwd, env = {}) {
  return requireExited(
    runHook('-c', [script], {
      interpreter: 'bash',
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    }),
    'bash',
  );
}

function makeOrchestratorLane(t, prefix, laneSuffix = '-orchestrator-wt') {
  const primary = createTempGitProject(prefix);
  const lane = `${primary}${laneSuffix}`;
  t.after(() => {
    cleanup(lane);
    cleanup(primary);
  });
  gitOrThrow(['worktree', 'add', '-q', '-b', 'phase/2-1', lane], { cwd: primary });
  return { primary, lane };
}

/** Run the orchestrator's write step with `guardText` in the heredoc slot; `prefix` runs first in the same shell. */
function writeGuardFile(orchestratorWt, guardText, cwd, prefix = '') {
  const block = pinStepSrc.split('```bash\n').find((b) => b.includes('GSD_PIN_GIT_DIR=""'));
  assert.ok(block, 'sequential-root-pin.md must ship the guard-file write block');
  const snippet = block
    .split('```')[0]
    .replace('{the bound step-0p guard}', guardText);
  const res = bash(`${prefix}${snippet}`, cwd, { ORCHESTRATOR_WT: orchestratorWt });
  // Every value printed for `key`, comma-joined, so a second line for the same key shows in the comparison.
  const printed = (key) => {
    const values = splitLines(res.stdout).filter((l) => l.startsWith(`${key}=`)).map((l) => l.slice(key.length + 1));
    return values.length ? values.join(',') : null;
  };
  return { res, file: printed('ROOT_PIN_FILE'), ok: printed('ROOT_PIN_OK'), halt: printed('ROOT_PIN_HALT') };
}

/** Run the block line for `pin` ({ file, ok }) from `cwd`, with a write on the next line of the same shell. */
function runBlockThenWrite(pin, cwd, marker, prefix = '', src = pinStepSrc) {
  return bash(`${prefix}${blockLineFor(pin, src)}\nprintf W > ${shellQuote(bashPath(marker))}`, cwd);
}

describe('#5080 workflow.dispatch_embed config key', () => {
  test("defaults to the defaults manifest's value, inline, in a project that does not set it", (t) => {
    const manifest = JSON.parse(read('gsd-core', 'bin', 'shared', 'config-defaults.manifest.json'));
    assert.equal(manifest.workflow.dispatch_embed, 'inline');
    const project = createTempProject('gsd-5080-cfg-');
    t.after(() => cleanup(project));
    const r = runGsdTools(['config-get', 'workflow.dispatch_embed', '--raw'], project);
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(r.output.trim(), manifest.workflow.dispatch_embed, 'the schema default must match the manifest');
  });

  test('accepts path and inline and round-trips them', (t) => {
    const project = createTempProject('gsd-5080-cfgset-');
    t.after(() => cleanup(project));
    for (const mode of ['path', 'inline']) {
      const set = runGsdTools(['config-set', 'workflow.dispatch_embed', mode], project);
      assert.equal(set.exitCode, 0, set.output);
      const get = runGsdTools(['config-get', 'workflow.dispatch_embed', '--raw'], project);
      assert.equal(get.output.trim(), mode);
    }
  });

  test('rejects a value outside inline|path', (t) => {
    const project = createTempProject('gsd-5080-cfgbad-');
    t.after(() => cleanup(project));
    const set = runGsdTools(['config-set', 'workflow.dispatch_embed', 'verbatim'], project);
    assert.notEqual(set.exitCode, 0, 'an unknown embed mode must be rejected');
    const get = runGsdTools(['config-get', 'workflow.dispatch_embed', '--raw'], project);
    assert.equal(get.exitCode, 0, get.output);
    assert.equal(get.output.trim(), 'inline', 'a rejected value must not be stored');
  });
});

describe('#5080 <execution_context> note', () => {
  test('the list the note covers names these files, in this order and with these conditions', () => {
    const lines = splitLines(executionContextBlock());
    // allow-test-rule: source-text-is-the-product (#5080) — the list is what the dispatched prompt carries or names
    assert.deepEqual(lines.slice(2, 8).map((l) => l.trim()), [
      '- `~/.claude/gsd-core/workflows/execute-plan.md`',
      '- `~/.claude/gsd-core/templates/summary.md`',
      '- `~/.claude/gsd-core/references/checkpoints.md`',
      "${TDD_APPLICABLE ? '- `~/.claude/gsd-core/references/tdd.md`' : ''}  # #3990/#4265: type: tdd, tdd=\"true\", or workflow.tdd_mode",
      '- `~/.claude/gsd-core/references/worktree-path-safety.md`',
      "${CONTEXT_WINDOW < 200000 ? '' : '- `~/.claude/gsd-core/references/executor-examples.md`'}",
    ]);
    assert.deepEqual(lines.slice(8).map((l) => l.trim()), [''], 'no other entry may follow the list');
  });

  test('the note and sequential-root-pin.md take the by-path branch on the line the routing step prints', { skip: BASH_SKIP }, (t) => {
    const project = createTempProject('gsd-5080-note-');
    t.after(() => cleanup(project));
    assert.equal(runGsdTools(['config-set', 'workflow.dispatch_embed', 'path'], project).exitCode, 0);
    const { embed } = runRoutingStep(project);
    assert.equal(embed.length, 1);
    // The rest of the clause that names the printed line: what the orchestrator is told to do on it.
    const told = (src, end) => {
      const [, after = ''] = src.split(`printed \`${embed[0]}\``);
      return after.includes(end) ? after.split(end)[0].replace(/\s+/g, ' ') : '';
    };
    // allow-test-rule: source-text-is-the-product (#5080) — these clauses are the only instruction to send paths
    const note = told(executionContextBlock(), ';');
    for (const part of ['replace this note', 'Read each file below IN FULL', 'absolute paths']) {
      assert.ok(note.includes(part), `the <execution_context> note must say "${part}" on the printed line, got: ${note}`);
    }
    // allow-test-rule: source-text-is-the-product (#5080) — the same, for the root-pin guard
    const pin = told(pinStepSrc, '.');
    assert.ok(pin.includes('guard by file'), `sequential-root-pin.md must send the guard by file on the printed line, got: ${pin}`);
  });
});

describe('#5080 routing step: the printed embed mode', { skip: BASH_SKIP }, () => {
  const configFile = (project) => path.join(project, '.planning', 'config.json');
  for (const [label, config, mode, source] of [
    ['the key unset', '{}', 'inline', 'config'],
    ['inline set', '{"workflow":{"dispatch_embed":"inline"}}', 'inline', 'config'],
    ['path set', '{"workflow":{"dispatch_embed":"path"}}', 'path', 'config'],
    ['a config.json that does not parse', '{"workflow":{"dispatch_embed":"path"}', 'inline', 'fallback'],
    ['a hand-edited value outside the enum', '{"workflow":{"dispatch_embed":"paths"}}', 'inline', 'fallback'],
    ['a hand-edited empty value', '{"workflow":{"dispatch_embed":""}}', 'inline', 'fallback'],
    ['a hand-edited list holding path', '{"workflow":{"dispatch_embed":["path"]}}', 'inline', 'fallback'],
    ['a hand-edited path with a trailing newline', '{"workflow":{"dispatch_embed":"path\\n"}}', 'inline', 'fallback'],
  ]) {
    test(`${label}: prints ${mode}, source ${source}`, (t) => {
      const project = createTempProject('gsd-5080-mode-');
      t.after(() => cleanup(project));
      fs.writeFileSync(configFile(project), config);
      const { res, embed, source: printedSource } = runRoutingStep(project);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.deepEqual(embed, [`DISPATCH_EMBED=${mode}`]);
      assert.deepEqual(printedSource, [`DISPATCH_EMBED_SOURCE=${source}`]);
    });
  }

  test("a run in a workstream: reads that workstream's config, not the project's", (t) => {
    const project = createTempProject('gsd-5080-ws-');
    t.after(() => cleanup(project));
    const lane = path.join(project, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(lane, { recursive: true });
    fs.writeFileSync(path.join(lane, 'config.json'), '{"workflow":{"dispatch_embed":"path"}}');
    fs.writeFileSync(configFile(project), '{}');
    for (const [gsdWs, mode] of [['--ws alpha', 'path'], ['', 'inline']]) {
      const { res, embed, source } = runRoutingStep(project, gsdWs);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.deepEqual(embed, [`DISPATCH_EMBED=${mode}`], `GSD_WS="${gsdWs}"`);
      assert.deepEqual(source, ['DISPATCH_EMBED_SOURCE=config'], `GSD_WS="${gsdWs}"`);
    }
  });
});

describe('#5080 routing step: every value the config accepts', { skip: BASH_SKIP }, () => {
  test('the config accepts at least the default and path', () => {
    assert.ok(VALID_DISPATCH_EMBED_MODES.includes('inline') && VALID_DISPATCH_EMBED_MODES.includes('path'));
  });

  for (const mode of VALID_DISPATCH_EMBED_MODES) {
    test(`${mode}, set with config-set: printed as set, source config`, (t) => {
      const project = createTempProject('gsd-5080-parity-');
      t.after(() => cleanup(project));
      const set = runGsdTools(['config-set', 'workflow.dispatch_embed', mode], project);
      assert.equal(set.exitCode, 0, set.output);
      const { res, embed, source } = runRoutingStep(project);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.deepEqual(embed, [`DISPATCH_EMBED=${mode}`]);
      assert.deepEqual(source, ['DISPATCH_EMBED_SOURCE=config']);
    });
  }
});

describe('#5080 by-path root-pin guard: the write step', { skip: BASH_SKIP }, () => {
  test('writes the bound guard into the git dir, self-checks it and prints its path', (t) => {
    const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-write-');
    const { res, file, ok, halt } = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(res.exitCode, 0, `bound guard must pass its self-check:\n${res.stderr}`);
    assert.equal(halt, null);
    const gitDir = gitOrThrow(['rev-parse', '--absolute-git-dir'], { cwd: lane }).trim();
    assert.equal(bashPath(file), bashPath(`${gitDir}/gsd-root-pin.sh`));
    assert.match(ok, /^gsd-root-pin-ok-\d+-\d+$/, res.stdout);
    const written = fs.readFileSync(file, 'utf8');
    assert.ok(written.endsWith(`\necho ${ok}\n`), 'the file must end with the ok line');
    // The ok line carries cksum's CRC and byte count of the guard text above it.
    const guardCopy = path.join(primary, 'guard-text-copy');
    fs.writeFileSync(guardCopy, written.slice(0, written.length - `echo ${ok}\n`.length));
    const sum = bash(`cksum < ${shellQuote(bashPath(guardCopy))}`, lane);
    assert.equal(sum.exitCode, 0, sum.stderr);
    const [crc, size] = sum.stdout.trim().split(/\s+/);
    assert.equal(ok, `gsd-root-pin-ok-${crc}-${size}`);
    const leftovers = fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith('gsd-root-pin.') && n !== 'gsd-root-pin.sh');
    assert.deepEqual(leftovers, [], 'no temp file may be left beside the guard file');
    // In this fixture's git dir, not its work tree: `git status` stays clean.
    assert.equal(gitOrThrow(['status', '--porcelain'], { cwd: lane }).trim(), '');
  });

  test('re-pins ORCHESTRATOR_WT through gsd_run when the shell did not inherit it', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-repin-');
    // A new tool shell: ORCHESTRATOR_WT unset, gsd_run answering project-context as the runtime's resolver does.
    const gsdRun = `gsd_run() { [ "$*" = 'query project-context --raw' ] && printf '%s\\n' ${shellQuote(bashPath(lane))}; }\nunset ORCHESTRATOR_WT\n`;
    const { res, file } = writeGuardFile('', bindGuard(lane), lane, gsdRun);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(file && fs.existsSync(file), res.stdout);
  });

  test('re-pins through the resolver line of the sequential-dispatch check when that line runs first', (t) => {
    const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-resolver-');
    const resolver = splitLines(pinStepSrc).find((l) => l.startsWith('_GSD_SHIM_NAME='));
    assert.ok(resolver, 'the sequential-dispatch check must open with the gsd_run resolver line');
    // Sourced from a file: Windows argument quoting does not keep the line's \" sequences in a `bash -c` string.
    const resolverFile = path.join(primary, 'resolver.sh');
    fs.writeFileSync(resolverFile, `${resolver}\n`);
    const prefix = `unset ORCHESTRATOR_WT CLAUDE_ENV_FILE\nRUNTIME_DIR=${shellQuote(bashPath(ROOT))}\n. ${shellQuote(bashPath(resolverFile))}\n`;
    const { res, file } = writeGuardFile('', bindGuard(lane), lane, prefix);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(file && fs.existsSync(file), res.stdout);
  });

  test('a global commit hook does not fail the self-check of a bound guard', (t) => {
    const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-hooks-');
    const hooks = path.join(primary, 'global-hooks');
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, 'commit-msg'), '#!/bin/sh\necho "commit-msg: rejected" >&2\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const globalCfg = path.join(primary, 'global.gitconfig');
    fs.writeFileSync(globalCfg, `[core]\n\thooksPath = ${bashPath(hooks)}\n`);
    const { res, file } = writeGuardFile(lane, bindGuard(lane), lane, `export GIT_CONFIG_GLOBAL=${shellQuote(bashPath(globalCfg))}\n`);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(file && fs.existsSync(file), res.stdout);
  });

  test('writes the guard in a shell with noclobber set', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-noclobber-');
    const { res, file } = writeGuardFile(lane, bindGuard(lane), lane, 'set -C\n');
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(file && fs.existsSync(file), res.stdout);
  });

  test('self-checks from the pinned checkout when the step runs from another directory', (t) => {
    const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-othercwd-');
    const { res, file } = writeGuardFile(lane, bindGuard(lane), primary);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(file && fs.existsSync(file), res.stdout);
  });

  test('halts, leaving no temp file, when cksum prints anything but one line of two numbers, or fails', (t) => {
    for (const [label, prefix] of [
      ['malformed', "cksum() { echo '123x 456y'; }\n"],
      ['two numbers and a second line', "cksum() { printf '123 456\\nextra\\n'; }\n"],
      ['two numbers, then a failing exit', "cksum() { echo '123 456'; return 7; }\n"],
      ['failing, under errexit and pipefail', 'set -eo pipefail\ncksum() { return 127; }\n'],
    ]) {
      const { lane } = makeOrchestratorLane(t, 'gsd-5080-cksum-');
      const { res, file, halt } = writeGuardFile(lane, bindGuard(lane), lane, prefix);
      assert.equal(res.exitCode, 1, `${label}: ${res.stderr}`);
      assert.equal(halt, 'checksum', label);
      assert.equal(file, null, label);
      const gitDir = gitOrThrow(['rev-parse', '--absolute-git-dir'], { cwd: lane }).trim();
      assert.deepEqual(fs.readdirSync(gitDir).filter((n) => n.startsWith('gsd-root-pin')), [], label);
    }
  });

  /** Assert a write-step run halted at `stage`, printed no guard path, and left nothing gsd-root-pin* in the git dir. */
  function assertHalted(lane, { res, file, halt }, stage) {
    assert.equal(res.exitCode, 1, res.stderr);
    assert.equal(halt, stage, res.stdout);
    assert.equal(file, null);
    const gitDir = gitOrThrow(['rev-parse', '--absolute-git-dir'], { cwd: lane }).trim();
    assert.deepEqual(fs.readdirSync(gitDir).filter((n) => n.startsWith('gsd-root-pin')), []);
  }

  test('halts at git-dir when ORCHESTRATOR_WT is unset and gsd_run is not found, under errexit and nounset too', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-nogsdrun-');
    for (const opts of ['', 'set -e\n', 'set -u\n', 'set -euo pipefail\n']) {
      const prefix = `unset ORCHESTRATOR_WT\ngsd_run() { return 127; }\n${opts}`;
      assertHalted(lane, writeGuardFile('', bindGuard(lane), lane, prefix), 'git-dir');
    }
  });

  test('halts at the self-check when the written guard is unbound', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-writeunbound-');
    assertHalted(lane, writeGuardFile(lane, extractPinGuard(), lane), 'self-check');
  });

  test('halts at the self-check when the written file passes in any git checkout (no root comparison in it)', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-writeanygit-');
    assertHalted(lane, writeGuardFile(lane, `${PIN_MARKER}\ngit rev-parse --verify -q HEAD >/dev/null || exit 1`, lane), 'self-check');
  });

  test('halts at the self-check when the written file passes from any directory (no comparison in it)', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-writeshort-');
    assertHalted(lane, writeGuardFile(lane, `${PIN_MARKER}\nPINNED_ROOT=${shellQuote(lane)}`, lane), 'self-check');
  });

  test('halts at the self-check when its scratch checkout cannot be made', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-nockdir-');
    const noTempDir = 'mktemp() { if [ "$1" = -d ]; then return 1; fi; command mktemp "$@"; }\n';
    assertHalted(lane, writeGuardFile(lane, bindGuard(lane), lane, noTempDir), 'self-check');
  });

  test('halts at install when the rename reports a failure, loses the file, or leaves the temp file behind', (t) => {
    // Each stub leaves one check after the rename to catch it: its exit status, the file in place, the temp file gone.
    for (const [label, stub] of [
      ['reports a failure', 'mv() { command mv "$@"; return 1; }\n'],
      ['loses the file', 'mv() { [ "$1" = -f ] && shift; command rm -f -- "$1"; return 0; }\n'],
      ['leaves the temp file', 'mv() { [ "$1" = -f ] && shift; command cp -- "$1" "$2"; }\n'],
    ]) {
      const { lane } = makeOrchestratorLane(t, 'gsd-5080-nomv-');
      const run = writeGuardFile(lane, bindGuard(lane), lane, stub);
      assert.equal(run.halt, 'install', `${label}: ${run.res.stdout}`);
      assert.equal(run.res.exitCode, 1, `${label}: ${run.res.stderr}`);
      assert.equal(run.file, null, label);
      const gitDir = gitOrThrow(['rev-parse', '--absolute-git-dir'], { cwd: lane }).trim();
      const left = fs.readdirSync(gitDir).filter((n) => n.startsWith('gsd-root-pin.') && n !== 'gsd-root-pin.sh');
      assert.deepEqual(left, [], `${label}: no temp file may be left`);
    }
  });

  test('halts, writing nothing, when ORCHESTRATOR_WT is empty and cannot be re-pinned, or is not a git checkout', (t) => {
    const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-writenogit-');
    const noRepin = 'gsd_run() { return 1; }\n';
    for (const wt of ['', path.join(primary, 'no-such-dir')]) {
      const { res, file, halt } = writeGuardFile(wt, bindGuard(lane), lane, noRepin);
      assert.equal(res.exitCode, 1, `ORCHESTRATOR_WT=${JSON.stringify(wt)}: ${res.stderr}`);
      assert.equal(halt, 'git-dir');
      assert.equal(file, null);
    }
    const laneGitDir = gitOrThrow(['rev-parse', '--absolute-git-dir'], { cwd: lane }).trim();
    assert.equal(fs.existsSync(path.join(laneGitDir, 'gsd-root-pin.sh')), false);
  });

  test('halts when a directory sits where the guard file goes', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-writedir-');
    const gitDir = gitOrThrow(['rev-parse', '--absolute-git-dir'], { cwd: lane }).trim();
    fs.mkdirSync(path.join(gitDir, 'gsd-root-pin.sh'));
    const { res, file, halt } = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(res.exitCode, 1, res.stderr);
    assert.equal(halt, 'path');
    assert.equal(file, null);
    assert.deepEqual(fs.readdirSync(path.join(gitDir, 'gsd-root-pin.sh')), [], 'nothing may be left inside the directory');
    const left = fs.readdirSync(gitDir).filter((n) => n.startsWith('gsd-root-pin.') && n !== 'gsd-root-pin.sh');
    assert.deepEqual(left, [], 'no temp file may be left beside it');
  });

  test('halts at write, leaving no temp file, when the file cannot be written', { skip: FILE_LIMIT_SKIP }, (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-writefail-');
    assertHalted(lane, writeGuardFile(lane, bindGuard(lane), lane, 'ulimit -f 0\n'), 'write');
  });

  test('halts at write when the temp file cannot be made', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-notemp-');
    assertHalted(lane, writeGuardFile(lane, bindGuard(lane), lane, 'mktemp() { return 1; }\n'), 'write');
  });

  test('halts at git-dir, writing nothing, when the git dir path holds a newline', { skip: NEWLINE_PATH_SKIP }, (t) => {
    // A checkout whose own path holds a newline (a linked worktree's git dir name is sanitised by git).
    const base = createTempProject('gsd-5080-newline-');
    const lane = `${base}\nsecond-line`;
    t.after(() => {
      cleanup(lane);
      cleanup(base);
    });
    fs.mkdirSync(lane);
    gitOrThrow(['init', '-q'], { cwd: lane });
    const gitDir = gitOrThrow(['rev-parse', '--absolute-git-dir'], { cwd: lane }).replace(/\n$/, '');
    assert.ok(gitDir.includes('\n'), 'the fixture git dir must hold a newline');
    const { res, file, halt } = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(res.exitCode, 1, res.stderr);
    assert.equal(halt, 'git-dir');
    assert.equal(file, null);
    assert.deepEqual(fs.readdirSync(gitDir).filter((n) => n.startsWith('gsd-root-pin')), []);
  });

  test('halts, leaving no temp file, when the guard text fits but its ok line cannot be appended', { skip: APPEND_LIMIT_SKIP }, (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-append-');
    // bash's `ulimit -f` counts 1024-byte blocks: the heredoc's output (guard text plus a newline) ends 10 bytes short
    // of the 4-block limit, so the guard text is written and the ok line that follows it is not.
    const head = `${PIN_MARKER}\n#`;
    const guard = head + 'x'.repeat(4 * 1024 - 10 - 1 - head.length);
    const limit = 'set +o posix\nulimit -f 4\n';
    // The fixture's premise, checked in the same kind of shell: the guard text fits, and 40 more bytes do not.
    const probe = path.join(lane, 'limit-probe');
    const pre = bash(`${limit}printf '%s\\n' ${shellQuote(guard)} > ${shellQuote(bashPath(probe))} && ! printf '%040d\\n' 0 | cat >> ${shellQuote(bashPath(probe))}`, lane);
    assert.equal(pre.exitCode, 0, `the guard text must fit the limit and the ok line must not:\n${pre.stderr}`);
    assertHalted(lane, writeGuardFile(lane, guard, lane, limit), 'append');
  });
});

describe('#5080 by-path root-pin guard: the block line, then a write in the same shell', { skip: BASH_SKIP }, () => {
  test('pinned checkout: passes and the write runs', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-ok-');
    const pin = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(pin.res.exitCode, 0, pin.res.stderr);
    const marker = path.join(lane, 'ok-marker');
    const r = runBlockThenWrite(pin, lane, marker);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'W');
  });

  test("pinned checkout whose path holds a space and a ': passes", (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-quote-', " it's wt");
    const pin = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(pin.res.exitCode, 0, pin.res.stderr);
    const marker = path.join(lane, 'ok-marker');
    const r = runBlockThenWrite(pin, lane, marker);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'W');
  });

  test("git dir whose path holds a space and a ': the write step writes there and the block line passes", (t) => {
    const { lane } = makeOrchestratorLane(t, "gsd-5080-git dir it's-");
    const pin = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(pin.res.exitCode, 0, pin.res.stderr);
    assert.ok(pin.file.includes(" it's"), pin.file);
    const marker = path.join(lane, 'gitdir-marker');
    const r = runBlockThenWrite(pin, lane, marker);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'W');
  });

  test("guard file whose path holds a space and a ': passes", (t) => {
    const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-spacefile-');
    const pin = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(pin.res.exitCode, 0, pin.res.stderr);
    const dir = path.join(primary, "guard dir it's");
    fs.mkdirSync(dir);
    const file = path.join(dir, 'gsd-root-pin.sh');
    fs.copyFileSync(pin.file, file);
    const marker = path.join(lane, 'space-marker');
    const r = runBlockThenWrite({ file, ok: pin.ok }, lane, marker);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'W');
  });

  test('immediate submodule of the pinned checkout: the guard reaches its ok line and the write runs', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-submodule-');
    const source = createTempGitProject('gsd-5080-subsource-');
    t.after(() => cleanup(source));
    gitOrThrow(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'module'], { cwd: lane });
    const pin = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(pin.res.exitCode, 0, pin.res.stderr);
    const moduleRoot = path.join(lane, 'module');
    const marker = path.join(moduleRoot, 'submodule-marker');
    const r = runBlockThenWrite(pin, moduleRoot, marker);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'W');
  });

  test('other checkout: exits 1 and the write does not run', (t) => {
    const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-foreign-');
    const pin = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(pin.res.exitCode, 0, pin.res.stderr);
    // The same line, with its marker in the same directory, passes from the pinned checkout; the run below changes the cwd.
    const home = runBlockThenWrite(pin, lane, path.join(primary, 'home-marker'));
    assert.equal(home.exitCode, 0, home.stderr);
    const marker = path.join(primary, 'bad-marker');
    const r = runBlockThenWrite(pin, primary, marker);
    assert.equal(r.exitCode, 1, r.stderr);
    assert.equal(fs.existsSync(marker), false, 'no write may follow a foreign-checkout run');
  });

  test('other checkout with BASH_ENV printing the ok line: exits 1 and the write does not run', (t) => {
    const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-bashenv-');
    const pin = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(pin.res.exitCode, 0, pin.res.stderr);
    const startup = path.join(primary, 'startup.sh');
    fs.writeFileSync(startup, `echo ${pin.ok}\nexit 0\n`);
    const marker = path.join(primary, 'bad-marker');
    // Exported inside the shell: the outer bash -c has started, so the line's child bash is what would source it.
    const r = runBlockThenWrite(pin, primary, marker, `export BASH_ENV=${shellQuote(bashPath(startup))}\n`);
    assert.equal(r.exitCode, 1, r.stderr);
    assert.equal(fs.existsSync(marker), false);
  });

  test('guard file holding other guard text than this run wrote: exits 1 and the write does not run', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-stale-');
    const current = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(current.res.exitCode, 0, current.res.stderr);
    // An older gsd-core's guard text, left in place by a run whose write step this run did not repeat.
    const older = writeGuardFile(lane, `${bindGuard(lane)}\n# guard text of an older gsd-core`, lane);
    assert.equal(older.res.exitCode, 0, older.res.stderr);
    assert.equal(older.file, current.file, 'both writes use the same path');
    assert.notEqual(older.ok, current.ok, 'other guard text prints another ok line');
    const marker = path.join(lane, 'stale-marker');
    const r = runBlockThenWrite(current, lane, marker);
    assert.equal(r.exitCode, 1, r.stderr);
    assert.equal(fs.existsSync(marker), false);
  });

  test('the same guard written by a second run: the same ok line, and a line composed before it still passes', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-rewrite-');
    const first = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(first.res.exitCode, 0, first.res.stderr);
    const second = writeGuardFile(lane, bindGuard(lane), lane);
    assert.equal(second.res.exitCode, 0, second.res.stderr);
    assert.equal(second.ok, first.ok);
    const marker = path.join(lane, 'rewrite-marker');
    const r = runBlockThenWrite(first, lane, marker);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'W');
  });

  const OK = 'gsd-root-pin-ok-1234567890-4096';
  const badFiles = {
    'file that prints the ok line but exits non-zero': () => `echo ${OK}\nexit 23\n`,
    'unbound guard file': () => `${extractPinGuard()}\necho ${OK}\n`,
    'empty file': () => '',
    'file cut short': (lane) => {
      const text = `${bindGuard(lane)}\necho ${OK}\n`;
      return text.slice(0, Math.floor(text.length / 2));
    },
  };
  for (const [name, content] of Object.entries(badFiles)) {
    test(`${name}: exits 1 and the write does not run`, (t) => {
      const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-bad-');
      const file = path.join(primary, 'pin.sh');
      fs.writeFileSync(file, content(lane));
      const marker = path.join(lane, 'marker');
      const r = runBlockThenWrite({ file, ok: OK }, lane, marker);
      assert.equal(r.exitCode, 1, r.stderr);
      assert.equal(fs.existsSync(marker), false);
    });
  }

  test('missing guard file: exits 1 and the write does not run', (t) => {
    const { lane } = makeOrchestratorLane(t, 'gsd-5080-missing-');
    const missing = path.join(lane, '.git-does-not-exist', 'gsd-root-pin.sh');
    const marker = path.join(lane, 'marker');
    const r = runBlockThenWrite({ file: missing, ok: OK }, lane, marker);
    assert.equal(r.exitCode, 1, r.stderr);
    assert.equal(fs.existsSync(marker), false);
  });
});

describe('#5080 by-path block line: the executor reference and the orchestrator step', () => {
  test('worktree-path-safety.md shows the executor the line sequential-root-pin.md tells the orchestrator to write', () => {
    // allow-test-rule: source-text-is-the-product (#5080) — two shipped prompts must carry one and the same line
    assert.equal(byPathLine(safetySrc, 'worktree-path-safety.md'), byPathLine(pinStepSrc, 'sequential-root-pin.md'));
  });

  for (const [name, src] of [['worktree-path-safety.md', safetySrc], ['sequential-root-pin.md', pinStepSrc]]) {
    test(`${name}'s line passes on the bound guard file and exits 1 on a missing one or one bound to another checkout`, { skip: BASH_SKIP }, (t) => {
      const { primary, lane } = makeOrchestratorLane(t, 'gsd-5080-doc-');
      const pin = writeGuardFile(lane, bindGuard(lane), lane);
      assert.equal(pin.res.exitCode, 0, pin.res.stderr);
      const ok = path.join(lane, 'ok-marker');
      const pass = runBlockThenWrite(pin, lane, ok, '', src);
      assert.equal(pass.exitCode, 0, pass.stderr);
      assert.equal(fs.readFileSync(ok, 'utf8'), 'W');

      const bound = fs.readFileSync(pin.file, 'utf8');
      const otherBoundText = bound.replace(`PINNED_ROOT=${shellQuote(lane)}`, `PINNED_ROOT=${shellQuote(primary)}`);
      assert.notEqual(otherBoundText, bound, 'the copy bound to the other checkout must differ from the bound file');
      const otherBound = path.join(primary, 'other-bound-pin.sh');
      fs.writeFileSync(otherBound, otherBoundText);
      for (const [label, guardFile] of [['missing', path.join(lane, 'no-such-pin.sh')], ['bound-elsewhere', otherBound]]) {
        const marker = path.join(lane, `${label}-marker`);
        const r = runBlockThenWrite({ file: guardFile, ok: pin.ok }, lane, marker, '', src);
        assert.equal(r.exitCode, 1, `${label}: ${r.stderr}`);
        assert.equal(fs.existsSync(marker), false, `${label}: no write may follow`);
      }
    });
  }
});

// #7147: Linux refuses one argument above 131071 bytes, so the executor prompt
// reaches Codex through a file and stdin. Integration suite: the Linux lane.
// The platform rule is checked for every system through the injected platform.
'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { cleanup, readFileNormalized, createTempGitProject, createTempDir, createCanonicalTempDir, canonicalizePath, TOOLS_PATH } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { runIn } = require('./helpers/execute-run.cjs');
const { DISPATCH_STEP_PATH, extractFencedBashBlockContaining } = require('./qa/tdd-walk.cjs');
const { resolveOrchestratorExec } = require('../gsd-core/bin/lib/host-integration.cjs');
const { validateCapability } = require('../gsd-core/bin/lib/capability-validator.cjs');
const registry = require('../gsd-core/bin/lib/capability-registry.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');

// The largest single argument: MAX_ARG_STRLEN (131072) less the end byte.
const LIMIT = 131071;
const SIZES = [LIMIT - 1, LIMIT, LIMIT + 1, LIMIT + 2, 400000];
// The prompt the spawn block of the step finds in its shell. The file is read in the script, not passed in the
// environment, because one environment string has the same limit as one argument.
const SET_PROMPT = 'EXECUTOR_PROMPT=$(cat -- "$PROMPT_IN"; printf x); EXECUTOR_PROMPT=${EXECUTOR_PROMPT%x}';
const ARGV_HOSTS = ['kimi', 'kimi-code', 'opencode'];
const HOSTILE = '\'single\' "double" $(touch ran) `touch ran` $HOME \\ \u00e9 \u{1F600}\r\nCRLF\r\n\n\n';

let project;
let worktree;
let bin;
// A home folder of its own, never the project: `gsd_run` keeps the files of a home below a temp
// folder out of the temp exception (#7875).
let home;

before(() => {
  home = createTempDir('gsd-7147-home-');
  project = createTempGitProject('gsd-7147-');
  worktree = path.join(project, 'wt');
  bin = path.join(project, 'bin');
  fs.mkdirSync(worktree);
  fs.mkdirSync(bin);
  // The plans the step's create block looks up in the plan index by id.
  const phase = path.join(project, '.planning', 'phases', '07-x');
  fs.mkdirSync(phase, { recursive: true });
  for (const plan of ['03', '11', '12', '13']) {
    fs.writeFileSync(path.join(phase, `07-${plan}-PLAN.md`), `---\nphase: 07-x\nplan: ${plan}\n---\n`);
  }
  // Stand-in host: records its stdin byte for byte.
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\ncat > "$STDIN_COPY"\n', { mode: 0o755 });
});
after(() => { cleanup(project); cleanup(home); });

function envFor(runtime, extra = {}) {
  return isolatedEnv({
    home,
    path:`${bin}${path.delimiter}${process.env.PATH}`,
    override: { GSD_HOME: project, GSD_RUNTIME: runtime, GSD_OPENCODE_GENERATION: '1', ...extra },
  });
}

function cli(runtime, args, cwd = project) {
  return runHook(TOOLS_PATH, args, { cwd, env: envFor(runtime), timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
}

function promptFile(content, name = 'prompt') {
  const file = path.join(project, name);
  fs.writeFileSync(file, content);
  return file;
}

function decide(runtime, promptArgs, verb = 'dispatch-isolation', cwd = project) {
  const r = cli(runtime, [verb, '--json', '--cwd-target', worktree, ...promptArgs], cwd);
  assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
  assert.equal(r.exitCode, 0, r.stderr);
  return { ...JSON.parse(r.stdout), stderr: r.stderr };
}

/** Run `exec` as the step says to: from its cwd, with stdinFile as stdin. Returns what the host read. */
function spawnExec(exec) {
  const script = path.join(project, 'spawn.sh');
  const copy = path.join(project, 'stdin-copy');
  fs.writeFileSync(script, 'cd "$1" || exit 9\nin=$2\nshift 2\nexec "$@" < "$in"\n');
  const r = runHook(script, [exec.cwd, exec.stdinFile, exec.command, ...exec.args], {
    interpreter: 'bash', env: envFor('codex', { STDIN_COPY: copy }), timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
  });
  assert.equal(r.exitCode, 0, r.stderr);
  return fs.readFileSync(copy);
}

const samePath = (a, b) => assert.equal(path.resolve(a), path.resolve(b));
const argvFits = (argv) => argv.every((a) => Buffer.byteLength(a) <= LIMIT);
const descriptorOf = (id) => registry.runtimes[id].runtime.orchestratorExec;

describe('#7147 an executor prompt above the argument limit', () => {
  test('codex gets every size over stdin, with no argument over the limit', () => {
    for (const size of SIZES) {
      const file = promptFile('x'.repeat(size));
      for (const verb of ['dispatch-isolation', 'inspect-dispatch-isolation']) {
        const d = decide('codex', ['--prompt-file', file], verb);
        assert.equal(d.isolation, 'orchestrator-worktree', `${verb} ${size}: ${d.stderr}`);
        assert.deepEqual(d.exec.args, ['exec', '--cd', worktree, '-'], `${verb} ${size}`);
        samePath(d.exec.stdinFile, file);
        assert.ok(argvFits([d.exec.command, ...d.exec.args]));
      }
      assert.equal(spawnExec(decide('codex', ['--prompt-file', file]).exec).length, size);
    }
  });

  test('the host reads the prompt byte for byte', () => {
    const prompt = Buffer.from(HOSTILE);
    const d = decide('codex', ['--prompt-file', promptFile(prompt)]);
    assert.ok(spawnExec(d.exec).equals(prompt));
    assert.ok(!fs.existsSync(path.join(worktree, 'ran')), 'no command ran');
  });

  test('any prompt round-trips to the host unchanged', () => {
    const piece = fc.oneof(
      fc.constantFrom('\'', '"', '$(x)', '`x`', '\r\n', '\n', '-', '\u00e9'),
      fc.string({ unit: 'grapheme', maxLength: 20 }).filter((s) => !s.includes('\0')),
    );
    fc.assert(
      fc.property(fc.array(piece, { minLength: 1, maxLength: 12 }).map((p) => p.join('')).filter((s) => s.length > 0), (text) => {
        const prompt = Buffer.from(text);
        const d = decide('codex', ['--prompt-file', promptFile(prompt)]);
        assert.ok(spawnExec(d.exec).equals(prompt));
      }),
      { numRuns: 10, includeErrorInReport: true },
    );
  });

  test('a host without stdin keeps the same argv for a small prompt, from either flag', () => {
    const expected = {
      kimi: ['--print', '--work-dir', worktree, '--prompt', 'go'],
      'kimi-code': ['--prompt', 'go'],
      opencode: ['run', '--dir', worktree, 'go'],
    };
    for (const host of ARGV_HOSTS) {
      for (const args of [['--prompt', 'go'], ['--prompt-file', promptFile('go')]]) {
        const d = decide(host, args);
        assert.deepEqual(d.exec.args, expected[host], `${host} ${args[0]}`);
        assert.equal(d.exec.stdinFile, undefined);
      }
    }
  });

  test('a host without stdin takes a prompt at the limit; over it only Linux refuses, counted in bytes', () => {
    for (const host of ARGV_HOSTS) {
      for (const size of [LIMIT - 1, LIMIT]) {
        const d = decide(host, ['--prompt-file', promptFile('x'.repeat(size))]);
        assert.equal(d.exec.args.at(-1).length, size, `${host} ${size}`);
      }
      // The last one is 65536 characters and 131072 bytes.
      for (const text of ['x'.repeat(LIMIT + 1), 'x'.repeat(LIMIT + 2), '\u00e9'.repeat(65536)]) {
        const d = decide(host, ['--prompt-file', promptFile(text)]);
        if (process.platform === 'linux') {
          assert.equal(d.exec, null, host);
          assert.equal(d.isolation, 'none');
          assert.match(d.stderr, /prompt_exceeds_argv_limit/);
        } else {
          assert.equal(d.exec.args.at(-1), text, host);
        }
      }
    }
  });

  test('only linux refuses an argv prompt above the limit', () => {
    for (const host of ARGV_HOSTS) {
      for (const platform of ['linux', 'darwin', 'win32']) {
        for (const size of [LIMIT - 1, LIMIT, LIMIT + 1]) {
          const r = resolveOrchestratorExec(descriptorOf(host), worktree, 'x'.repeat(size), undefined, undefined, platform);
          const label = `${host} ${platform} ${size}`;
          if (platform === 'linux' && size > LIMIT) {
            assert.deepEqual(r, { ok: false, reason: 'prompt_exceeds_argv_limit' }, label);
          } else {
            assert.equal(r.args.at(-1).length, size, label);
          }
        }
      }
    }
  });

  test('--prompt keeps working for codex', () => {
    const d = decide('codex', ['--prompt', 'go']);
    assert.deepEqual(d.exec.args, ['exec', '--cd', worktree, 'go']);
    assert.equal(d.exec.stdinFile, undefined);
  });

  test('a missing, empty, unreadable or doubled prompt input is a clear error', () => {
    const file = promptFile('go');
    const cases = {
      missing: [['--prompt-file', path.join(project, 'absent')], /cannot read --prompt-file/],
      empty: [['--prompt-file', promptFile('', 'empty')], /--prompt-file is empty/],
      directory: [['--prompt-file', worktree], /cannot read --prompt-file/],
      bare: [['--prompt-file'], /--prompt-file needs a path/],
      both: [['--prompt-file', file, '--prompt', 'go'], /either --prompt or --prompt-file/],
    };
    for (const verb of ['dispatch-isolation', 'inspect-dispatch-isolation']) {
      for (const [name, [args, message]] of Object.entries(cases)) {
        const r = cli('codex', [verb, '--json', '--cwd-target', worktree, ...args]);
        assert.notEqual(r.exitCode, 0, `${verb} ${name}`);
        assert.equal(r.stdout, '', `${verb} ${name}`);
        assert.match(r.stderr, message, `${verb} ${name}`);
      }
    }
  });

  test('a FIFO as --prompt-file is refused without blocking', { skip: process.platform === 'win32' && 'Windows has no mkfifo' }, () => {
    const fifo = path.join(project, 'fifo');
    const made = runHook('-c', ['mkfifo "$0"', fifo], { interpreter: 'bash', timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    assert.equal(made.exitCode, 0, made.stderr);
    const r = cli('codex', ['dispatch-isolation', '--json', '--cwd-target', worktree, '--prompt-file', fifo]);
    assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, /not a regular file/);
  });

  test('a prompt that starts with - goes over stdin and stays refused in argv', () => {
    const file = promptFile('-rf');
    assert.equal(spawnExec(decide('codex', ['--prompt-file', file]).exec).toString(), '-rf');
    // Options take `--name value`; only a `--` value is read as the next flag.
    assert.equal(decide('codex', ['--prompt', '-rf']).exec, null);
    for (const host of ARGV_HOSTS) assert.equal(decide(host, ['--prompt-file', file]).exec, null, host);
  });

  test('the step makes the worktree, hands a 200 KB prompt over and records the worker', () => {
    const content = readFileNormalized(DISPATCH_STEP_PATH);
    const fill = (text) => text
      .replaceAll('{phase_number}', '7').replaceAll('{plan_number}', '3').replaceAll('{plan_id}', '07-03')
      .replaceAll('{phase_dir}', '.planning/phases/07-x').replaceAll('{plan_padded}', '03').replaceAll('{worker_note}', '').replaceAll('{unit}', '07-03')
      .replaceAll('{run}', runIn(project, '07'));
    const completeBlock = fill(extractFencedBashBlockContaining(content, 'gsd_run query worktree.worker-complete'));
    const spawnBlock = fill(extractFencedBashBlockContaining(content, 'EXEC_JSON=$(gsd_run query dispatch-isolation'));
    const recordBlock = fill(extractFencedBashBlockContaining(content, '--pid "$WORKER_PID"'));
    const prompt = `<required_reading>\nskipped_gitignored\n${HOSTILE}${'y'.repeat(200 * 1024)}\n`;
    const manifest = path.join(project, 'gsd-worktree-wave-aBc123.json');
    fs.writeFileSync(manifest, '{"worktrees":[]}');
    // The record the step makes once per wave, before its first worktree (#7474).
    fs.writeFileSync(`${manifest}.07-03.deletions`, '[]');
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    const promptIn = promptFile(prompt, 'step-prompt');
    const copy = path.join(project, 'step-stdin-copy');
    const script = path.join(project, 'step.sh');
    fs.writeFileSync(script, [
      'set -euo pipefail',
      'umask 022',
      `gsd_run() { "${process.execPath}" "${TOOLS_PATH}" "$@"; }`,
      SET_PROMPT,
      spawnBlock,
      // The spawn the step describes in prose: cwd and stdin from EXEC_JSON.
      'field() { printf \'%s\' "$EXEC_JSON" | node -e \'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const e=JSON.parse(s).exec;process.stdout.write(String([e.command,...e.args,e.cwd,e.stdinFile][process.argv[1]]))})\' "$1"; }',
      '(cd "$(field 5)" && "$(field 0)" "$(field 1)" "$(field 2)" "$(field 3)" "$(field 4)" < "$(field 6)") &',
      'WORKER_PID=$!',
      'wait "$WORKER_PID"',
      recordBlock,
      // Still there, and owner-only, until the completion step.
      'node -e \'process.stdout.write((require("fs").statSync(process.argv[1]).mode&0o777).toString(8))\' "$WT_PATH.worker.prompt" > "$RESULT.mode"',
      'WORKER_EXIT=0',
      completeBlock,
      'printf \'%s\\n\' "$WT_PATH" "$(field 3)" "$(field 4)" "$(field 6)" > "$RESULT"',
    ].join('\n'));
    const result = path.join(project, 'step-result');
    const base = runHook('-c', ['git rev-parse HEAD'], { interpreter: 'bash', cwd: project, timeoutMs: HOOK_FANOUT_TIMEOUT_MS }).stdout.trim();
    const r = runHook(script, [], {
      interpreter: 'bash', cwd: project, timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      env: envFor('codex', {
        ORCH_ROOT: project, EXPECTED_BASE: base, WAVE_WORKTREE_MANIFEST: manifest, PROMPT_IN: promptIn,
        PLAN_FILES: '', PLAN_DELETIONS: '', PHASE_NUMBER: '7', STDIN_COPY: copy, RESULT: result,
      }),
    });
    assert.equal(r.exitCode, 0, r.stderr);
    const [wtPath, flag, last, stdinFile] = fs.readFileSync(result, 'utf8').split(/\r?\n/);
    assert.ok(fs.existsSync(path.join(wtPath, '.git')), 'the worktree is made');
    assert.deepEqual([flag, last], [wtPath, '-']);
    samePath(stdinFile, `${wtPath}.worker.prompt`);
    const mode = fs.readFileSync(`${result}.mode`, 'utf8');
    if (process.platform !== 'win32') assert.equal(mode, '600', 'readable by the owner only');
    assert.ok(!fs.existsSync(`${wtPath}.worker.prompt`), 'removed once the worker is terminal');
    assert.ok(fs.readFileSync(copy).equals(Buffer.from(prompt)), 'the host read the prompt byte for byte');
    assert.ok(fs.existsSync(`${wtPath}.worker.json`), 'the worker is recorded');
  });

  test('the step leaves no prompt file after an argv dispatch or a refused one', () => {
    const content = readFileNormalized(DISPATCH_STEP_PATH);
    const base = runHook('-c', ['git rev-parse HEAD'], { interpreter: 'bash', cwd: project, timeoutMs: HOOK_FANOUT_TIMEOUT_MS }).stdout.trim();
    const real = `gsd_run() { "${process.execPath}" "${TOOLS_PATH}" "$@"; }`;
    const failing = `gsd_run() { case "$2" in dispatch-isolation) return 3 ;; esac; "${process.execPath}" "${TOOLS_PATH}" "$@"; }`;
    const cases = [['11', 'kimi', real, 0], ['12', 'claude', real, 1], ['13', 'codex', failing, 1]];
    for (const [plan, runtime, gsdRun, exitCode] of cases) {
      const block = extractFencedBashBlockContaining(content, 'EXEC_JSON=$(gsd_run query dispatch-isolation')
        .replaceAll('{phase_number}', '7').replaceAll('{plan_number}', plan).replaceAll('{plan_id}', `07-${plan}`)
        .replaceAll('{run}', runIn(project, '07'));
      const script = path.join(project, `step-${plan}.sh`);
      const result = path.join(project, `step-result-${plan}`);
      const manifest = path.join(project, `manifest-${plan}.json`);
      fs.writeFileSync(manifest, '{"worktrees":[]}');
      fs.writeFileSync(`${manifest}.07-${plan}.deletions`, '[]');
      fs.writeFileSync(script,['set -euo pipefail', 'trap \'printf %s "$WT_PATH" > "$RESULT"\' EXIT', gsdRun, block].join('\n'));
      const r = runHook(script, [], {
        interpreter: 'bash', cwd: project, timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
        env: envFor(runtime, {
          ORCH_ROOT: project, EXPECTED_BASE: base, WAVE_WORKTREE_MANIFEST: manifest, EXECUTOR_PROMPT: 'go',
          PLAN_FILES: '', PLAN_DELETIONS: '', PHASE_NUMBER: '7', RESULT: result,
        }),
      });
      assert.equal(r.exitCode, exitCode, `${runtime}: ${r.stderr}`);
      if (exitCode !== 0) assert.match(r.stderr, /FATAL: could not resolve/, runtime);
      const wtPath = fs.readFileSync(result, 'utf8');
      assert.ok(fs.existsSync(path.join(wtPath, '.git')), `${runtime}: the worktree is made`);
      assert.ok(!fs.existsSync(`${wtPath}.worker.prompt`), `${runtime}: the prompt file is gone`);
    }
  });

  test('the stdin argument is validated, resolved and mirrored as one field', () => {
    const codex = require('../capabilities/codex/capability.json');
    assert.equal(codex.runtime.orchestratorExec.promptStdinArg, '-');
    for (const id of Object.keys(registry.runtimes)) {
      const source = require(`../capabilities/${id}/capability.json`).runtime.orchestratorExec;
      assert.deepEqual(descriptorOf(id), source, `${id}: the registry mirrors the capability file`);
    }
    for (const [value, valid] of [['-', true], [null, true], [undefined, true], [5, false], [['-'], false]]) {
      const cap = structuredClone(codex);
      cap.runtime.orchestratorExec.promptStdinArg = value;
      const named = validateCapability(cap, 'codex').filter((e) => e.includes('promptStdinArg'));
      assert.equal(named.length === 0, valid, `validator: ${String(value)}`);
      const resolved = resolveOrchestratorExec(cap.runtime.orchestratorExec, worktree, 'go');
      assert.equal(resolved.ok, valid, `resolver: ${String(value)}`);
    }
  });
});

describe('#7973 --prompt-file is read only from the project folder or the git worktree root', () => {
  const VERBS = ['dispatch-isolation', 'inspect-dispatch-isolation'];
  const OUTSIDE = /--prompt-file .* is outside the permitted folders/;
  // The canonical name of the project, which is how the command names its folders.
  let root;
  let outside;
  let sibling;
  let sub;

  const sameFile = (a, b) => assert.equal(canonicalizePath(a), canonicalizePath(b));

  before(() => {
    root = canonicalizePath(project);
    outside = createCanonicalTempDir('gsd-7973-');
    // A folder whose name starts with the name of the project.
    sibling = `${project}-other`;
    fs.mkdirSync(sibling);
    sub = path.join(project, 'sub');
    fs.mkdirSync(sub);
  });
  after(() => {
    cleanup(outside);
    cleanup(sibling);
  });

  function fileIn(folder, name, content = 'go') {
    const file = path.join(folder, name);
    fs.writeFileSync(file, content);
    return file;
  }

  function refused(file, { verb = 'dispatch-isolation', runtime = 'codex', cwd = project, folders = [root] } = {}) {
    const r = cli(runtime, ['--json-errors', verb, '--json', '--cwd-target', worktree, '--prompt-file', file], cwd);
    const label = `${runtime} ${verb} ${file}: ${r.stderr}`;
    assert.equal(r.outcome, OUTCOME.EXITED, label);
    assert.notEqual(r.exitCode, 0, label);
    assert.equal(r.stdout, '', label);
    const failure = JSON.parse(r.stderr.trim().split('\n').at(-1));
    assert.equal(failure.ok, false, label);
    assert.equal(failure.reason, ERROR_REASON.USAGE, label);
    assert.match(failure.message, OUTSIDE, label);
    for (const folder of folders) assert.ok(failure.message.includes(folder), `${label} names ${folder}`);
  }

  /** Make a link, or skip the test where the system does not permit one. */
  function link(t, target, name) {
    const at = path.join(project, name);
    try {
      fs.symlinkSync(target, at, 'file');
    } catch (e) {
      if (process.platform !== 'win32') throw e;
      t.skip(`this Windows account cannot make a file link: ${e.code}`);
      return null;
    }
    return at;
  }

  test('a file in another folder is refused, and no decision is recorded', () => {
    const file = fileIn(outside, 'prompt');
    const sentinel = path.join(project, '.gsd', 'dispatch-isolation-sentinel.json');
    cleanup(path.join(project, '.gsd'));
    for (const verb of VERBS) {
      refused(file, { verb });
      refused(file, { verb, cwd: sub });
    }
    assert.ok(!fs.existsSync(sentinel), 'no sentinel is written');
  });

  test('each runtime of the registry refuses the file', () => {
    const file = fileIn(outside, 'prompt');
    for (const runtime of Object.keys(registry.runtimes)) {
      for (const verb of VERBS) refused(file, { runtime, verb });
    }
  });

  test('a relative path, an absolute path and a path with .. that stays inside are accepted', () => {
    const file = fileIn(project, 'inside');
    for (const given of ['inside', file, path.join('sub', '..', 'inside'), `${sub}${path.sep}..${path.sep}inside`]) {
      for (const verb of VERBS) sameFile(decide('codex', ['--prompt-file', given], verb).exec.stdinFile, file);
    }
    // An absolute path is handed on as given.
    assert.equal(decide('codex', ['--prompt-file', file]).exec.stdinFile, file);
  });

  test('a .. path that leaves the project, and a folder with a longer name, are refused', () => {
    const file = fileIn(outside, 'prompt');
    for (const given of [path.relative(root, file), fileIn(sibling, 'prompt')]) {
      for (const verb of VERBS) refused(given, { verb });
    }
  });

  test('a link to a file outside is refused', (t) => {
    const at = link(t, fileIn(outside, 'prompt'), 'link-out');
    if (at) refused(at);
  });

  test('a dangling link is refused', (t) => {
    const at = link(t, path.join(outside, 'absent'), 'link-dangling');
    if (at) refused(at);
  });

  test('a link to a file inside is accepted: stdinFile is the path as given, and holds the text of the target', (t) => {
    const at = link(t, fileIn(project, 'link-target', 'the target text'), 'link-in');
    if (!at) return;
    const { exec } = decide('codex', ['--prompt-file', at]);
    assert.equal(exec.stdinFile, at);
    assert.equal(spawnExec(exec).toString(), 'the target text');
  });

  test('a command in a subfolder accepts a file in the project', () => {
    const file = fileIn(project, 'from-sub');
    for (const verb of VERBS) {
      assert.equal(decide('codex', ['--prompt-file', file], verb, sub).exec.stdinFile, file);
      const r = cli('codex', ['--cwd', project, verb, '--json', '--cwd-target', worktree, '--prompt-file', file], sub);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).exec.stdinFile, file);
    }
  });

  test('a linked worktree accepts a file in itself and in the main checkout, and no other', (t) => {
    const linked = path.join(outside, 'linked');
    const added = runHook('-c', ['git worktree add -q --detach "$0"', linked], {
      interpreter: 'bash', cwd: project, timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
    assert.equal(added.exitCode, 0, added.stderr);
    t.after(() => {
      const removed = runHook('-c', ['git worktree remove --force "$0"', linked], {
        interpreter: 'bash', cwd: project, timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      });
      assert.equal(removed.exitCode, 0, removed.stderr);
    });
    // `.planning` is only in the main checkout.
    cleanup(path.join(linked, '.planning'));
    for (const file of [fileIn(linked, 'in-linked'), fileIn(project, 'in-main')]) {
      for (const verb of VERBS) assert.equal(decide('codex', ['--prompt-file', file], verb, linked).exec.stdinFile, file);
    }
    for (const verb of VERBS) refused(fileIn(outside, 'prompt'), { verb, cwd: linked, folders: [linked, root] });
  });

  /** A git project of its own, so a row can move `.planning` or link a folder. */
  function ownProject(t) {
    const repo = canonicalizePath(createTempGitProject('gsd-7973-own-'));
    t.after(() => cleanup(repo));
    return repo;
  }

  /** The plan the step's create block looks up in the plan index by id. */
  function writePlan(folder) {
    const phase = path.join(folder, '.planning', 'phases', '07-x');
    fs.mkdirSync(phase, { recursive: true });
    fs.writeFileSync(path.join(phase, '07-03-PLAN.md'), '---\nphase: 07-x\nplan: 03\n---\n');
  }

  /** Run the step's spawn block from `cwd`, with ORCH_ROOT from `project-context --raw`. */
  function runStep(cwd, orchRoot, planningAt) {
    const content = readFileNormalized(DISPATCH_STEP_PATH);
    const fill = (text) => text
      .replaceAll('{phase_number}', '7').replaceAll('{plan_number}', '3').replaceAll('{plan_id}', '07-03')
      .replaceAll('{run}', runIn(planningAt, '07'));
    const spawnBlock = fill(extractFencedBashBlockContaining(content, 'EXEC_JSON=$(gsd_run query dispatch-isolation'));
    const prompt = `<required_reading>\nskipped_gitignored\n${HOSTILE}`;
    const stem = 'gsd-worktree-wave-aBc123';
    const manifest = path.join(outside, `${path.basename(orchRoot)}-${stem}.json`);
    fs.writeFileSync(manifest, '{"worktrees":[]}');
    fs.writeFileSync(`${manifest}.07-03.deletions`, '[]');
    fs.mkdirSync(path.join(orchRoot, '.claude'), { recursive: true });
    const promptIn = fileIn(outside, `${path.basename(orchRoot)}-step-prompt`, prompt);
    const script = path.join(outside, `${path.basename(orchRoot)}-step.sh`);
    const result = `${script}.result`;
    fs.writeFileSync(script, [
      'set -euo pipefail',
      `gsd_run() { "${process.execPath}" "${TOOLS_PATH}" "$@"; }`,
      'ORCH_ROOT=$(gsd_run query project-context --raw)',
      SET_PROMPT,
      spawnBlock,
      'printf \'%s\' "$EXEC_JSON" > "$RESULT"',
      'printf \'%s\\n\' "$ORCH_ROOT" "$WT_PATH.worker.prompt" > "$RESULT.paths"',
    ].join('\n'));
    const base = runHook('-c', ['git rev-parse HEAD'], { interpreter: 'bash', cwd, timeoutMs: HOOK_FANOUT_TIMEOUT_MS }).stdout.trim();
    const r = runHook(script, [], {
      interpreter: 'bash', cwd, timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      env: envFor('codex', {
        EXPECTED_BASE: base, WAVE_WORKTREE_MANIFEST: manifest, PHASE_NUMBER: '7', RESULT: result, PROMPT_IN: promptIn,
      }),
    });
    assert.equal(r.exitCode, 0, r.stderr);
    const { exec } = JSON.parse(fs.readFileSync(result, 'utf8'));
    const [seenRoot, workerPrompt] = fs.readFileSync(`${result}.paths`, 'utf8').split(/\r?\n/);
    sameFile(seenRoot, orchRoot);
    samePath(exec.stdinFile, workerPrompt);
    assert.equal(spawnExec(exec).toString(), prompt);
  }

  test('the step is accepted where .planning is in a subfolder of the repository', (t) => {
    const repo = ownProject(t);
    const app = path.join(repo, 'app');
    fs.mkdirSync(app);
    fs.renameSync(path.join(repo, '.planning'), path.join(app, '.planning'));
    writePlan(app);
    runStep(app, repo, app);
  });

  test('the step is accepted from a subfolder of a linked worktree whose .planning is in the main checkout', (t) => {
    const repo = ownProject(t);
    const linked = path.join(outside, 'linked-step');
    const added = runHook('-c', ['git worktree add -q --detach "$0"', linked], {
      interpreter: 'bash', cwd: repo, timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
    assert.equal(added.exitCode, 0, added.stderr);
    cleanup(path.join(linked, '.planning'));
    writePlan(repo);
    const inner = path.join(linked, 'sub');
    fs.mkdirSync(inner);
    runStep(inner, linked, repo);
  });

  test('a linked .claude/worktrees folder that leads outside is refused', (t) => {
    const repo = ownProject(t);
    const target = path.join(outside, 'worktrees-target');
    fs.mkdirSync(target);
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    const linkedFolder = path.join(repo, '.claude', 'worktrees');
    // A junction needs no privilege on Windows; other systems ignore the type.
    fs.symlinkSync(target, linkedFolder, 'junction');
    const file = fileIn(linkedFolder, 'agent.worker.prompt');
    for (const verb of VERBS) refused(file, { verb, cwd: repo, folders: [repo] });
  });

  test('a file that does not exist outside gets the same error', () => {
    for (const verb of VERBS) refused(path.join(outside, 'absent'), { verb });
  });
});

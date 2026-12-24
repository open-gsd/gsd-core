'use strict';

// #7290: every fence is its own shell, so a plan-phase call reaches the workstream named by `--ws` only when its
// own fence parses it. The shipped fences of plan-phase.md and of the step files it loads are RUN here, with
// GSD_WS and GSD_WORKSTREAM unset: with the built CLI, or with `gsd_run` stubbed to record argv.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const { runHook } = require('./helpers/process-seam.cjs');
const { createSkipUnless, platformSkip } = require('./helpers/bash-probe.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const WORKFLOWS = path.join(ROOT, 'gsd-core', 'workflows');
const SPINE = 'plan-phase.md';

// These blocks take GSD_WS from their caller and stop without it (threat-id-check.md § After planning).
const CALLER_BOUND = 'plan-phase/steps/threat-id-check.md';

const VERBS = [
  'check[ .]verify-command-paths', 'check[ .]verify-failure-directions', 'check[ .]ui-plan-gate',
  'verify[ .]context-drift', 'phase[ .]mvp-mode', 'roadmap[ .]get-phase', 'roadmap[ .]analyze',
  'roadmap[ .]annotate-dependencies', 'find-phase', 'phase[ .]list-plans', 'phases[ .]list',
  'state[ .]planned-phase', 'init[ .][a-z-]+', 'planning[ .]inspect',
].join('|');
const CALL_RE = new RegExp(`\\bgsd_run\\s+(?:query\\s+)?(?:${VERBS})(?![A-Za-z0-9.-])`, 'g');
const ARGV_RE = new RegExp(`^(?:${VERBS})(?= |$)`);
const FLAG = '${GSD_WS:+--ws=${GSD_WS##* }}';
const USE_RE = /\$\{?GSD_WS(?![A-Za-z0-9_])/;
const SET_RE = /^\s*GSD_WS=/;
const SHIM_RE = /^\s*_GSD_SHIM_NAME=/;

/** plan-phase.md and every file under plan-phase/ that it, or a step it loads, names. */
function loadedFiles() {
  const seen = [SPINE];
  for (let i = 0; i < seen.length; i++) {
    const text = fs.readFileSync(path.join(WORKFLOWS, seen[i]), 'utf-8');
    for (const m of text.matchAll(/(?:plan-phase\/)?(steps|detail)\/([a-z0-9-]+\.md)|`(threat-id-check\.md)`/g)) {
      const rel = m[3] ? CALLER_BOUND : `plan-phase/${m[1]}/${m[2]}`;
      if (!seen.includes(rel) && fs.existsSync(path.join(WORKFLOWS, rel))) seen.push(rel);
    }
  }
  return seen;
}

/** The closed fences of `markdown`, each with its first line number and its lines; `\` continuations joined. */
function fences(markdown) {
  const lines = splitLines(markdown);
  return scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1).map((b) => ({
    start: b.openLineIdx + 1,
    end: b.closeLineIdx + 1,
    lines: lines.slice(b.openLineIdx + 1, b.closeLineIdx),
  }));
}

const calls = (line) => (/^\s*#/.test(line) ? [] : [...line.matchAll(CALL_RE)]);
const joined = (lines) => lines.join('\n').replace(/\\\n[ \t]*/g, ' ').split('\n');

/** Every phase-scoped call of `markdown` that does not reach the workstream: no flag, or GSD_WS unset. */
function scan(markdown) {
  const bad = [];
  let inFence = new Set();
  for (const fence of fences(markdown)) {
    const body = joined(fence.lines);
    const set = body.findIndex((l) => SET_RE.test(l));
    const firstUse = body.findIndex((l) => !SET_RE.test(l) && USE_RE.test(l));
    for (let n = fence.start; n < fence.end - 1; n++) inFence.add(n);
    for (const line of body) {
      if (!calls(line).length) continue;
      if (!line.includes(FLAG)) bad.push(`fence at ${fence.start}: no workstream flag: ${line.trim()}`);
      else if (set === -1 || (firstUse !== -1 && firstUse < set)) {
        bad.push(`fence at ${fence.start}: GSD_WS is used before the fence sets it: ${line.trim()}`);
      }
    }
  }
  splitLines(markdown).forEach((line, idx) => {
    if (inFence.has(idx)) return;
    for (const span of line.match(/`[^`]*`/g) || []) {
      if (calls(span).length && !span.includes(FLAG)) bad.push(`line ${idx + 1}: prose call without the flag: ${span}`);
    }
  });
  return bad;
}

/** Fences that hold a phase-scoped call, ready to run: the CLI bootstrap line is replaced by the test's gsd_run. */
function scopedFences(rel) {
  return fences(fs.readFileSync(path.join(WORKFLOWS, rel), 'utf-8'))
    .filter((f) => f.lines.some((l) => calls(l).length))
    .map((f) => ({
      rel,
      sites: joined(f.lines).reduce((n, l) => n + calls(l).length, 0),
      source: f.lines.filter((l) => !SHIM_RE.test(l)).join('\n'),
    }));
}

const allScopedFences = () => loadedFiles().flatMap(scopedFences);

function fenceWith(needle) {
  const hit = allScopedFences().filter((f) => f.source.includes(needle));
  assert.equal(hit.length, 1, `exactly one loaded fence holds ${needle}, found ${hit.length}`);
  return hit[0].source;
}

// What the model fills in. `$ARGUMENTS` is the typed text.
const filled = (source, args) => source
  .replace('$ARGUMENTS', () => args)
  .replaceAll('{phase_number}', '1')
  .replaceAll('{project_root}', '.');

// Only the macOS lane provides zsh.
const ZSH_SKIP = posixBashSkip() || (process.platform !== 'darwin'
  ? platformSkip('zsh behavior tests run on the macOS lane')
  : createSkipUnless()('zsh'));

const sh = (source, cwd, env, interpreter = 'bash') => runHook('-c', [source], {
  interpreter, cwd, env: isolatedEnv({ home: cwd, override: env }),
});

// One record per call, fields split by US. A `--pick` read answers a number, except init's, which answers empty so
// that every fallback call of a `${VAR:-$(...)}` chain runs.
const STUB = `gsd_run() {
  { printf '%s\\037' "$@"; printf '\\n'; } >> "$ARGV"
  case " $* " in
    *" init."*" --pick "*) ;;
    *" --pick "*) echo 1 ;;
    *) echo '{}' ;;
  esac
}`;

// Values the orchestrator binds before these fences run.
const BOUND = { PHASE: '1', MVP_MODE: 'true', padded_phase: '01' };

/** Run one fence with `gsd_run` stubbed; returns the argv of each phase-scoped call it made. */
function record(source, args, interpreter, keep = ARGV_RE) {
  const dir = createTempDir('gsd-7290-');
  try {
    const log = path.join(dir, 'argv.log');
    sh([STUB, filled(source, args)].join('\n'), dir, { ARGV: log, ...BOUND }, interpreter);
    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '';
    return splitLines(text).filter(Boolean)
      .map((line) => line.split('\x1f').slice(0, -1))
      .map((argv) => (argv[0] === 'query' ? argv.slice(1) : argv))
      .filter((argv) => keep.test(argv.join(' ')));
  } finally {
    cleanup(dir);
  }
}

const unbound = () => allScopedFences().filter((f) => f.rel !== CALLER_BOUND);

const ROADMAP = (name, goal, extra = []) => ['# Roadmap', '', '## Milestone v1.0: m', '',
  `### Phase 1: ${name}`, `**Goal:** ${goal}`, ...extra, '**Depends on:** Nothing', ''].join('\n');

function seed(planning, { name = 'a', goal = 'g', extra = [], files = {} } = {}) {
  const dir = path.join(planning, 'phases', '01-a');
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), body);
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP(name, goal, extra));
  fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n\nCurrent Phase: 1\nTotal Phases: 1\n');
}

/**
 * Run one fence with the built CLI on a project that has phase 1 in the root and in `foo`, and print `vars`.
 * `direct` runs one CLI call in the same project, as the reference answer of a scope.
 */
function runReal({ root, foo, needle, vars, args = '1 --ws foo', env = {} }, direct = []) {
  const dir = createTempDir('gsd-7290-');
  try {
    const planning = path.join(dir, '.planning');
    seed(planning, root);
    seed(path.join(planning, 'workstreams', 'foo'), foo);
    const print = vars.map((v) => `printf '%s\\036' "$${v}"`).join('\n');
    const run = (source, extraEnv) => {
      const res = sh(source, dir, { TOOLS, PHASE: '1', ...extraEnv });
      assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
      return res.stdout;
    };
    const answers = direct.map((argv) => run(`node "$TOOLS" ${argv}`, {}).trim());
    const out = run(['gsd_run() { node "$TOOLS" "$@"; }', filled(fenceWith(needle), args), print].join('\n'), env);
    return { values: out.split('\x1e').slice(0, vars.length).map((v) => v.trim()), answers };
  } finally {
    cleanup(dir);
  }
}

const plan = (command) => `<task>\n<name>t</name>\n<verify>\n<automated>${command}</automated>\n</verify>\n</task>\n`;

describe('#7290: plan-phase reads and writes the named workstream', { skip: posixBashSkip() }, () => {
  test('probes read foo', () => {
    const { values } = runReal({
      root: { files: { '01-01-PLAN.md': plan('cd root/only/dir && node -e 1') } },
      foo: { files: { '01-01-PLAN.md': plan('cd foo/only/dir && node -e 1') } },
      needle: 'check verify-command-paths',
      vars: ['VERIFY_PATHS', 'FAILING_DIRECTIONS'],
    });
    for (const value of values) {
      const seen = JSON.stringify(JSON.parse(value));
      assert.ok(seen.includes('foo/only/dir'), seen);
      assert.ok(!seen.includes('root/only/dir'), seen);
    }
  });

  test('MVP mode reads foo', () => {
    const { values } = runReal({ foo: { extra: ['**Mode:** mvp'] }, needle: 'phase.mvp-mode', vars: ['MVP_MODE'] });
    assert.deepEqual(values, ['true']);
  });

  test('context drift reads foo', () => {
    const { values, answers } = runReal(
      { foo: { files: { '01-CONTEXT.md': '# Context\n' } }, needle: 'verify context-drift', vars: ['DRIFT'] },
      ['verify context-drift 1 --ws=foo', 'verify context-drift 1'],
    );
    assert.notDeepEqual(JSON.parse(answers[0]), JSON.parse(answers[1]), 'the two scopes must answer differently');
    assert.deepEqual(JSON.parse(values[0]), JSON.parse(answers[0]));
  });

  test('UI gate reads foo', () => {
    const { values, answers } = runReal(
      {
        root: { name: 'Storage', goal: 'Add the database index' },
        foo: { name: 'Dashboard UI', goal: 'Build the React dashboard page' },
        needle: 'check ui-plan-gate',
        vars: ['GATE'],
      },
      ['check ui-plan-gate 1 --raw'],
    );
    assert.equal(JSON.parse(answers[0]).frontend, false, 'control: the root phase is not a frontend phase');
    assert.equal(JSON.parse(values[0]).frontend, true);
  });

  test('walking skeleton counts foo\'s summaries', () => {
    const { values } = runReal({
      root: { files: { '01-01-SUMMARY.md': '# Summary\n' } },
      needle: 'phases.list',
      vars: ['WALKING_SKELETON'],
      env: { MVP_MODE: 'true', padded_phase: '01' },
    });
    assert.deepEqual(values, ['true']);
  });

  test('every phase-scoped call carries the workstream', () => {
    let seen = 0;
    for (const fence of unbound()) {
      const argvs = record(fence.source, '1 --ws foo');
      assert.ok(argvs.length >= fence.sites, `${fence.rel}: ${argvs.length} of ${fence.sites} calls ran\n${fence.source}`);
      for (const argv of argvs) assert.ok(argv.includes('--ws=foo'), `${fence.rel}: ${argv.join(' ')}`);
      seen += argvs.length;
    }
    assert.ok(seen >= 18, `saw ${seen} phase-scoped calls`);
  });

  test('a threat-ID fence does not run without a caller-bound workstream', () => {
    const bound = scopedFences(CALLER_BOUND);
    assert.ok(bound.length >= 2);
    for (const fence of bound) assert.deepEqual(record(fence.source, '1 --ws foo'), [], fence.source);
  });

  test('without --ws the calls are unchanged', () => {
    const got = unbound().flatMap((f) => record(f.source, '1')).map((argv) => argv.join(' ')).sort();
    assert.deepEqual(got, [
      'check ui-plan-gate 1 --raw',
      'check verify-command-paths 1 --raw',
      'check verify-failure-directions 1 --raw',
      'find-phase 1',
      'find-phase 1',
      'find-phase 1 --pick plan_count',
      'init.plan-phase 1',
      'init.plan-phase 1 --pick expected_phase_dir',
      'init.plan-phase 1 --pick phase_dir',
      'init.plan-phase 1 --pick phase_number',
      'init.plan-phase 1 --pick phase_req_ids',
      'init.plan-phase 1 --pick phase_req_ids',
      'phase.list-plans 1',
      'phase.mvp-mode 1 --pick active',
      'phases.list --type summaries --pick count',
      'roadmap.annotate-dependencies 1',
      'roadmap.get-phase 1',
      'roadmap.get-phase 1 --pick phase_name',
      'roadmap.get-phase 1 --pick section',
      'state.planned-phase --phase 1 --name 1 --plans 1',
      'verify context-drift 1',
    ]);
  });

  test('a dispatched ref.command gets the workstream', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS, 'plan-phase/steps/plan-pre-dispatch.md'), 'utf-8');
    const hit = fences(text).filter((f) => f.lines.some((l) => l.includes('gsd_run ${ref.command}')));
    assert.equal(hit.length, 1);
    // The model fills in the validated command; the phase number comes from the phase-value block.
    const source = ['PHASE_NUMBER=1', ...hit[0].lines].join('\n').replace('${ref.command}', 'stubfam stubsub');
    const run = (args) => record(source, args, undefined, /^stubfam /);
    assert.deepEqual(run('1 --ws foo'), [['stubfam', 'stubsub', '--phase', '1', '--raw', '--ws=foo']]);
    assert.deepEqual(run('1'), [['stubfam', 'stubsub', '--phase', '1', '--raw']]);
  });

  test('every documented spelling of --ws selects foo', () => {
    const source = fenceWith('--pick section');
    for (const args of ['1 --ws foo', '--ws foo 1', '1 --ws "foo"', "1 --ws 'foo'"]) {
      assert.deepEqual(record(source, args), [['roadmap.get-phase', '--ws=foo', '1', '--pick', 'section']], args);
    }
  });

  test('--mvp reaches the MVP query', () => {
    assert.deepEqual(record(fenceWith('phase.mvp-mode'), '1 --mvp --ws foo'),
      [['phase.mvp-mode', '--ws=foo', '1', '--cli-flag', '--pick', 'active']]);
  });

  test('property: any valid workstream name is forwarded as one token', () => {
    const source = fenceWith('--pick section');
    fc.assert(fc.property(fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,12}$/), (name) => {
      assert.deepEqual(record(source, `1 --ws ${name}`)[0][1], `--ws=${name}`);
    }), { seed: 7290, numRuns: 20 });
  });

  test('every phase-scoped call carries the workstream (zsh)', { skip: ZSH_SKIP }, () => {
    for (const fence of unbound()) {
      const argvs = record(fence.source, '1 --ws foo', 'zsh');
      assert.ok(argvs.length >= fence.sites, `${fence.rel}: ${argvs.length} of ${fence.sites} calls ran\n${fence.source}`);
      for (const argv of argvs) assert.ok(argv.includes('--ws=foo'), `${fence.rel}: ${argv.join(' ')}`);
    }
  });
});

describe('#7290: the scan of plan-phase and the files it loads', () => {
  test('no phase-scoped call omits the workstream', () => {
    const files = loadedFiles();
    assert.ok(files.includes(CALLER_BOUND), files.join(' '));
    assert.deepEqual(files.flatMap((rel) => scan(fs.readFileSync(path.join(WORKFLOWS, rel), 'utf-8'))
      .map((msg) => `${rel} ${msg}`)), []);
  });

  test('the scan reports an unset or missing workstream', () => {
    const fence = (...lines) => ['```bash', ...lines, '```'].join('\n');
    const set = 'GSD_WS=$(x)';
    assert.equal(scan(fence(set, 'gsd_run query find-phase "$P"')).length, 1, 'no flag');
    assert.equal(scan(fence(`gsd_run query find-phase ${FLAG} "$P"`)).length, 1, 'never set');
    assert.equal(scan(fence(`gsd_run loop render-hooks plan:pre ${FLAG}`, set, `gsd_run query init.plan-phase ${FLAG}`)).length,
      1, 'used before set');
    assert.equal(scan('Run `gsd_run query roadmap.analyze` now.').length, 1, 'prose');
    assert.deepEqual(scan(fence(set, `gsd_run query find-phase ${FLAG} "$P"`, '# gsd_run query find-phase')), []);
  });
});

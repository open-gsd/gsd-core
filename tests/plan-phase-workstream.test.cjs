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
const { FLAG_EXPANSION: FLAG, gsdRunCalls } = require('./helpers/gsd-run-calls.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const WORKFLOWS = path.join(ROOT, 'gsd-core', 'workflows');
const SPINE = 'plan-phase.md';

// These blocks take GSD_WS from their caller (threat-id-check.md § After planning). The exemption from assigning it
// holds only for a block that refuses an unset GSD_WS before its first call.
const CALLER_BOUND = 'plan-phase/steps/threat-id-check.md';
const REFUSAL_RE = /\[\[ -z "\$\{GSD_WS\+x\}" \]\]/;

// Every `gsd_run` call carries the workstream, except these. An entry that matches no call fails the scan.
const EXEMPT = [
  [/^loop render-hooks(?![\w.-])/, '#7292: hook rendering'],
  [/^query config-get(?![\w.-])/, 'reads a setting'],
  [/^query config-set(?![\w.-])/, 'writes a setting'],
  [/^query commit(?![\w.-])/, 'commits the paths it is given'],
  [/^query check auto-mode(?![\w.-])/, 'reads the auto-chain setting'],
  [/^query teams-status(?![\w.-])/, 'runtime: whether an agent team is active'],
  [/^query dispatch-capacity(?![\w.-])/, 'runtime: how many agents can run'],
  [/^query frontmatter\.get(?![\w.-])/, 'reads the file at the path it is given'],
  [/^verify codebase-drift(?![\w.-])/, 'the codebase map is written once for the project'],
  [/^intel api-surface(?![\w.-])/, 'intel is written once for the project'],
];

// Every `/gsd:<command>` in the loaded files carries `${GSD_WS}`, except a line holding one of these.
const SUGGESTION_EXEMPT = [
  ['run `/gsd:new-project` first', 'there is no project yet'],
  ['`/gsd:ai-integration-phase` dispatch', 'names the dispatch of a hook, not a command to type'],
  ['`/gsd:map-codebase` pointer', 'the codebase map is written once for the project'],
  ['USER DECISIONS from /gsd:discuss-phase', 'says where a file came from'],
  ['/gsd:execute-phase primarily consumes', 'says who reads the plans'],
  ['Output consumed by /gsd:execute-phase', 'says who reads the plans'],
  ['before /gsd:execute-phase runs', 'says who reads the plans'],
  ['invisible to /gsd:execute-phase', 'says who reads the plans'],
  ['/gsd:plan-phase --reviews cannot replan a closed phase', 'a sentence about the flag, not a command to run'],
  ['invoked `/gsd:plan-phase --research-phase <N>`', 'says what the user typed'],
  ['running `/gsd:debug`', 'a debug session is not phase-scoped'],
];

const ANY_CALL = /\bgsd_run(?=\s+[^\s)(])/;
const SET_RE = /^\s*GSD_WS=/;
const SHIM_RE = /^\s*_GSD_SHIM_NAME=/;

const exemption = (command) => EXEMPT.findIndex(([re]) => re.test(command));
const commandOf = (text) => text.slice(text.search(ANY_CALL) + 'gsd_run'.length).trimStart();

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

const read = (rel) => fs.readFileSync(path.join(WORKFLOWS, rel), 'utf-8');

/** The closed fences of `markdown`: first and last line index, info string, and the lines between. */
function fences(markdown) {
  const lines = splitLines(markdown);
  return scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1).map((b) => ({
    start: b.openLineIdx,
    end: b.closeLineIdx,
    info: b.infoString,
    lines: lines.slice(b.openLineIdx + 1, b.closeLineIdx),
  }));
}

const joined = (lines) => lines.join('\n').replace(/\\\n[ \t]*/g, ' ').split('\n');

/** The `gsd_run` calls of a fence's lines, one per call, without the CLI bootstrap line. */
function fenceCalls(lines) {
  const numbered = joined(lines).map((text, i) => ({ text: SHIM_RE.test(text) ? '' : text, no: i }));
  return gsdRunCalls([{ lines: numbered }], ANY_CALL, { perCall: true });
}

const scopedCalls = (lines) => fenceCalls(lines).filter((c) => exemption(commandOf(c.text)) === -1);

/** Whether the fence stops on an unset GSD_WS before line `no`. */
function refuses(lines, no) {
  const at = joined(lines).findIndex((l) => REFUSAL_RE.test(l));
  return at !== -1 && at < no && joined(lines).slice(at, at + 3).some((l) => /\bexit 1\b/.test(l));
}

/** Every call of `rel` that does not reach the workstream. `used` collects the exemptions that matched. */
function scan(rel, markdown, used = new Set()) {
  const bad = [];
  const inFence = new Set();
  const excused = (text) => {
    const i = exemption(commandOf(text));
    if (i !== -1) used.add(EXEMPT[i][0]);
    return i !== -1;
  };
  for (const fence of fences(markdown)) {
    for (let n = fence.start; n <= fence.end; n++) inFence.add(n);
    for (const call of fenceCalls(fence.lines)) {
      const at = `${rel} fence at ${fence.start + 1}`;
      if (excused(call.text)) continue;
      if (!call.flagged) bad.push(`${at}: no workstream flag: ${call.text.trim()}`);
      else if (call.assignedBefore) continue;
      else if (rel === CALLER_BOUND && refuses(fence.lines, call.no)) used.add(CALLER_BOUND);
      else bad.push(`${at}: GSD_WS is used before the fence sets it: ${call.text.trim()}`);
    }
  }
  splitLines(markdown).forEach((line, idx) => {
    if (inFence.has(idx)) return;
    for (const span of line.match(/`[^`]*`/g) || []) {
      for (const text of span.slice(1, -1).split(/(?=\bgsd_run\s)/)) {
        if (ANY_CALL.test(text) && !excused(text) && !text.includes(FLAG)) {
          bad.push(`${rel} line ${idx + 1}: prose call without the flag: ${span}`);
        }
      }
    }
  });
  return bad;
}

/** Every command suggestion of `rel` that drops the workstream. */
function suggestions(rel, markdown, used = new Set()) {
  const bad = [];
  const shells = fences(markdown).filter((f) => f.info === 'bash');
  splitLines(markdown).forEach((line, idx) => {
    const hits = [...line.matchAll(/\/gsd:([a-z-]+)/g)].filter((m) => m[1] !== 'section');
    hits.forEach((m, k) => {
      const command = line.slice(m.index, k + 1 < hits.length ? hits[k + 1].index : line.length);
      const shell = shells.find((f) => idx > f.start && idx < f.end);
      if (command.includes('${GSD_WS}')) {
        if (shell && !shell.lines.slice(0, idx - shell.start - 1).some((l) => SET_RE.test(l))) {
          bad.push(`${rel} line ${idx + 1}: a shell prints \${GSD_WS} without setting it: ${command}`);
        }
        return;
      }
      const entry = SUGGESTION_EXEMPT.find(([text]) => line.includes(text));
      if (entry) used.add(entry[0]);
      else bad.push(`${rel} line ${idx + 1}: suggestion without \${GSD_WS}: ${command}`);
    });
  });
  return bad;
}

/** Fences that hold a call owed the workstream, ready to run: the CLI bootstrap line gives way to the test's gsd_run. */
function scopedFences(rel) {
  return fences(read(rel))
    .filter((f) => scopedCalls(f.lines).length)
    .map((f) => ({
      rel,
      sites: scopedCalls(f.lines).length,
      source: f.lines.filter((l) => !SHIM_RE.test(l)).join('\n'),
    }));
}

const allScopedFences = () => loadedFiles().flatMap(scopedFences);
const unbound = () => allScopedFences().filter((f) => f.rel !== CALLER_BOUND);

function fenceWith(needle, rel) {
  const hit = allScopedFences().filter((f) => f.source.includes(needle) && (!rel || f.rel === rel));
  assert.equal(hit.length, 1, `exactly one loaded fence holds ${needle}, found ${hit.length}`);
  return hit[0].source;
}

// What the model fills in. `$ARGUMENTS` is the typed text.
const filled = (source, args, phase = '1') => source
  .replace('$ARGUMENTS', () => args)
  .replaceAll('{phase_number}', () => phase)
  .replaceAll('{project_root}', '.')
  .replaceAll('${hook.check.query}', 'gap-analysis-plan-post')
  .replaceAll('${ref.command}', 'stubfam stubsub')
  .replaceAll('<hook.check.predicate as compact one-line JSON>', '{}');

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

// Values the orchestrator binds before these fences run. A fence that reads the phase number itself gets no PHASE.
const BOUND = { PHASE: '1', MVP_MODE: 'true', padded_phase: '01', PHASE_DIR: '.', PHASE_REQ_IDS: 'TBD' };
function bound(source) {
  const { PHASE, ...rest } = BOUND;
  return source.includes('GSD_PHASE_END') ? rest : { PHASE, ...rest };
}

/**
 * Run one fence with `gsd_run` stubbed. `calls` holds the argv of each call owed the workstream; `pwned` says whether
 * a file of that name appeared.
 */
function run(source, args, { interpreter, phase, env = {} } = {}) {
  const dir = createTempDir('gsd-7290-');
  try {
    const log = path.join(dir, 'argv.log');
    fs.writeFileSync(path.join(dir, '01-CONTEXT.md'), '# Context\n');
    const res = sh([STUB, filled(source, args, phase)].join('\n'), dir, { ARGV: log, ...bound(source), ...env },
      interpreter);
    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '';
    const calls = splitLines(text).filter(Boolean)
      .map((line) => line.split('\x1f').slice(0, -1))
      .filter((argv) => exemption(argv.join(' ')) === -1)
      .map((argv) => (argv[0] === 'query' ? argv.slice(1) : argv));
    return { res, calls, pwned: fs.existsSync(path.join(dir, 'pwned')) };
  } finally {
    cleanup(dir);
  }
}

const record = (source, args, options) => run(source, args, options).calls;

const ROADMAP = (name, goal, extra = []) => ['# Roadmap', '', '## Milestone v1.0: m', '',
  `### Phase 1: ${name}`, `**Goal:** ${goal}`, ...extra, '**Depends on:** Nothing', ''].join('\n');

function seed(planning, { name = 'a', goal = 'g', extra = [], files = {}, requirements } = {}) {
  const dir = path.join(planning, 'phases', '01-a');
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), body);
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP(name, goal, extra));
  fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n\nCurrent Phase: 1\nTotal Phases: 1\n');
  if (requirements) fs.writeFileSync(path.join(planning, 'REQUIREMENTS.md'), requirements);
}

/**
 * Run one fence with the built CLI on a project that has phase 1 in the root and in `foo`, and print `vars`.
 * `direct` runs one CLI call in the same project, as the reference answer of a scope.
 */
function runReal({ root, foo, needle, rel, vars, args = '1 --ws foo', env = {} }, direct = []) {
  const dir = createTempDir('gsd-7290-');
  try {
    const planning = path.join(dir, '.planning');
    seed(planning, root);
    seed(path.join(planning, 'workstreams', 'foo'), foo);
    const print = vars.map((v) => `printf '%s\\036' "$${v}"`).join('\n');
    const exec = (source, extraEnv) => {
      const res = sh(source, dir, { TOOLS, ...extraEnv });
      assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
      return res.stdout;
    };
    const answers = direct.map((argv) => exec(`node "$TOOLS" ${argv}`, {}).trim());
    const source = fenceWith(needle, rel);
    const { PHASE } = bound(source);
    const out = exec(['gsd_run() { node "$TOOLS" "$@"; }', filled(source, args), print].join('\n'),
      { ...(PHASE ? { PHASE } : {}), ...env });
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

  test('the plan:post gap check reads foo\'s requirements', () => {
    const { values } = runReal({
      root: { requirements: '# Requirements\n\n- [ ] **REQ-1**: root\n' },
      foo: { requirements: '# Requirements\n\n- [ ] **REQ-9**: foo\n' },
      needle: '${hook.check.query}',
      rel: 'plan-phase/steps/plan-post-gates.md',
      vars: ['GATE_RESULT'],
      env: { PHASE_DIR: '.planning/workstreams/foo/phases/01-a', PHASE_REQ_IDS: 'REQ-9' },
    });
    const { table } = JSON.parse(values[0]);
    assert.ok(table.includes('Not covered'), table);
    assert.ok(!table.includes('Missing from REQUIREMENTS.md'), table);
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

  test('every call owed the workstream carries it', () => {
    let seen = 0;
    for (const fence of unbound()) {
      const calls = record(fence.source, '1 --ws foo');
      assert.ok(calls.length >= fence.sites, `${fence.rel}: ${calls.length} of ${fence.sites} calls ran\n${fence.source}`);
      for (const argv of calls) assert.ok(argv.includes('--ws=foo'), `${fence.rel}: ${argv.join(' ')}`);
      seen += calls.length;
    }
    assert.ok(seen >= 28, `saw ${seen} calls`);
  });

  test('a threat-ID fence refuses to run without a caller-bound workstream', () => {
    const callerBound = scopedFences(CALLER_BOUND);
    assert.equal(callerBound.length, 2);
    for (const fence of callerBound) {
      const { res, calls } = run(fence.source, '1 --ws foo');
      assert.equal(res.exitCode, 1, fence.source);
      assert.match(res.stderr, /BLOCKED: threat-ID scan needs explicit workstream scope/);
      assert.deepEqual(calls, [], fence.source);
      const given = record(fence.source, '1', { env: { GSD_WS: '--ws foo', THREAT_ID_ISSUES: '[]' } });
      assert.ok(given.length >= 1 && given.every((argv) => argv.includes('--ws=foo')), JSON.stringify(given));
    }
  });

  test('a phase id is never read as shell text', () => {
    const fromPlaceholder = unbound().filter((f) => /PHASE_NUMBER|\{phase_number\}/.test(f.source));
    assert.equal(fromPlaceholder.length, 9);
    const id = 'X$(touch pwned)';
    for (const fence of fromPlaceholder) {
      const { calls, pwned } = run(fence.source, '1', { phase: id });
      assert.equal(pwned, false, `${fence.rel}: the phase id ran\n${fence.source}`);
      assert.ok(calls.length >= 1, `${fence.rel}: no call ran\n${fence.source}`);
      for (const argv of calls) assert.ok(argv.includes(id), `${fence.rel}: ${argv.join(' ')}`);
    }
  });

  test('without --ws the calls are unchanged', () => {
    const got = unbound().flatMap((f) => record(f.source, '1')).map((argv) => argv.join(' ')).sort();
    assert.deepEqual(got, [
      'agent-skills gsd-phase-researcher',
      'agent-skills gsd-plan-checker',
      'agent-skills gsd-planner',
      'check gap-analysis-plan-post . TBD --raw',
      'check gap-analysis-plan-post . TBD --raw',
      'check predicate --predicate {} --phase-dir . --phase-number 1 --phase-req-ids TBD --raw',
      'check predicate --predicate {} --phase-dir . --phase-number 1 --phase-req-ids TBD --raw',
      'check ui-plan-gate 1 --raw',
      'check verify-command-paths 1 --raw',
      'check verify-failure-directions 1 --raw',
      'check.decision-coverage-plan . ./01-CONTEXT.md',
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
      'stubfam stubsub --phase 1 --raw',
      'verify context-drift 1',
    ]);
  });

  test('a dispatched ref.command gets the workstream', () => {
    const source = fenceWith('${ref.command}');
    assert.deepEqual(record(source, '1 --ws foo'), [['stubfam', 'stubsub', '--phase', '1', '--raw', '--ws=foo']]);
    assert.deepEqual(record(source, '1'), [['stubfam', 'stubsub', '--phase', '1', '--raw']]);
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

  test('every call owed the workstream carries it (zsh)', { skip: ZSH_SKIP }, () => {
    for (const fence of unbound()) {
      const calls = record(fence.source, '1 --ws foo', { interpreter: 'zsh' });
      assert.ok(calls.length >= fence.sites, `${fence.rel}: ${calls.length} of ${fence.sites} calls ran\n${fence.source}`);
      for (const argv of calls) assert.ok(argv.includes('--ws=foo'), `${fence.rel}: ${argv.join(' ')}`);
    }
  });
});

describe('#7290: the scan of plan-phase and the files it loads', () => {
  test('every gsd_run call carries the workstream or is exempt, and every exemption is used', () => {
    const files = loadedFiles();
    assert.ok(files.includes(CALLER_BOUND), files.join(' '));
    const used = new Set();
    assert.deepEqual(files.flatMap((rel) => scan(rel, read(rel), used)), []);
    const unused = EXEMPT.filter(([re]) => !used.has(re)).map(([re, reason]) => `${re}: ${reason}`);
    assert.deepEqual(unused, []);
    assert.ok(used.has(CALLER_BOUND), 'the caller-bound exemption is unused');
  });

  test('every command suggestion carries the workstream or is exempt, and every exemption is used', () => {
    const used = new Set();
    assert.deepEqual(loadedFiles().flatMap((rel) => suggestions(rel, read(rel), used)), []);
    assert.deepEqual(SUGGESTION_EXEMPT.filter(([text]) => !used.has(text)), []);
  });

  // A prompt fence that holds inner fences needs a longer marker, or its inner closer ends it and every later
  // bash fence turns into prose.
  test('every bash fence of the loaded files parses as one', () => {
    for (const rel of loadedFiles()) {
      const opened = new Set(fences(read(rel)).map((f) => f.start));
      const swallowed = splitLines(read(rel))
        .flatMap((line, i) => (/^\s*```bash\b/.test(line) && !opened.has(i) ? [i + 1] : []));
      assert.deepEqual(swallowed, [], rel);
    }
  });

  test('the scan reports an unset or missing workstream', () => {
    const fence = (...lines) => ['```bash', ...lines, '```'].join('\n');
    const set = 'GSD_WS=$(x)';
    const report = (markdown, rel = 'x.md') => scan(rel, markdown).length;
    assert.equal(report(fence(set, 'gsd_run query find-phase "$P"')), 1, 'no flag');
    assert.equal(report(fence(set, 'gsd_run check brand-new-gate "$P"')), 1, 'a command the scan has never seen');
    assert.equal(report(fence(`gsd_run query find-phase ${FLAG} "$P"`)), 1, 'never set');
    assert.equal(report(fence(`gsd_run query find-phase ${FLAG}`, set)), 1, 'used before set');
    assert.equal(report('Run `gsd_run query roadmap.analyze` now.'), 1, 'prose');
    assert.equal(report(fence(set, `gsd_run query find-phase ${FLAG} "$P"`, '# gsd_run query find-phase')), 0);
    assert.equal(report(fence('gsd_run loop render-hooks plan:pre --raw', 'gsd_run query config-get a')), 0);
    const guarded = fence('if [[ -z "${GSD_WS+x}" ]]; then', '  exit 1', 'fi', `gsd_run query find-phase ${FLAG}`);
    assert.equal(report(guarded, CALLER_BOUND), 0, 'a caller-bound fence that refuses');
    assert.equal(report(guarded), 1, 'the refusal excuses only the caller-bound file');
    assert.equal(report(fence(`gsd_run query find-phase ${FLAG}`), CALLER_BOUND), 1, 'no refusal');
  });
});

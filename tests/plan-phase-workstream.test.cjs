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
const { createTempDir, cleanup, runGsdTools } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { FLAG_EXPANSION: FLAG, gsdRunCalls } = require('./helpers/gsd-run-calls.cjs');
const { parseArguments } = require('../gsd-core/bin/lib/run-context.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { TEXT_FORM, NOTICE_FORMS } = require('../scripts/lib/shipped-bindings.cjs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const WORKFLOWS = path.join(ROOT, 'gsd-core', 'workflows');
const SPINE = 'plan-phase.md';

// These blocks take GSD_WS from their caller (threat-id-check.md § After planning). The exemption from assigning it
// holds only for a block that refuses an unset GSD_WS before its first call.
const CALLER_BOUND = 'plan-phase/steps/threat-id-check.md';
const REFUSAL_RE = /\[\[ -z "\$\{GSD_WS\+x\}" \]\]/;

// A block whose text is read, not substituted, takes GSD_WS from the assignment the model puts in front of it and
// stops without one. The runs below make that assignment from the typed text.
const GUARD_RE = /^\s*: "\$\{GSD_WS\?\}"\s*$/m;
const assignment = (source, args) => {
  if (!GUARD_RE.test(source)) return {};
  const named = args.match(/--ws[= ]["']?([A-Za-z0-9][A-Za-z0-9._-]*)/);
  return { GSD_WS: named ? `--ws ${named[1]}` : '' };
};

// Every `gsd_run` call carries the workstream, except these. An entry that matches no call fails the scan.
const EXEMPT = [
  [/^query config-get(?![\w.-])/, 'setting; open question whether a workstream has its own'],
  [/^query config-set workflow\._auto_chain_active(?![\w.-])/, 'setting; open question whether a workstream has its own'],
  [/^query check auto-mode(?![\w.-])/, 'setting; open question whether a workstream has its own'],
  [/^query teams-status(?![\w.-])/, 'runtime: whether an agent team is active'],
  [/^query dispatch-capacity(?![\w.-])/, 'runtime: how many agents can run'],
  [/^query frontmatter\.get(?![\w.-])/, 'reads the file at the path it is given'],
  [/^verify codebase-drift(?![\w.-])/, 'the codebase map exists only in the root'],
  [/^intel (?:api-surface|query)(?![\w.-])/, 'intel is written once for the project'],
];

// The reference files plan-phase.md names. A call there without the flag is listed here: [file, command, reason].
// The command is the whole call after `gsd_run`, so another call of the same verb is not covered by an entry.
const REFERENCE_LISTED = [
  ['agent-contracts.md', 'query verification.status', 'an example in a table of completion markers; nobody runs it from there'],
  ['compact-content-gate.md', 'query agent-skills', 'names the CLI seam, not a call to run'],
  ['loop-hook-dispatch.md', 'check', 'names the command in prose'],
  ['loop-hook-dispatch.md', 'check ...', 'names the command in prose'],
  ['loop-hook-dispatch.md', 'check predicate', 'for a quick task; a predicate reads the checkout, not a workstream'],
  // The whole line after `gsd_exec`: the scan reads to the end of the line.
  ['loop-hook-dispatch.md', 'check predicate --predicate "$PREDICATE_JSON" --raw) && CHECK_EXIT=0 || CHECK_EXIT=$? # gsd-scan-ignore: #7976 -- a quick task has no phase, so no phase flag', 'the block of a quick gate; the check needs no workstream'],
  ['loop-hook-dispatch.md', 'task resolve-content --plan <path> --task-id <tracker-id> --raw', 'reads the plan at the path it is given'],
  ['planner-verify-command-validation.md', 'query init.plan-phase <phase_number> --pick <field>', 'a template; the same sentence adds the workstream option'],
  ['tdd.md', 'check tdd-red-evidence', 'names the command in prose'],
  ['tdd.md', 'check tdd-red-evidence <record.json> --raw', 'reads the evidence record it is given'],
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

const ANY_CALL = /\bgsd_(?:run|exec)(?=\s+[^\s)(])/;
const SET_RE = /^\s*GSD_WS=/;

const exemption = (command) => EXEMPT.findIndex(([re]) => re.test(command));
const commandOf = (text) => text.slice(text.search(ANY_CALL)).replace(ANY_CALL, '').trimStart();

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

// Where a shell reads a word as a command: at the start of a line, after an operator or a keyword, or
// after assignments. A launcher named elsewhere (`command -v`, a comment, a message) is not a call.
const COMMAND_START = /(?:^|[;&|(){}!`]|\$\(|\b(?:then|do|else|if|elif|while|until)\s)\s*(?:[A-Za-z_]\w*=[^\s;&|()]*\s+)*$/;
const withoutMentions = (line) => line.replace(/\bgsd_(?:run|exec)(?=\s)/g,
  (name, at) => (COMMAND_START.test(line.slice(0, at)) ? name : 'a-mention'));

/** The `gsd_run` calls of a fence's lines, one per call. */
function fenceCalls(lines) {
  const numbered = joined(lines).map((text, i) => ({ text: withoutMentions(text), no: i }));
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
      else if (call.assignedBefore || GUARD_RE.test(joined(fence.lines).slice(0, call.no).join('\n'))) continue;
      else if (rel === CALLER_BOUND && refuses(fence.lines, call.no)) used.add(CALLER_BOUND);
      else bad.push(`${at}: GSD_WS is used before the fence sets it: ${call.text.trim()}`);
    }
  }
  splitLines(markdown).forEach((line, idx) => {
    if (inFence.has(idx)) return;
    for (const span of line.match(/`[^`]*`/g) || []) {
      for (const text of span.slice(1, -1).split(/(?=\bgsd_(?:run|exec)\s)/)) {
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
      source: f.lines.join('\n'),
    }));
}

const allScopedFences = () => loadedFiles().flatMap(scopedFences);
const unbound = () => allScopedFences().filter((f) => f.rel !== CALLER_BOUND);

function fenceWith(needle, rel) {
  const hit = allScopedFences().filter((f) => f.source.includes(needle) && (!rel || f.rel === rel));
  assert.equal(hit.length, 1, `exactly one loaded fence holds ${needle}, found ${hit.length}`);
  return hit[0].source;
}

// A `{name}` placeholder: `${name}` is a shell variable, which the model leaves alone.
const PLACEHOLDER = /(?<!\$)\{([A-Za-z_]\w*)\}/g;
const fillPlaceholders = (source, values) => source
  .replace(PLACEHOLDER, (hit, name) => (Object.hasOwn(values, name) ? values[name] : hit));

// What the model fills in. `$ARGUMENTS` is the typed text.
const filled = (source, args, phase = '1', { phaseDir = '.', reqIds = 'TBD' } = {}) => fillPlaceholders(
  source.replace('$ARGUMENTS', () => args),
  { phase_number: phase, phase_dir: phaseDir, phase_req_ids: reqIds, project_root: '.', plan: '01-01' })
  .replaceAll('<PHASE_DIR from the phase-value block above>', () => phaseDir)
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
// that every fill-when-empty call runs. A roadmap.get-phase answer read whole names the phase, as for a found phase.
const STUB = `gsd_run() {
  { printf '%s\\037' "$@"; printf '\\n'; } >> "$ARGV"
  case " $* " in
    *" init."*" --pick "*) ;;
    *" --pick "*) echo 1 ;;
    *" roadmap.get-phase "*) echo '{"found": true, "phase_name": "a"}' ;;
    *) echo '{}' ;;
  esac
}
gsd_exec() { gsd_run "$@"; }`;

// Values the orchestrator binds before these fences run. A fence gets no value it sets itself: one that reads the
// phase number gets no PHASE, and one that assigns (or fills when empty) the phase directory or the requirement ids
// starts with them unset.
const BOUND = { PHASE: '1', MVP_MODE: 'true', padded_phase: '01' };
const SET_BY_SOME = { PHASE_DIR: '.', PHASE_REQ_IDS: 'TBD' };
const GATE_RE = /gsd_run check \$\{hook\.check\.query\}|gsd_exec check predicate/;
function bound(source) {
  const { PHASE, ...rest } = BOUND;
  const unset = Object.entries(SET_BY_SOME).filter(([name]) => !new RegExp(`(^|\\|\\| )${name}=`, 'm').test(source));
  return {
    ...(source.includes('GSD_PHASE_{random}') ? {} : { PHASE }),
    ...rest,
    ...Object.fromEntries(unset),
  };
}

/**
 * Run one fence with `gsd_run` stubbed. `calls` holds the argv of each call owed the workstream; `pwned` says whether
 * a file of that name appeared.
 */
function run(source, args, { interpreter, phase, values, env = {} } = {}) {
  const dir = createTempDir('gsd-7290-');
  try {
    const log = path.join(dir, 'argv.log');
    fs.writeFileSync(path.join(dir, '01-CONTEXT.md'), '# Context\n');
    fs.writeFileSync(path.join(dir, '01-01-PLAN.md'), '# Plan\n');
    const res = sh([STUB, filled(source, args, phase, values)].join('\n'), dir,
      { ARGV: log, ...bound(source), ...assignment(source, args), ...env }, interpreter);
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
function runReal({ root, foo, needle, rel, vars, args = '1 --ws foo', env = {}, values }, direct = []) {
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
    const out = exec(['gsd_run() { node "$TOOLS" "$@"; }', filled(source, args, '1', values), print].join('\n'),
      { ...(PHASE ? { PHASE } : {}), ...assignment(source, args), ...env });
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

  test('#7292: --tdd turns TDD mode on in the config of the workstream --ws names', () => {
    const blocks = fences(read(SPINE))
      .filter((f) => f.lines.some((l) => l.includes('config-set workflow.tdd_mode true')));
    assert.equal(blocks.length, 1);
    const tddModes = (args) => {
      const dir = createTempDir('gsd-7292-');
      try {
        const planning = path.join(dir, '.planning');
        const scopes = [planning, path.join(planning, 'workstreams', 'B')];
        for (const scope of scopes) {
          seed(scope);
          fs.writeFileSync(path.join(scope, 'config.json'), JSON.stringify({ workflow: { tdd_mode: false } }));
        }
        const res = sh(['gsd_run() { node "$TOOLS" "$@"; }', filled(blocks[0].lines.join('\n'), args)].join('\n'),
          dir, { TOOLS });
        assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
        const [root, B] = scopes
          .map((scope) => JSON.parse(fs.readFileSync(path.join(scope, 'config.json'), 'utf-8')).workflow.tdd_mode);
        return { root, B };
      } finally {
        cleanup(dir);
      }
    };
    assert.deepEqual(tddModes('3 --ws B --tdd'), { root: false, B: true });
    assert.deepEqual(tddModes('3 --tdd'), { root: true, B: false });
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
      values: { phaseDir: '.planning/workstreams/foo/phases/01-a', reqIds: 'REQ-9' },
    });
    const { table } = JSON.parse(values[0]);
    assert.ok(table.includes('Not covered'), table);
    assert.ok(!table.includes('Missing from REQUIREMENTS.md'), table);
  });

  test('a gate fence reads the phase directory and requirement ids itself, as literal text', () => {
    const gates = unbound().filter((f) => GATE_RE.test(f.source));
    assert.equal(gates.length, 4);
    const values = { phaseDir: 'd $(touch pwned)', reqIds: 'REQ-$(touch pwned)' };
    for (const fence of gates) {
      const { calls, pwned } = run(fence.source, '1', { values });
      assert.equal(pwned, false, `${fence.rel}: a value ran\n${fence.source}`);
      assert.equal(calls.length, 1, fence.source);
      assert.ok(calls[0].includes(values.phaseDir) && calls[0].includes(values.reqIds),
        `${fence.rel}: ${calls[0].join(' ')}`);
    }
  });

  // 13d commits, and under a branching strategy a commit creates the branch named by the roadmap it reads.
  function branchesAfterCommit(strategy, args, scope) {
    const dir = createTempDir('gsd-7290-');
    try {
      const planning = path.join(dir, '.planning');
      const scopes = {
        root: { base: planning, rel: '.planning', version: 'v1.0', name: 'rootph' },
        foo: { base: path.join(planning, 'workstreams', 'foo'), rel: '.planning/workstreams/foo', version: 'v2.0', name: 'fooph' },
      };
      for (const { base, version, name } of Object.values(scopes)) {
        const phaseDir = path.join(base, 'phases', `01-${name}`);
        fs.mkdirSync(phaseDir, { recursive: true });
        fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan\n');
        fs.writeFileSync(path.join(base, 'ROADMAP.md'),
          `# Roadmap\n\n## Milestone ${version}: m\n\n### Phase 1: ${name}\n**Goal:** g\n`);
        fs.writeFileSync(path.join(base, 'STATE.md'), `# State\n\nmilestone: ${version}\n`);
      }
      fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify({ branching_strategy: strategy }));
      const script = [
        'git init -q -b main . && git config user.email t@t && git config user.name t || exit 1',
        'echo x > README && git add README && git commit -qm init || exit 1',
        'gsd_run() { node "$TOOLS" "$@"; }',
        filled(fenceWith('create phase plan" --files "${PHASE_DIR}"', SPINE), args),
        "printf '\\036'",
        "git branch --format='%(refname:short)'",
      ].join('\n');
      const res = sh(script, dir,
        { TOOLS, padded_phase: '01', PADDED_PHASE: '01', PHASE_DIR: `${scopes[scope].rel}/phases/01-${scopes[scope].name}` });
      assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
      return splitLines(res.stdout.split('\x1e')[1]).filter((b) => b && b !== 'main');
    } finally {
      cleanup(dir);
    }
  }

  // A phase in the roadmap without a directory: init answers phase_dir null and step 2 creates expected_phase_dir.
  test('the plan:post gap check reads the directory step 2 created, by the value the step file names', () => {
    const step = 'plan-phase/steps/plan-post-gates.md';
    const sentence = read(step).match(/`\{phase_dir\}`[^.]*\./)[0];
    const named = [...sentence.matchAll(/`((?:expected_)?phase_dir)`/g)].map((m) => m[1]);
    const gate = (dirAtInit) => {
      const dir = createTempDir('gsd-7290-');
      try {
        const planning = path.join(dir, '.planning');
        seed(planning, {
          extra: ['**Requirements:** REQ-1'],
          requirements: '# Requirements\n\n- [ ] **REQ-1**: one\n',
        });
        const phases = path.join(planning, 'phases');
        if (!dirAtInit) cleanup(phases);
        const answer = runGsdTools(['init.plan-phase', '1'], dir, isolatedEnv({ home: dir }));
        assert.ok(answer.success, answer.error);
        const init = JSON.parse(answer.output);
        assert.equal(init.phase_dir === null, !dirAtInit);
        const created = init.phase_dir || init.expected_phase_dir;
        fs.mkdirSync(created, { recursive: true });
        fs.writeFileSync(path.join(created, '01-01-PLAN.md'), '---\nrequirements: [REQ-1]\n---\n# Plan REQ-1\n');
        // A sentence naming no field says "the init JSON value", which for {phase_dir} is phase_dir.
        const phaseDir = String((named.length ? named : ['phase_dir']).map((n) => init[n]).find(Boolean) ?? null);
        const source = fenceWith('gsd_run check ${hook.check.query}', step);
        const res = sh(['gsd_run() { node "$TOOLS" "$@"; }',
          filled(source, '1', '1', { phaseDir, reqIds: init.phase_req_ids }), 'printf \'%s\' "$GATE_RESULT"'].join('\n'), dir, { TOOLS });
        assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
        const { passed, counts } = JSON.parse(res.stdout);
        return { passed, counts };
      } finally {
        cleanup(dir);
      }
    };
    const there = gate(true);
    assert.equal(there.counts.covered, 1, JSON.stringify(there));
    assert.deepEqual(gate(false), there);
  });

  test('the plan commit takes the milestone branch from foo\'s roadmap', () => {
    const foo = branchesAfterCommit('milestone', '1 --ws foo', 'foo');
    assert.ok(foo.length === 1 && foo[0].includes('v2.0'), foo.join(' '));
    const root = branchesAfterCommit('milestone', '1', 'root');
    assert.ok(root.length === 1 && root[0].includes('v1.0'), root.join(' '));
  });

  test('the plan commit takes the phase branch from foo\'s phase 1', () => {
    const foo = branchesAfterCommit('phase', '1 --ws foo', 'foo');
    assert.ok(foo.length === 1 && foo[0].includes('fooph'), foo.join(' '));
    const root = branchesAfterCommit('phase', '1', 'root');
    assert.ok(root.length === 1 && root[0].includes('rootph'), root.join(' '));
  });

  test('the API surface path is the file the command writes, under --ws foo', () => {
    const blocks = fences(read(SPINE)).filter((f) => f.lines.includes('gsd_run intel api-surface ${GSD_WS:+--ws=${GSD_WS##* }} || exit'));
    assert.equal(blocks.length, 1);
    const dir = createTempDir('gsd-7290-');
    try {
      const planning = path.join(dir, '.planning');
      seed(planning);
      seed(path.join(planning, 'workstreams', 'foo'));
      fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify({ intel: { enabled: true } }));
      const exec = (source, env) => {
        const res = sh(source, dir, { TOOLS, ...env });
        assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
        return res.stdout;
      };
      const pick = (field) => exec(`node "$TOOLS" init.plan-phase --ws=foo 1 --pick ${field}`, {}).trim();
      const out = exec([
        'gsd_run() { node "$TOOLS" "$@"; }',
        blocks[0].lines.join('\n'),
        "printf '\\036%s' \"$API_SURFACE_PATH\"",
      ].join('\n'), { PROJECT_ROOT: pick('project_root'), STATE_PATH: pick('state_path'), GSD_WS: '--ws foo' });
      const value = out.split('\x1e')[1];
      assert.ok(fs.existsSync(path.resolve(dir, value)), `no file at ${value}`);
    } finally {
      cleanup(dir);
    }
  });

  /** Run the closed-phase gate with the init values filled in; no variable comes from the environment. */
  function closedPhaseGate(args, values, inspect = () => {}) {
    const [block, ...more] = fences(read('plan-phase/steps/closed-phase-gate.md'))
      .filter((f) => f.lines.includes('FORCE_REPLAN=false'));
    assert.equal(more.length, 0);
    const dir = createTempDir('gsd-7290-');
    try {
      const source = fillPlaceholders(block.lines.join('\n').replace('$ARGUMENTS', () => args), values);
      inspect(sh(source, dir, {}), dir);
    } finally {
      cleanup(dir);
    }
  }

  const PHASE_VALUES = { phase_number: '7', phase_name: 'a', verification_path: 'v.md' };

  test('the closed-phase gate stops on the filled-in Complete status, and on no other', () => {
    closedPhaseGate('7', { ...PHASE_VALUES, phase_status: 'Complete' }, (res) => {
      assert.equal(res.exitCode, 1, res.stderr);
      assert.match(res.stderr, /already CLOSED/);
    });
    closedPhaseGate('7', { ...PHASE_VALUES, phase_status: 'Planned' }, (res) => {
      assert.equal(res.exitCode, 0, res.stderr);
    });
  });

  test('a phase name from the roadmap is printed, never run', () => {
    const name = 'Fix $(touch pwned)';
    for (const args of ['7', '7 --reviews']) {
      closedPhaseGate(args, { ...PHASE_VALUES, phase_name: name, phase_status: 'Complete' }, (res, dir) => {
        assert.equal(res.exitCode, 1, res.stderr);
        assert.ok(res.stderr.includes(`Phase 7 (${name})`), res.stderr);
        assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
      });
    }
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

  // `--tdd` is typed so that the fence whose only call writes workflow.tdd_mode makes that call.
  test('every call owed the workstream carries it', () => {
    let seen = 0;
    for (const fence of unbound()) {
      const calls = record(fence.source, '1 --tdd --ws foo');
      assert.ok(calls.length >= fence.sites, `${fence.rel}: ${calls.length} of ${fence.sites} calls ran\n${fence.source}`);
      for (const argv of calls) assert.ok(argv.includes('--ws=foo'), `${fence.rel}: ${argv.join(' ')}`);
      seen += calls.length;
    }
    assert.ok(seen >= 28, `saw ${seen} calls`);
  });

  test('a threat-ID fence refuses to run without a caller-bound workstream', () => {
    const callerBound = scopedFences(CALLER_BOUND);
    assert.equal(callerBound.length, 3);
    for (const fence of callerBound) {
      const { res, calls } = run(fence.source, '1 --ws foo');
      assert.equal(res.exitCode, 1, fence.source);
      assert.match(res.stderr, /BLOCKED: threat-ID scan needs explicit workstream scope/);
      assert.deepEqual(calls, [], fence.source);
      const given = record(fence.source, '1', { env: { GSD_WS: '--ws foo', THREAT_ID_ISSUES: '[]' } });
      assert.ok(given.length >= 1 && given.every((argv) => argv.includes('--ws=foo')), JSON.stringify(given));
    }
    const [bounce] = callerBound.filter((f) => f.source.includes('bounce plans'));
    // The shell expands the pattern: `commit` skips a path that does not exist, so a literal `*` commits nothing.
    assert.deepEqual(record(bounce.source, '1', { env: { GSD_WS: '', THREAT_ID_ISSUES: '[]' } }),
      [['commit', 'refactor(01): bounce plans through external refinement', '--files', './01-01-PLAN.md']]);
  });

  test('a phase id is never read as shell text', () => {
    const fromPlaceholder = unbound().filter((f) => f.source.includes('{phase_number}'));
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
      'commit docs(): create phase plan --files ./01-01-PLAN.md ./../../STATE.md ./../../ROADMAP.md',
      'commit docs(): plan  (chunked) --files ./-PLAN.md',
      'commit docs(01): generate context from ADR ingest --files ./01-CONTEXT.md',
      'commit docs(01): generate context from PRD --files ./01-CONTEXT.md',
      'find-phase 1 --pick plan_count',
      'find-phase 1 --pick plan_count_all',
      'find-phase 1 --pick plan_count_all',
      'init.plan-phase 1',
      'init.plan-phase 1 --skip-prior-verify-commands --pick expected_phase_dir',
      'init.plan-phase 1 --skip-prior-verify-commands --pick phase_dir',
      'init.plan-phase 1 --skip-prior-verify-commands --pick phase_number',
      'init.plan-phase 1 --skip-prior-verify-commands --pick phase_req_ids',
      'init.plan-phase 1 --skip-prior-verify-commands --pick phase_req_ids',
      'loop render-hooks plan:post --raw',
      'loop render-hooks plan:pre --raw',
      'loop render-hooks plan:pre --raw',
      'loop render-hooks plan:pre --raw',
      'loop render-hooks plan:pre --raw',
      'phase.list-plans 1',
      'phase.mvp-mode 1 --pick active',
      'phases.list --type summaries --pick count',
      'roadmap.annotate-dependencies 1',
      'roadmap.get-phase 1',
      'roadmap.get-phase 1',
      'roadmap.get-phase 1 --pick phase_name',
      'roadmap.get-phase 1 --raw',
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
    const source = fenceWith('PHASE_DESC=$(gsd_run query roadmap.get-phase');
    for (const args of ['1 --ws foo', '--ws foo 1', '1 --ws "foo"', "1 --ws 'foo'"]) {
      // The same fence renders the plan:pre hooks.
      assert.deepEqual(record(source, args), [
        ['roadmap.get-phase', '--ws=foo', '1', '--raw'],
        ['loop', 'render-hooks', 'plan:pre', '--ws=foo', '--raw'],
      ], args);
    }
  });

  test('--mvp reaches the MVP query', () => {
    assert.deepEqual(record(fenceWith('phase.mvp-mode'), '1 --mvp --ws foo'),
      [['phase.mvp-mode', '--ws=foo', '1', '--cli-flag', '--pick', 'active']]);
  });

  test('property: any valid workstream name is forwarded as one token', () => {
    const source = fenceWith('PHASE_DESC=$(gsd_run query roadmap.get-phase');
    fc.assert(fc.property(fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,12}$/), (name) => {
      assert.deepEqual(record(source, `1 --ws ${name}`)[0][1], `--ws=${name}`);
    }), { seed: 7290, numRuns: 20 });
  });

  test('every call owed the workstream carries it (zsh)', { skip: ZSH_SKIP }, () => {
    for (const fence of unbound()) {
      const calls = record(fence.source, '1 --tdd --ws foo', { interpreter: 'zsh' });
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

  test('every call of the references plan-phase names carries the workstream, or is listed', () => {
    const names = [...new Set([...read(SPINE).matchAll(/gsd-core\/references\/([a-z0-9-]+\.md)/g)].map((m) => m[1]))];
    assert.ok(names.includes('planner-revision.md'), names.join(' '));
    const used = new Set();
    const bad = names.flatMap((name) => {
      const markdown = read(`../references/${name}`);
      const inFence = new Set();
      const calls = fences(markdown).flatMap((f) => {
        for (let n = f.start; n <= f.end; n++) inFence.add(n);
        return fenceCalls(f.lines);
      });
      splitLines(markdown).forEach((line, idx) => {
        if (inFence.has(idx)) return;
        for (const span of line.match(/`[^`]*`/g) || []) {
          for (const text of span.slice(1, -1).split(/(?=\bgsd_(?:run|exec)\s)/)) {
            if (ANY_CALL.test(text)) calls.push({ text, flagged: text.includes(FLAG) });
          }
        }
      });
      return calls.filter((c) => !c.flagged && exemption(commandOf(c.text)) === -1).flatMap((c) => {
        const entry = REFERENCE_LISTED.find(([file, command]) => file === name && commandOf(c.text).trim() === command);
        if (entry) used.add(entry);
        return entry ? [] : [`${name}: no workstream flag: ${c.text.trim()}`];
      });
    });
    assert.deepEqual(bad, []);
    assert.deepEqual(REFERENCE_LISTED.filter((entry) => !used.has(entry)), []);
  });

  test('the extractor reads a launcher only where the shell runs it', () => {
    const mentions = [
      '_gsd_gr="$(command -v gsd_run 2>/dev/null || true)"',
      'case "$g" in *) g="" ;; esac # a gsd_run shell function prints its bare name',
      'echo "ERROR: not found (${b:-gsd_run is not on PATH})" >&2',
    ];
    assert.deepEqual(fenceCalls(mentions), []);
    const run = [
      'gsd_run query state',
      'x=$(gsd_run query state)',
      'true && GSD_X=1 gsd_run query state',
      'if gsd_run query state; then gsd_exec run-with-timeout 1 -- true; fi',
      'printf x | gsd_run query state',
    ];
    const calls = fenceCalls([...mentions, ...run]);
    assert.equal(calls.length, run.length + 1);
    assert.deepEqual(calls.filter((c) => c.flagged), [], 'a real call without the workstream flag is found');
  });

  // That entry's reason holds only while the sentence with the template says so.
  test('the listed init.plan-phase template is said to take the workstream option', () => {
    const [file, command] = REFERENCE_LISTED.find((entry) => entry[0] === 'planner-verify-command-validation.md');
    const said = splitLines(fs.readFileSync(path.join(WORKFLOWS, '..', 'references', file), 'utf-8'))
      .filter((line) => line.includes(`\`gsd_run ${command}\``));
    assert.equal(said.length, 1);
    assert.ok(said[0].includes(`\`gsd_run ${command}\`, plus its workstream option`), said[0]);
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

  // Filling in a `{name}` placeholder must not be readable as also filling the shell variable `${name}`.
  test('no bash fence spells a placeholder and a shell variable the same', () => {
    const bad = loadedFiles().flatMap((rel) => fences(read(rel))
      .filter((f) => f.info.trim().startsWith('bash'))
      .flatMap((f) => {
        const source = f.lines.join('\n');
        const names = new Set([...source.matchAll(PLACEHOLDER)].map((m) => m[1]));
        return [...names].filter((name) => source.includes(`\${${name}}`))
          .map((name) => `${rel} fence at ${f.start + 1}: {${name}} and \${${name}}`);
      }));
    assert.deepEqual(bad, []);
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
    assert.equal(report(fence(set, 'gsd_run loop render-hooks plan:pre --raw')), 1, 'a hook render without the flag');
    assert.equal(report(fence('gsd_run query config-get a')), 0);
    assert.equal(report(fence(set, 'gsd_run query config-set workflow.tdd_mode true')), 1, 'the --tdd write without the flag');
    assert.equal(report(fence('gsd_run query config-set workflow._auto_chain_active true')), 0);
    const guarded = fence('if [[ -z "${GSD_WS+x}" ]]; then', '  exit 1', 'fi', `gsd_run query find-phase ${FLAG}`);
    assert.equal(report(guarded, CALLER_BOUND), 0, 'a caller-bound fence that refuses');
    assert.equal(report(guarded), 1, 'the refusal excuses only the caller-bound file');
    assert.equal(report(fence(`gsd_run query find-phase ${FLAG}`), CALLER_BOUND), 1, 'no refusal');
  });
});

// #7474: the workflows read the phase number out of the typed arguments themselves. A flag goes with its value, the
// first word left is the number, no word left is no number, and a word of another shape stops the block.
describe('#7474: the phase number is the first word that is not a flag or a flag value', () => {
  // [file, the variable it binds, whether a number is required, the file's own flags that take a value]
  const COPIES = [
    ['ui-phase.md', 'PHASE'], ['ai-integration-phase.md', 'PHASE'], ['ultraplan-phase.md', 'PHASE'],
    ['discuss-phase.md', 'PHASE'], ['discuss-phase-assumptions.md', 'PHASE'], ['spec-phase.md', 'PHASE'],
    ['plan-phase.md', 'PHASE', false, [
      '--prd "specs/my prd.md" 5', "--prd 'my 2 notes.md' 5", '--prd "a \\"b\\" 7.md" 5', '--ingest specs/a.md 5',
      '--ingest-format nygard 5', '--granularity fine 5', '5 --prd "my 2 notes.md"',
    ]],
    ['list-phase-assumptions.md', 'PHASE'], ['plan-review-convergence.md', 'PHASE', false, ['--max-cycles 3 5', '--on-escalation exit 5']],
    ['secure-phase.md', 'PHASE_ARG'], ['ship.md', 'PHASE_ARG'], ['ui-review.md', 'PHASE_ARG'],
    ['validate-phase.md', 'PHASE_ARG'], ['verify-work.md', 'PHASE_ARG'], ['eval-review.md', 'PHASE_ARG'],
    ['extract-learnings.md', 'PHASE_ARG'],
  ];
  // #7877: these workflows hand the typed text to `run start`, so one grammar reads their phase number.
  const WITH_RUN = ['edit-phase', 'remove-phase', 'mvp-phase'];
  const ACCEPTED = [
    ['5', '5'], ['16.1', '16.1'], ['--force 5', '5'], ['5 --ws foo', '5'], ['--ws foo 5', '5'], ['--ws=foo 5', '5'],
    ['--ws "foo" 5', '5'], ['"5"', '5'], ["'5'", '5'],
    // The bare word "phase" is dropped like a flag.
    ['phase 5', '5'], ['Phase 5', '5'],
    // `--batch` takes a whole number that follows it as its value (discuss-phase/modes/batch.md).
    ['--batch 3 5', '5'], ['--batch=3 5', '5'], ['--batch 16.1', '16.1'], ['5 --batch 3', '5'],
  ];
  const NONE = ['', '--ws foo', 'phase', '--batch 5', '--batch'];
  // What was typed, and the word the error has to show.
  const REFUSED = [
    ['#5', '#5'], ['5,', '5,'], ['5: do it', '5:'], ['5$(touch pwned)', '5$(touch'], ['5`touch pwned`', '5`touch'],
    ['5;touch pwned', '5;touch'], ['../3', '../3'],
  ];
  const fences = (rel) => {
    const lines = splitLines(fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', rel), 'utf8'));
    return scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1)
      .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx));
  };

  /** The first fence that reads the arguments into `name`, from its heredoc to its first `gsd_run` call. */
  function derivation(rel, name) {
    const assigns = new RegExp(`^\\s*${name}=`);
    const fence = fences(rel).find((body) => body.some((line) => assigns.test(line))
      && body.some((line) => /<<'\w+'/.test(line)));
    assert.ok(fence, `${rel}: a fence reads the arguments into ${name}`);
    const lines = fence;
    const open = lines.findIndex((line) => /<<'\w+'/.test(line));
    const end = lines.indexOf(/<<'(\w+)'/.exec(lines[open])[1], open + 1);
    const bound = lines.findIndex((line, i) => i > end && assigns.test(line));
    const call = lines.findIndex((line, i) => i > bound && line.includes('gsd_run '));
    return lines.slice(open, call === -1 ? undefined : call);
  }

  /** Run the derivation with `args` as the typed text. */
  function derive(rel, name, args, interpreter) {
    const source = [
      'gsd_run() { :; }',
      ...derivation(rel, name).map((line) => (line === '$ARGUMENTS' ? args : line)),
      `printf '[%s]' "$${name}"`,
    ].join('\n');
    const dir = createTempDir('gsd-7474-phase-');
    try {
      const res = sh(source, dir, {}, interpreter);
      const value = res.exitCode === 0 ? res.stdout.slice(res.stdout.lastIndexOf('[')) : null;
      return { res, value, pwned: fs.existsSync(path.join(dir, 'pwned')) };
    } finally {
      cleanup(dir);
    }
  }

  for (const workflow of WITH_RUN) {
    test(`${workflow}.md takes the phase number from run start`, () => {
      const first = fences(`${workflow}.md`).find((body) => body.some((line) => line.includes('gsd_run ')));
      assert.ok(first[0].startsWith(`gsd_run run start ${workflow} --stdin <<'`), first[0]);
      // `--force` and `--batch` are no flags of these workflows, or take no value: the run grammar tests hold them.
      for (const [args, expected] of ACCEPTED.filter(([typed]) => !/--force|--batch/.test(typed))) {
        assert.equal(parseArguments(workflow, args).value?.values.phase, expected, JSON.stringify(args));
      }
      for (const args of ['', '--ws foo', 'phase']) {
        assert.equal(parseArguments(workflow, args).reason, 'missing_argument', JSON.stringify(args));
      }
      for (const [args, shown] of REFUSED) {
        const got = parseArguments(workflow, args);
        assert.equal(got.reason, 'invalid_argument', args);
        assert.ok(got.message.includes(shown), `${args}: ${got.message}`);
      }
    });
  }

  // #7879: execute-phase hands the typed text to `run start` too. It has its own value flags, and it refuses a flag
  // that it does not have, so the `--force` and `--batch` words of ACCEPTED are not asked of it.
  test('execute-phase.md takes the phase number from run start', () => {
    const first = fences('execute-phase.md').find((body) => body.some((line) => line.includes('gsd_run ')));
    assert.ok(first[0].startsWith("gsd_run run start execute-phase --stdin <<'"), first[0]);
    const phase = (args) => parseArguments('execute-phase', args);
    const own = ['--wave 2 5', '--force-mvp-gate "a \\"b\\" c" 5', "--force-mvp-gate 'ship 7 now' 5", '5 --force-mvp-gate "x 7"'];
    for (const [args, expected] of [...ACCEPTED.filter(([typed]) => !/--force|--batch/.test(typed)), ...own.map((a) => [a, '5'])]) {
      assert.equal(phase(args).value?.values.phase, expected, JSON.stringify(args));
    }
    for (const args of ['', '--ws foo', 'phase']) assert.equal(phase(args).reason, 'missing_argument', JSON.stringify(args));
    for (const [args, shown] of REFUSED) {
      const got = phase(args);
      assert.equal(got.reason, 'invalid_argument', args);
      assert.ok(got.message.includes(shown), `${args}: ${got.message}`);
    }
  });

  // One line, many files: a change to one copy has to reach the others.
  test('every copy reads the arguments with the same lines, but for the variable name', () => {
    const lines = ([rel, name]) => {
      const body = derivation(rel, name);
      const from = body.findIndex((line) => line.startsWith('_GSD_TXT='));
      assert.notEqual(from, -1, `${rel}: the flag values are removed first`);
      return body.slice(from, from + 4).map((line) => line.replace(new RegExp(`\\b${name}\\b`, 'g'), 'PHASE'));
    };
    const first = lines(['plan-phase.md', 'PHASE']);
    assert.match(first.join('\n'), /\^\[A-Za-z0-9\]/, 'the four lines end with the shape check');
    for (const copy of COPIES) assert.deepEqual(lines(copy), first, copy[0]);
  });

  for (const [interpreter, skip] of [['bash', posixBashSkip()], ['zsh', ZSH_SKIP]]) {
    for (const [rel, name, required = false, own = []] of COPIES) {
      test(`${rel} under ${interpreter}`, { skip }, () => {
        const check = (args, expected) => {
          const { res, value, pwned } = derive(rel, name, args, interpreter);
          assert.deepEqual({ value, pwned }, { value: `[${expected}]`, pwned: false }, `${JSON.stringify(args)}\n${res.stderr}`);
        };
        const stops = (args, shown) => {
          const { res, pwned } = derive(rel, name, args, interpreter);
          assert.equal(res.exitCode, 1, `${JSON.stringify(args)}\n${res.stdout}`);
          assert.ok(`${res.stdout}${res.stderr}`.includes(shown), `${JSON.stringify(args)}: ${res.stderr}`);
          assert.equal(pwned, false, args);
        };
        for (const [args, expected] of ACCEPTED) check(args, expected);
        for (const args of own) check(args, '5');
        for (const args of NONE) if (required) stops(args, 'ERROR'); else check(args, '');
        for (const [args, shown] of REFUSED) stops(args, shown);
      });
    }

    test(`the notice counts only words that are neither the phase nor the word "phase" under ${interpreter}`, { skip }, () => {
      const dir = createTempDir('gsd-7474-notice-');
      try {
        for (const [args, said] of [
          ['5', false], ['phase 5', false], ['Phase 5', false], ['5 --ws foo', false], ['', false],
          ['5 now please', true], ['phase 5 now', true],
        ]) {
          const res = sh(`GSD_ARGS=$(cat <<'END'\n${args}\nEND\n)\n${TEXT_FORM}\n${NOTICE_FORMS.phase}`, dir, {}, interpreter);
          assert.equal(res.stdout.includes('Extra text after the phase argument was ignored.'), said, `${JSON.stringify(args)}\n${res.stderr}`);
        }
      } finally {
        cleanup(dir);
      }
    });

    test(`ui-phase.md step 1 passes the typed number to init under ${interpreter}`, { skip }, () => {
      const hit = fences('ui-phase.md').filter((body) => body.some((line) => line.includes('init.plan-phase')));
      assert.equal(hit.length, 1, 'one fence initializes the phase');
      const source = hit[0].join('\n');
      for (const [args, phase, ws] of [['16.1 --ws foo', '16.1', ['--ws=foo']], ['', '', []]]) {
        const { res, calls } = run(source, args, { interpreter });
        assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
        assert.deepEqual(calls[0], ['init.plan-phase', ...ws, phase, '--skip-prior-verify-commands'], JSON.stringify(args));
      }
      const refused = run(source, '5$(touch pwned)', { interpreter });
      assert.equal(refused.res.exitCode, 1, refused.res.stdout);
      assert.deepEqual({ calls: refused.calls, pwned: refused.pwned }, { calls: [], pwned: false });
    });
  }
});

// #7474: the phase line takes `--ws=<name>` away as well as `--ws <name>`, so the workstream line must read both, and a
// flag whose value it cannot read must stop the block: going on would read the root roadmap without a word.
describe('#7474: the workstream line reads both spellings of --ws and never falls back to the root', () => {
  // One line for every block: two forms accept different input, and a later block then writes to the root project.
  // `echo -E`: zsh's plain echo expands `\c` and friends in the typed text (#6968).
  const WS_LINE = String.raw`GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')`;
  const WS_STOP = String.raw`[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac`;
  // A call that changes the project: run with the flag lost, it changes the root one.
  // Every verb of the state, phase, requirements and milestone families but the ones that only read, and roadmap's updates.
  const WRITES = /gsd_run (query )?(config-set|commit|(state|phase|requirements|milestone)[ .](?!(load|json|get|list|read|find|mvp-mode|uat-passed|next-decimal)\b)[a-z-]+|roadmap[ .]update[a-z-]*)\b/;
  // Only a line that reads the typed text: a prompt's `GSD_WS="…"` assignment is another thing.
  const reads = (line) => /^GSD_WS=\$\(/.test(line.trim());
  const markdownUnder = (rel) => fs.readdirSync(path.join(ROOT, rel), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => path.join(entry.parentPath, entry.name));

  test('every shipped line that reads --ws from the arguments, and every stop, is the pinned one', () => {
    const bad = [];
    let seen = 0;
    for (const file of ['gsd-core', 'agents', 'commands'].flatMap(markdownUnder)) {
      splitLines(fs.readFileSync(file, 'utf8')).forEach((raw, i) => {
        const line = raw.trim().replace(/ # [^'"]*(?:'s [^'"]*)?$/, '');
        if (reads(line)) seen += 1;
        if ((reads(line) && line !== WS_LINE) || (line.startsWith('[ "$GSD_WS" ] ||') && line !== WS_STOP)) {
          bad.push(`${path.relative(ROOT, file)}:${i + 1}`);
        }
      });
    }
    assert.ok(seen > 0);
    assert.ok(bad.length === 0, `these lines read --ws another way:\n${bad.join('\n')}`);
  });

  test('the first block of a file that reads --ws stops on a value it cannot read, and so does a block that writes', () => {
    const bad = [];
    for (const file of ['gsd-core', 'agents', 'commands'].flatMap(markdownUnder)) {
      const lines = splitLines(fs.readFileSync(file, 'utf8'));
      let first = true;
      for (const b of scanFencedBlocks(lines).filter((x) => x.closeLineIdx !== -1)) {
        const body = lines.slice(b.openLineIdx + 1, b.closeLineIdx).map((l) => l.trim());
        const at = body.findIndex(reads);
        if (at === -1) continue;
        // review.md gather_context checks each flag itself and names the bad value in its own words.
        if (body[at + 1] === 'for _f in phase ws; do') continue;
        if ((first || body.some((l) => WRITES.test(l))) && body[at + 1] !== WS_STOP) {
          bad.push(`${path.relative(ROOT, file)}:${b.openLineIdx + at + 2}`);
        }
        first = false;
      }
    }
    assert.ok(bad.length === 0, `these blocks lose --ws without a word:\n${bad.join('\n')}`);
  });

  for (const [what, finds, form] of [
    ['takes flag values out of the typed text', /^_GSD_TXT=/, TEXT_FORM],
    ['says that extra text after the phase was ignored', /^if .*"Extra text after the phase argument was ignored\."; fi$/, NOTICE_FORMS.phase],
  ]) {
    test(`every shipped line that ${what} is the pinned one`, () => {
      const lines = ['gsd-core', 'agents', 'commands'].flatMap(markdownUnder)
        .flatMap((file) => splitLines(fs.readFileSync(file, 'utf8')).map((line, i) => ({
          at: `${path.relative(ROOT, file)}:${i + 1}`,
          line: line.trim(),
        })))
        .filter(({ line }) => finds.test(line));
      assert.ok(lines.length > 0);
      const bad = lines.filter(({ line }) => line !== form).map(({ at }) => at);
      assert.ok(bad.length === 0, `these lines differ from the pinned form:\n${bad.join('\n')}`);
    });
  }

  // [typed text, the flag the line reads ('' for none), whether the stop refuses]
  const ROWS = [
    ['', ''], ['5', ''], ['5 --ws foo', '--ws foo'], ['5 --ws=foo', '--ws foo'], ['--ws "foo" 5', '--ws foo'], ["5 --ws='foo'", '--ws foo'],
    ['5 "--ws=foo"', '--ws foo'], ["5 '--ws=foo'", '--ws foo'], ['"--ws" foo', '--ws foo'], ['5 --ws', '', true], ['5 --ws=', '', true],
    ['--ws= 5', '', true], ['5 --ws -x', '', true], ['5 --ws=../x', '', true], ['5 --ws "my team"', '', true],
    ['--ws foo --ws "my team"', '--ws foo'], ['--ws "foo"bar', '--ws foobar'], ['--ws $(touch pwned)', '', true], ['--ws a;b', '', true],
    ['5 --wsx foo', ''], ['5 --ws\tfoo', '--ws foo'], ['--ws a\n--ws b', '--ws b'], ['--ws a.b_c-1', '--ws a.b_c-1'],
    ['"new thing --ws foo"', '--ws foo'], ['"--ws foo 5"', '', true], ['--ws a --ws=b', '--ws b'], ['--ws=a --ws b', '--ws b'],
    ["'x --ws=foo'", '--ws foo'], ['say "hi" --ws "foo" now', '--ws foo'], ['--ws foo --ws -x', '--ws foo'], ["it's --ws foo", '--ws foo'],
  ];

  for (const [interpreter, skip] of [['bash', posixBashSkip()], ['zsh', ZSH_SKIP]]) {
    test(`the line under ${interpreter}`, { skip }, () => {
      for (const [args, expected, stops] of ROWS) {
        const dir = createTempDir('gsd-7474-ws-');
        try {
          const res = sh(`IFS= read -rd '' GSD_ARGS <<'END' || true\n${args}\nEND\n${WS_LINE}\n${WS_STOP}\nprintf '[%s]' "$GSD_WS"`, dir, {}, interpreter);
          const said = JSON.stringify(args);
          if (stops) {
            assert.equal(res.exitCode, 1, `${said}: ${res.stdout}`);
            assert.match(res.stderr, /--ws needs a workstream name/, said);
          } else {
            assert.deepEqual([res.exitCode, res.stdout], [0, `[${expected}]`], `${said}\n${res.stderr}`);
          }
          assert.equal(fs.existsSync(path.join(dir, 'pwned')), false, said);
        } finally {
          cleanup(dir);
        }
      }
    });
  }
});

// #7474: a later block hands the typed or generated text over in a file. The file goes only after the command that
// needed it succeeded, so a failed run can be repeated.
describe('#7474: the files a block hands over are removed after success and kept after a failure', () => {
  const block = (rel, has) => {
    const lines = splitLines(fs.readFileSync(path.join(WORKFLOWS, rel), 'utf8'));
    const hits = scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1)
      .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'))
      .filter((source) => source.includes(has));
    assert.equal(hits.length, 1, `${rel}: one block holds ${has}`);
    return hits[0];
  };
  for (const [rel, has, stub, names] of [
    ['ship.md', 'gh pr create', 'gh', ['PR_BODY_FILE', 'PHASE_NAME_FILE']],
    ['spec-phase.md', 'query commit "spec(', 'gsd_run', ['PHASE_NAME_FILE']],
  ]) {
    test(`${rel}`, { skip: posixBashSkip() }, () => {
      for (const status of [0, 1]) {
        const dir = createTempDir('gsd-7474-handed-');
        try {
          const env = Object.fromEntries(names.map((name) => [name, path.join(dir, name)]));
          for (const file of Object.values(env)) fs.writeFileSync(file, 'text');
          const res = sh(`${stub}() { return ${status}; }\n${block(rel, has)}`, dir, { ...env, GSD_WS: '' }, 'bash');
          assert.equal(res.exitCode, status, `${res.stdout}\n${res.stderr}`);
          assert.deepEqual(names.map((name) => fs.existsSync(env[name])), names.map(() => status !== 0), `status ${status}`);
        } finally {
          cleanup(dir);
        }
      }
    });
  }
});

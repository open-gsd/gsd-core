'use strict';

// The phase binds, the dispatch handler lines and the call sites of #4030 are shell code, so only a real bash can prove them.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, createTempProject, cleanup, runGsdTools, sandboxHome, scrubConfigLocationEnv } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { isolatedEnv, setEnvForTest } = require('./helpers/isolated-env.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { numeric, prefixed, wide } = require('./helpers/phase-token-arbitraries.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.resolve(__dirname, '..');
const GSD_TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const JQ_STUB = path.join(ROOT, 'tests', 'helpers', 'jq-subset-stub.cjs');
// The call-site tables and the call grammar belong to the static check that scans them (ADR-6315); these tests read them from there.
// Loaded on first use, so a base without the check fails each test by its title instead of failing the file at load.
const sites = () => require('../scripts/static-checks/render-hooks-phase-sites.cjs');
const bashSkip = skipUnless('bash');

// Run a script under bash; a failed run reports its output.
function bash(script, env, cwd) {
  const r = runHook('-c', [script], { interpreter: 'bash', env, cwd, timeoutMs: PROBE_TIMEOUT_MS });
  throwIfFailed(r, 'bash script');
  return r.stdout;
}

// The dispatch contract, read lazily and once: a describe-level read would fail the whole block at
// registration (RULESET.TESTS.guard-toplevel-readFileSync).
let dispatchMdCache;
const dispatchMdOnce = () => (dispatchMdCache ??= fs.readFileSync(path.join(ROOT, 'gsd-core/references/loop-hook-dispatch.md'), 'utf8'));

// The in-context phase-token check the contract tells the agent to make, between ^ and $.
const TOKEN_CHECK_RE = /in-context against\s+`\^([^`]{1,100})\$`/;
function tokenCheckSource(dispatchMd) {
  const m = dispatchMd.match(TOKEN_CHECK_RE);
  assert.ok(m, `loop-hook-dispatch.md lost the in-context token-check sentence ${TOKEN_CHECK_RE}`);
  return `^${m[1]}$`;
}

// The phase-argument table of the dispatch contract (loop-hook-dispatch.md, ref.command):
// one row per envelope shape, naming the phaseDrop codes it covers and the template to fill.
function dispatchTable(dispatchMd) {
  const lines = splitLines(dispatchMd).map((l) => l.trim());
  const head = lines.findIndex((l) => l.startsWith('| Envelope |'));
  assert.notStrictEqual(head, -1, 'dispatch contract lost its phase-argument table');
  const rows = [];
  for (let i = head + 2; i < lines.length && lines[i].startsWith('|'); i++) {
    const [env, arg, tpl] = lines[i].split('|').slice(1, -1).map((c) => c.trim());
    rows.push({ env, arg, template: tpl.replace(/`/g, ''), codes: [...env.matchAll(/`([A-Z_]+)`/g)].map((m) => m[1]) });
  }
  return rows;
}

// Run a bash script against a gsd_run that records its argv, one per line, and return that argv.
function recordedArgv(script, hostEnv = {}) {
  const recDir = createTempDir('loop-handler-rec-');
  try {
    const rec = path.join(recDir, 'argv');
    bash(`gsd_run() { printf '%s\\n' "$@" > "$REC"; }\n${script}`, isolatedEnv({ home: recDir, override: { ...hostEnv, REC: rec } }));
    // Drop only the line the final newline leaves: an empty argument must stay visible.
    return splitLines(fs.readFileSync(rec, 'utf8')).filter((l, i, all) => i < all.length - 1 || l !== '');
  } finally { cleanup(recDir); }
}

// Run the handler line a dispatch contract builds from an envelope: pick the table row, check the
// phase value in-context (as the contract tells the agent), fill the template under the row's comment,
// and run it with bash against a recording gsd_run (a synthetic third-party handler).
function runHandler(dispatchMd, envelope, hook, phaseNumber, hostEnv = {}) {
  const rows = dispatchTable(dispatchMd);
  const row = envelope.context ? rows.find((x) => x.env.startsWith('`context` present'))
    : envelope.phaseDrop ? rows.find((x) => x.codes.includes(envelope.phaseDrop))
      : rows.find((x) => x.env.startsWith('no `context`'));
  assert.ok(row, `dispatch table has no row for ${JSON.stringify(envelope.phaseDrop)}`);
  const value = envelope.context ? envelope.context.phase : row.arg.includes('PHASE_NUMBER') ? phaseNumber : undefined;
  const tokenRe = new RegExp(tokenCheckSource(dispatchMd));
  const template = value !== undefined && value !== '' && tokenRe.test(value) ? row.template : 'context absent, no PHASE_NUMBER';
  const lines = splitLines(dispatchMd).map((l) => l.trim());
  const at = lines.indexOf(`# ${template}`);
  assert.notStrictEqual(at, -1, `dispatch contract lost its "# ${template}" branch`);
  const filled = lines[at + 1]
    .replace('${ref.command}', hook.ref.command)
    .replace('${context.phase}', envelope.context ? envelope.context.phase : '')
    .replace('${PHASE_NUMBER}', phaseNumber ?? '');
  return recordedArgv(filled, hostEnv);
}

const PROBE_HOOK = { ref: { command: 'phase probe' } };
const probeArgv = (phase) => ['phase', 'probe', ...(phase ? ['--phase', phase] : []), '--raw'];
// The host keeps its own phase for a drop that comes from project state, not from the caller's input.
const HOST_PHASE_DROPS = ['UNRESOLVED', 'ARCHIVED', 'AMBIGUOUS', 'CONFIG_FAULT'];
const NO_PHASE_DROPS = ['ESCAPES_ROOT', 'DIR_MISMATCH', 'PHASE_DIR_ALONE', 'INVALID_TOKEN'];
// [name, envelope, host PHASE_NUMBER, phase the handler gets]
const HANDLERS = [
  ...HOST_PHASE_DROPS.map((code) => [`${code} gives the host phase`, { phaseDrop: code }, '07', '07']),
  ...HOST_PHASE_DROPS.map((code) => [`${code} without a host phase gives none`, { phaseDrop: code }, undefined, undefined]),
  ...NO_PHASE_DROPS.map((code) => [`${code} gives no phase`, { phaseDrop: code }, '07', undefined]),
  ['context gives its phase', { context: { phase: '02' } }, undefined, '02'],
  ['context wins over the host phase', { context: { phase: '02' } }, '07', '02'],
  ['no context gives the host phase', {}, '07', '07'],
  ['no context and no host phase gives none', {}, undefined, undefined],
  // The host's own value fails the same in-context token check ('07' above is the positive control).
  ['no context and a host phase outside the grammar gives none', {}, 'ab+cd', undefined],
  ['UNRESOLVED and a host phase outside the grammar gives none', { phaseDrop: 'UNRESOLVED' }, 'ab+cd', undefined],
];

describe('[4030] dispatch contract parity with the resolver', () => {
  test('[phaseDrop] dispatch table codes equal PHASE_DROP', () => {
    const codes = Object.keys(require('../gsd-core/bin/lib/loop-resolver.cjs').PHASE_DROP).sort();
    // sorted with duplicates kept: every code appears in exactly one row, hence maps to exactly one argument
    assert.deepStrictEqual(dispatchTable(dispatchMdOnce()).flatMap((x) => x.codes).sort(), codes);
    assert.deepStrictEqual([...HOST_PHASE_DROPS, ...NO_PHASE_DROPS].sort(), codes, 'HANDLERS has a row for every code');
  });

  test('[phase token] dispatch contract regex equals PHASE_TOKEN_RE.source', () => {
    assert.strictEqual(tokenCheckSource(dispatchMdOnce()), require('../gsd-core/bin/lib/loop-resolver.cjs').PHASE_TOKEN_RE.source);
  });
});

describe('[4030] positional-token extractor under a real bash, because the bind is shell code', { skip: bashSkip }, () => {
  const flag = fc.oneof(
    fc.integer({ min: 1, max: 9 }).map((n) => `--wave ${n}`),
    wide.map((n) => `--ws ${n}`),
    wide.map((n) => `--ws=${n}`),
    fc.constantFrom('--gaps-only', '--interactive', '--tdd', '--mvp', '--auto'),
    fc.integer({ min: 2, max: 5 }).map((n) => `--batch ${n}`),
    fc.constantFrom('--force-mvp-gate "needed now"', '--force-mvp-gate="5 rows"', "--force-mvp-gate 'skip 5 now'", "--force-mvp-gate='5 rows'"),
  );
  // One --batch per list: ARGS_BIND drops one size, as one command line carries one --batch.
  const flags = fc.array(flag, { maxLength: 3 }).filter((list) => list.filter((f) => f.startsWith('--batch')).length < 2);
  const ws = fc.constantFrom('', ' ', '\t', '  ');
  // The child's env comes from isolatedEnv (CONTRIBUTING.md, #4635); its HOME is a fixture directory.
  let isoHome;
  beforeEach(() => { isoHome = createTempDir('gsd-4030-extractor-'); });
  afterEach(() => cleanup(isoHome));
  const run = (gsdArgs) => bash(`${sites().ARGS_BIND.join('\n')}\nprintf %s "\${1}"`, isolatedEnv({ home: isoHome, override: { GSD_ARGS: gsdArgs } }));

  test('returns the phase for any flag tail', () => {
    fc.assert(fc.property(
      fc.oneof(numeric, prefixed), flags, flags, ws, ws,
      (tok, head, tail, lead, trail) => run(`${lead}${[...head, tok, ...tail].join(' ')}${trail}`) === tok,
    ), { numRuns: 25 }); // each example spawns a bash
    assert.strictEqual(run('--batch 3 05'), '05');
    assert.strictEqual(run('--force-mvp-gate "skip it" 05'), '05');
    assert.strictEqual(run("--force-mvp-gate 'skip it' 05"), '05');
    // a lone number after --batch still names the phase
    assert.strictEqual(run('--batch 2'), '2');
    // flag guard: flags only, or nothing, give the empty string
    assert.strictEqual(run(''), '');
    assert.strictEqual(run('--wave'), '');
    assert.strictEqual(run('--auto --tdd'), '');
    // the split never globs
    assert.strictEqual(run('* 5'), '*');
  });

  test('a lowercase phase id wins over the --batch size', () => {
    assert.strictEqual(run('--batch 3 setup'), 'setup');
  });
});

describe('[4030] dispatch contract and call-site binds under a real bash, because both are shell code', { skip: bashSkip }, () => {
  // Every point the CLI scopes to a phase.
  const PHASE_SCOPED_POINTS = [
    'discuss:pre', 'discuss:post',
    'plan:pre', 'plan:post',
    'execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post',
    'verify:pre', 'verify:post',
  ];
  // A child gets the developer's machine only through this helper (CONTRIBUTING.md, #4635): the fixture
  // home is its HOME and its GSD_HOME.
  const fxEnv = (fx) => isolatedEnv({ home: fx.home, override: { GSD_HOME: fx.home } });

  // A project with phase 05 and an overlay capability nobody ships, one step per phase-scoped point.
  // GLOBAL scope (under GSD_HOME) is trusted without a consent record (ADR-1244 / #1459).
  function thirdParty(t) {
    const home = createTempDir('loop-phase-3p-home-');
    t.after(() => cleanup(home));
    const capDir = path.join(home, '.gsd', 'capabilities', 'phase-probe');
    fs.mkdirSync(capDir, { recursive: true });
    fs.writeFileSync(path.join(capDir, 'capability.json'), JSON.stringify({
      id: 'phase-probe',
      title: 'Phase Probe',
      version: '1.0.0',
      role: 'feature',
      tier: 'full',
      description: 'Third-party capability declaring one step per phase-scoped point (#4030 fixture).',
      engines: { gsd: '>=1.7.0' },
      requires: [],
      runtimeCompat: { supported: ['claude', 'codex'], unsupported: [] },
      skills: [],
      agents: [],
      config: {},
      steps: PHASE_SCOPED_POINTS.map((point) => ({
        point,
        ref: { command: 'phase probe' },
        produces: [],
        consumes: [],
        onError: 'skip',
      })),
      contributions: [],
      gates: [],
    }), 'utf8');
    const project = createTempProject('loop-phase-3p-');
    t.after(() => cleanup(project));
    fs.mkdirSync(path.join(project, '.planning', 'phases', '05-widgets'), { recursive: true });
    return { home, project };
  }

  function render(fx, point, argv) {
    const r = runGsdTools(['loop', 'render-hooks', point, ...argv, '--raw'], fx.project, fxEnv(fx));
    assert.ok(r.success, `${point} ${argv.join(' ')}: ${r.error}`);
    let envelope;
    assert.doesNotThrow(() => { envelope = JSON.parse(r.output); }, `${point}: stdout is no JSON: ${r.output}`);
    assert.ok(Array.isArray(envelope?.activeHooks), `${point}: envelope shape: ${r.output}`);
    return envelope;
  }

  // The fixture's third-party step hook of an envelope; its absence fails here, not as a TypeError in runHandler.
  function probeOf(envelope, where) {
    const hook = envelope.activeHooks.find((h) => h.capId === 'phase-probe');
    assert.ok(hook, `${where}: the third-party step must be dispatched; got ${JSON.stringify(envelope.activeHooks)}`);
    return hook;
  }

  // Turn the tail of a render-hooks call line into argv, substituting a real token for the phase
  // variable and the fingerprint path.
  function callArgv(rest, tok = '05') {
    return (rest
      // the two-word expansion is `--phase "$V"` when V is set
      .replace(/\$\{(\w+):\+--phase\} \$\{\1:\+"\$\1"\}/g, '--phase "$$$1"')
      .replace(sites().WS_EXPANSION, '') // unset GSD_WS expands to nothing
      .replace(/\s+\d*>\S+/g, '') // a shell redirection is no argument
      .replace(/--after-fingerprint\s+"[^"]*"/, '--after-fingerprint .planning/phases/05-widgets')
      .replace(/"\$\{?\w+\}?"/g, `"${tok}"`)
      .match(/"[^"]*"|\S+/g) || []).map((a) => a.replace(/"/g, ''))
      .filter((a) => a !== '--raw');
  }

  const assertHandlers = (dispatchMd, label) => {
    for (const [name, envelope, phaseNumber, got] of HANDLERS) {
      assert.deepStrictEqual(runHandler(dispatchMd, envelope, PROBE_HOOK, phaseNumber), probeArgv(got), `${label}: ${name}`);
    }
  };

  // Run a site's own PHASE_NUMBER bind line in a fresh bash (each fence is its own shell)
  // with only what its fence supplies, and return the value it yields.
  function boundPhase(fx, file, bindLine, args = /execute-phase/.test(file) ? '02 --wave 2 --auto' : '02', callerLine = ':') {
    const initQuery = file.endsWith('verify-work.md') ? sites().VERIFY_WORK_INIT
      : `INIT=$(gsd_run query ${file.endsWith('plan-phase.md') ? 'init.plan-phase' : 'init.phase-op'} 02)`;
    return bash([
      `gsd_run() { node "${GSD_TOOLS}" "$@"; }`,
      // The Tester Image ships no jq: fall back to the subset stub, which knows the phase-bind filter.
      `command -v jq >/dev/null 2>&1 || jq() { node "${JQ_STUB}" "$@"; }`,
      `GSD_ARGS='${args}'`, 'PHASE_ARG=02', 'GSD_WS=""',
      bindLine.includes('$INIT') ? initQuery : ':',
      bindLine.includes('${1') ? sites().ARGS_BIND.join('\n') : ':',
      callerLine,
      bindLine.includes('${PHASE}') ? 'PHASE=02' : ':',
      bindLine,
      'printf %s "$PHASE_NUMBER"',
    ].join('\n'), fxEnv(fx), fx.project);
  }

  test('[unit] WS_EXPANSION expands GSD_WS to --ws=<name>, and to nothing when unset', () => {
    const sh = (override) => bash(`printf '%s' ${sites().WS_EXPANSION}`, isolatedEnv({ home: os.tmpdir(), override }));
    assert.strictEqual(sh({ GSD_WS: '--ws b' }), '--ws=b');
    assert.strictEqual(sh({ GSD_WS: 'a b' }), '--ws=b');
    assert.strictEqual(sh({}), '');
  });

  test('[handler] each envelope shape gives a ref.command handler its phase argument', () => {
    assertHandlers(dispatchMdOnce(), 'source contract');
  });

  test('[handler] every ref.command handler template forwards the host workstream', () => {
    for (const [envelope, phaseNumber, got] of [[{ context: { phase: '02' } }, undefined, ['--phase', '02']], [{}, '07', ['--phase', '07']], [{}, undefined, []]]) {
      const argv = runHandler(dispatchMdOnce(), envelope, PROBE_HOOK, phaseNumber, { GSD_WS: '--ws feat' });
      assert.deepStrictEqual(argv, ['phase', 'probe', ...got, '--ws=feat', '--raw']);
    }
  });

  test('[handler] the plan:pre handler fence derives its own workstream from the arguments', () => {
    const lines = splitLines(fs.readFileSync(path.join(ROOT, 'gsd-core/workflows/plan-phase/steps/plan-pre-dispatch.md'), 'utf8'));
    // lines stay untrimmed: an indented here-document terminator does not end the document
    const call = lines.findIndex((l) => l.trim().startsWith('gsd_run ${ref.command}'));
    assert.notStrictEqual(call, -1, 'plan-pre-dispatch.md lost the ref.command handler call');
    const fence = sites().fences(lines).find((f) => f.bash && f.from <= call && call < f.to);
    assert.ok(fence, 'the ref.command handler call sits in no bash fence');
    const filled = lines.slice(fence.from, call + 1).join('\n')
      .replace('$ARGUMENTS', '2 --ws feat').replace('${ref.command}', 'phase probe').replace('${context.phase}', '02');
    assert.deepStrictEqual(recordedArgv(filled), ['phase', 'probe', '--phase', '02', '--ws=feat', '--raw']);
  });

  test('[phase token] a token normalization would cut gives no context', (t) => {
    const envelope = render(thirdParty(t), 'plan:pre', ['--phase', '5abc']);
    assert.strictEqual(envelope.phaseDrop, 'INVALID_TOKEN');
    assert.strictEqual(envelope.context, undefined);
  });

  // #4030 breaking change: the old shape is the host phase; a rejected --phase now gives the handler none.
  test('[handler] a rejected --phase gives no phase where the base shape gave the host phase', () => {
    for (const phaseDrop of ['ESCAPES_ROOT', 'DIR_MISMATCH', 'INVALID_TOKEN']) {
      assert.deepStrictEqual(runHandler(dispatchMdOnce(), {}, PROBE_HOOK, '07'), probeArgv('07'), 'old shape');
      assert.deepStrictEqual(runHandler(dispatchMdOnce(), { phaseDrop }, PROBE_HOOK, '07'), probeArgv(undefined), phaseDrop);
    }
  });

  test('[unit] a failed bind passes no --phase at all', () => {
    const call = `gsd_run x ${sites().PHASE_EXPANSION('P')}`;
    assert.deepStrictEqual(recordedArgv(`P=\n${call}`), ['x']);
    assert.deepStrictEqual(recordedArgv(`P=05\n${call}`), ['x', '--phase', '05']);
  });

  test('[e2e] a render call whose phase variable is empty passes no --phase', () => {
    for (const [file, point] of sites().SITES) {
      const lines = splitLines(fs.readFileSync(path.join(ROOT, file), 'utf8'));
      for (const { m } of sites().callSites(lines, point)) {
        const name = sites().phaseVarOf(m[1]);
        const argv = recordedArgv(`${name}=\nGSD_WS=\nPHASE_DIR=x\ngsd_run${m[1]}`);
        assert.ok(!argv.some((a) => a.startsWith('--phase')), `${file} ${point}: ${argv.join(' ')}`);
      }
    }
  });

  test('[phaseDrop] an unresolved phase reaches the discuss:pre handler', (t) => {
    const fx = thirdParty(t);
    const envelope = render(fx, 'discuss:pre', ['--phase', '03']);
    assert.strictEqual(envelope.context, undefined);
    const hook = probeOf(envelope, 'discuss:pre --phase 03');
    assert.deepStrictEqual(runHandler(dispatchMdOnce(), envelope, hook, '03'), probeArgv('03'));
  });

  // These files run with no phase argument (a verify-work resume; an optional command argument), so each
  // fence takes the phase the agent fills into its placeholder line.
  test('[e2e] a run with no phase argument binds the phase of the caller', (t) => {
    const fx = thirdParty(t);
    fs.mkdirSync(path.join(fx.project, '.planning', 'phases', '02-beta'));
    const seen = [];
    for (const [file, point] of sites().SITES) {
      const lines = splitLines(fs.readFileSync(path.join(ROOT, file), 'utf8'));
      for (const { idx } of sites().callSites(lines, point)) {
        const b = sites().phaseVarBinding(lines, idx, 'PHASE_NUMBER');
        if (!lines[b.line]?.includes('$CALLER_PHASE')) continue;
        seen.push(`${file} :: ${point}`);
        const caller = sites().CALLER_PHASE_LINE.replace('{phase_number}', '02');
        const bound = boundPhase(fx, file, lines[b.line].trim(), '', caller);
        assert.strictEqual(bound, '02', `${file}:${b.line + 1}: no argument must bind the caller's phase`);
      }
    }
    assert.deepStrictEqual(seen, [
      'gsd-core/workflows/execute-phase/steps/verify-phase-goal.md :: execute:post',
      'gsd-core/workflows/execute-phase/steps/verify-phase-goal.md :: execute:post',
      'gsd-core/workflows/execute-phase/steps/verify-phase-goal.md :: verify:post',
      'gsd-core/workflows/secure-phase.md :: verify:post',
      'gsd-core/workflows/validate-phase.md :: verify:post',
    ], 'every call site that can run with no phase argument binds the phase of the caller');
  });

  // #4030 AC4: run each real call site's own arguments (not a hand-written --phase), so a site with a
  // wrong flag or variable fails here. Its phase variable is replaced by the token its own bind line yields.
  test('[e2e] each call site binds its phase var and its argv hands that phase to a third-party ref.command handler', (t) => {
    const fx = thirdParty(t);
    for (const n of ['01-alpha', '02-beta']) fs.mkdirSync(path.join(fx.project, '.planning', 'phases', n));
    const statePath = path.join(fx.project, '.planning', 'STATE.md');
    fs.writeFileSync(statePath, 'current_phase: 01\n');
    const stateBefore = fs.readFileSync(statePath);
    assert.deepStrictEqual([...new Set(sites().SITES.map(([, point]) => point))].sort(), [...PHASE_SCOPED_POINTS].sort(),
      'the call sites cover every phase-scoped point');
    for (const [file, point] of sites().SITES) {
      const lines = splitLines(fs.readFileSync(path.join(ROOT, file), 'utf8'));
      const calls = sites().callSites(lines, point); // idx: a wrapped call's first physical line
      assert.ok(calls.length > 0, `no ${point} call site in ${file}`);
      for (const { m, idx } of calls) {
        const where = `${file}:${idx + 1} ${point}`;
        // The fence structure of each site is the static check's (scanSiteFences); this test runs what
        // that scan accepts: the site's own bind line and its own argv.
        const phaseVar = sites().phaseVarOf(m[1]);
        assert.notStrictEqual(phaseVar, null, `${where}: --phase must take a quoted variable`);
        let tok = '02'; // a host-bound site (HOST_BOUND) takes the loop variable's value
        if (!sites().HOST_BOUND.has(`${file} :: ${point}`)) {
          const b = sites().phaseVarBinding(lines, idx, phaseVar);
          assert.notStrictEqual(b.line, -1, `${where}: ${phaseVar} is never assigned in a bash block before this call`);
          const bindLine = lines[b.line].trim();
          tok = boundPhase(fx, file, bindLine);
          assert.strictEqual(tok, '02', `${where}: the bind must yield the call's own phase, not STATE.current_phase`);
          // Flags BEFORE the phase: ARGS_BIND must skip them (and --wave's value) and bind the positional token.
          if (bindLine.includes('${1')) {
            assert.strictEqual(boundPhase(fx, file, bindLine, '--wave 3 --auto 02'), '02', `${where}: a leading flag leaked into the phase bind`);
          }
        }
        const envelope = render(fx, point, callArgv(m[1], tok));
        assert.deepStrictEqual(envelope.context, { phase: '02', phaseDir: '.planning/phases/02-beta' },
          `${where}: the call site's phase must reach the handler unchanged`);
        assert.deepStrictEqual(runHandler(dispatchMdOnce(), envelope, probeOf(envelope, where), tok), probeArgv('02'),
          `${where}: the handler must receive the call site's phase`);
        assert.deepStrictEqual(fs.readFileSync(statePath), stateBefore, 'STATE.md must stay byte-identical');
      }
    }
  });

  // #4030 AC8: the installer projects workflows and references per runtime. For Claude Code and Codex,
  // run each projected call site through the CLI with a third-party step registered, then build that
  // step's argv from the projected dispatch contract: the phase must land in the handler's argv.
  test('[projection] Claude Code and Codex: each projected call site\'s phase reaches a third-party ref.command handler argv', (t) => {
    setEnvForTest(t, { GSD_TEST_MODE: '1' });
    const { copyWithPathReplacement } = require('../bin/install.js');
    const fx = thirdParty(t);
    // The installer call below runs in-process and reads the runtime's settings.json.
    sandboxHome(t, fx.home);
    t.after(scrubConfigLocationEnv());
    for (const [runtime, prefix] of [['claude', '~/.claude/'], ['codex', '~/.codex/']]) {
      const dest = createTempDir(`loop-phase-proj-${runtime}-`);
      t.after(() => cleanup(dest));
      for (const sub of ['workflows', 'references']) {
        copyWithPathReplacement(path.join(ROOT, 'gsd-core', sub), path.join(dest, sub), prefix, runtime, false, false, dest);
      }
      const dispatchMd = fs.readFileSync(path.join(dest, 'references', 'loop-hook-dispatch.md'), 'utf8');
      // ref.skill / ref.agent dispatch is prose: pin that each branch still tells
      // the agent to pass the phase on, in the projected contract.
      const bullet = (start, end) => {
        assert.ok(dispatchMd.includes(start) && dispatchMd.includes(end), `${runtime}: dispatch contract lost "${start}" or "${end}"`);
        return dispatchMd.slice(dispatchMd.indexOf(start), dispatchMd.indexOf(end));
      };
      assert.ok(bullet('- `ref.skill` present', '- `ref.agent` present').includes('args="${context.phase}"'),
        `${runtime}: the ref.skill branch lost args="\${context.phase}"`);
      const agentBranch = bullet('- `ref.agent` present', '- `ref.command` present');
      assert.ok(agentBranch.includes('context.phase') && agentBranch.includes('context.phaseDir'),
        `${runtime}: the ref.agent branch lost context.phase/context.phaseDir`);
      for (const [file, point, expectedCount] of sites().SITES) {
        const projected = fs.readFileSync(path.join(dest, file.replace(/^gsd-core\//, '')), 'utf8');
        const { bare, withPhase } = sites().phaseSiteCounts(projected, point);
        assert.strictEqual(bare.length, expectedCount, `${runtime}: ${file} ${point} call site count changed`);
        assert.strictEqual(withPhase.length, expectedCount, `${runtime}: ${file} ${point} lost --phase`);
        for (const m of bare) {
          const envelope = render(fx, point, callArgv(m[1]));
          const hook = probeOf(envelope, `${runtime}: ${file} ${point}`);
          assert.deepStrictEqual(runHandler(dispatchMd, envelope, hook, undefined), probeArgv('05'),
            `${runtime}: ${file} ${point}: the handler must receive the call site's phase`);
        }
      }
      assertHandlers(dispatchMd, runtime);
      // Render to handler: an unresolved phase keeps the host's own PHASE_NUMBER.
      const unresolved = render(fx, 'plan:pre', ['--phase', '99']);
      assert.deepStrictEqual(runHandler(dispatchMd, unresolved, probeOf(unresolved, runtime), '07'), probeArgv('07'), runtime);
    }
    // A custom id outside the token grammar passes no phase; one inside it reaches the handler.
    fs.writeFileSync(path.join(fx.project, '.planning', 'config.json'), JSON.stringify({ phase_naming: 'custom' }));
    for (const [id, got] of [['ab+cd', undefined], ['ab-cd', 'ab-cd']]) {
      fs.mkdirSync(path.join(fx.project, '.planning', 'phases', id));
      const envelope = render(fx, 'plan:pre', ['--phase', id]);
      assert.deepStrictEqual(runHandler(dispatchMdOnce(), envelope, probeOf(envelope, id), id), probeArgv(got), `custom id ${id}`);
    }
  });
});

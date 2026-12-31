// allow-test-rule: source-text-is-the-product the workflow .md fences are the runtime instructions (#6925)
'use strict';

// #6925: the `loop render-hooks` calls passed no --ws, so hooks came from the active workstream's config instead
// of the named one. #7292: each fence is its own shell, so a call that expands GSD_WS in a fence that never set
// it still passes nothing. The whole shipped fence is run against a stub gsd_run, with GSD_WS unset.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup, TEST_ENV_BASE } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { makeProject, ok, startRun } = require('./helpers/quick-run-cli.cjs');
const { quickHookCallLines, runFence } = require('./helpers/quick-render-calls.cjs');

const ROOT = path.join(__dirname, '..');
// Workflows plus the shipped references they splice into their own fences.
const SCAN_DIRS = [path.join(ROOT, 'gsd-core', 'workflows'), path.join(ROOT, 'gsd-core', 'references')];
const posix = (p) => p.split(path.sep).join('/');

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

const markdownFiles = () => SCAN_DIRS.flatMap(walk).filter((f) => f.endsWith('.md'))
  // posix(): the file name is embedded in a shell word, where a Windows backslash would be an escape.
  .map((f) => ({ file: posix(path.relative(ROOT, f)), lines: fs.readFileSync(f, 'utf8').split(/\r?\n/) }));

// Shell assignment lines only: reference prose also names `gsd_run loop render-hooks <point>`.
// The assignment may follow `if !` (the step goes on after a failed call) or `[ -n "${NAME:-}" ] ||` (only when
// the value is not set yet).
// #7888: quick and quick-batch call the verb on its own line with `--run {run}`, and keep no shell value.
const CALL_LINE = /^\s*(?:(?:if ! |\[ -n "\$\{[A-Za-z_][A-Za-z0-9_]*:-\}" \] \|\| )?[A-Za-z_][A-Za-z0-9_]*=.*gsd_run loop render-hooks|gsd_run loop render-hooks \S+(?: --context \S+)? --run \{run\})/;
// Such a call passes no --ws: the run holds the workstream it was started with.
const carriesRun = (argv) => argv.includes('[--run][{run}]');
/** Every shell line that invokes `gsd_run loop render-hooks`, as { file, line }. */
function renderHookCalls() {
  return markdownFiles().flatMap(({ file, lines }) => lines
    .flatMap((text, i) => (CALL_LINE.test(text) ? [{ file, line: i + 1 }] : [])));
}

/**
 * The shell fences of one Markdown file that call `loop render-hooks`, as
 * { file, start, indent, body, callIndexes }: `start` is the 1-based line of the first body line, `indent` the
 * fence's own indent, `callIndexes` the positions of the call lines in `body`.
 */
function renderHookFences(file, lines) {
  const out = [];
  let open = null;
  lines.forEach((text, i) => {
    const fence = /^(\s*)(`{3,}|~{3,})\s*(\S*)/.exec(text);
    if (!fence) return;
    if (!open) {
      open = { at: i, indent: fence[1].length, mark: fence[2], lang: fence[3] };
    } else if (fence[2].startsWith(open.mark) && fence[3] === '') {
      const body = lines.slice(open.at + 1, i);
      const callIndexes = body.flatMap((l, n) => (/gsd_run loop render-hooks/.test(l) && !/^\s*#/.test(l) ? [n] : []));
      if (callIndexes.length && /^(bash|sh)$/.test(open.lang)) out.push({ file, start: open.at + 2, indent: open.indent, body, callIndexes });
      open = null;
    }
  });
  return out;
}

const renderHookBlocks = () => markdownFiles().flatMap(({ file, lines }) => renderHookFences(file, lines));

/**
 * The fence as the shell receives it: from its first line through its last render-hooks call, with open `if`s
 * closed, `$ARGUMENTS` substituted as the workflow loader does, and a marker line naming each call's file:line.
 */
function blockScript(block, args, dedent) {
  const out = [];
  let openIfs = 0;
  block.body.slice(0, block.callIndexes.at(-1) + 1).forEach((raw, n) => {
    const text = dedent ? raw.replace(new RegExp(`^ {0,${block.indent}}`), '') : raw;
    if (/^\s*if\s/.test(text) && !/\bfi\s*$/.test(text)) openIfs += 1;
    else if (/^\s*fi\b/.test(text)) openIfs -= 1;
    if (block.callIndexes.includes(n)) out.push(`GSD_TEST_SITE='${block.file}:${block.start + n}'`);
    out.push(text.split('$ARGUMENTS').join(args));
  });
  // `:` gives an `if` whose body was cut off a command: `then fi` does not parse.
  for (; openIfs > 0; openIfs -= 1) out.push(':', 'fi');
  return `${out.join('\n')}\n`;
}

/**
 * Run each block in its own bash shell under a stub gsd_run. Returns the argument vectors (`[a][b]` text) each
 * call site passed to `loop render-hooks`, keyed by file:line.
 */
function runBlocks(blocks, { args, preset, dedent = false }) {
  const dir = createTempDir('gsd-7292-');
  const outFile = posix(path.join(dir, 'calls.txt'));
  const got = new Map();
  try {
    const driver = [
      // #6533/#7888: an annotated block asks the run whether its hooks run; the stub says they do, with no mode.
      `gsd_run() { case "$1 $2" in "loop render-hooks") { printf '%s\\t' "$GSD_TEST_SITE"; printf '[%s]' "$@"; printf '\\n'; } >> "${outFile}" ;; "run get") case "$3" in annotated_hooks) echo true ;; quick_modes) echo none ;; esac ;; esac; }`,
    ];
    blocks.forEach((block, i) => {
      const blockFile = posix(path.join(dir, `block-${i}.sh`));
      fs.writeFileSync(blockFile, blockScript(block, args, dedent));
      driver.push(`( . "${blockFile}" )`);
    });
    driver.push('exit 0');
    const scriptFile = path.join(dir, 'driver.sh');
    fs.writeFileSync(scriptFile, `${driver.join('\n')}\n`);
    fs.writeFileSync(outFile, '');
    const env = { ...process.env, ...TEST_ENV_BASE };
    // Each of these would change which calls a block makes, or what they receive.
    for (const k of ['GSD_WS', 'GSD_WORKSTREAM', 'GSD_ARGS', 'TDD_MODE', 'PLAN_PRE_HOOKS_JSON', 'EXECUTE_POST_HOOKS_JSON']) delete env[k];
    // For the calls that pass the phase directory: the space splits the value if a call drops its quotes.
    env.PHASE_DIR = 'PHASE DIR';
    if (preset !== undefined) env.GSD_WS = preset;
    // bash, not sh: the blocks use `read -d`, `[[ ]]` and `$'\n'`, which dash does not have.
    const r = runHook(posix(scriptFile), [], { interpreter: 'bash', cwd: dir, env });
    assert.equal(r.exitCode, 0, r.stderr);
    for (const l of fs.readFileSync(outFile, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const [site, argv] = l.split('\t');
      got.set(site, [...(got.get(site) || []), argv]);
    }
  } finally {
    cleanup(dir);
  }
  return got;
}

/**
 * Judge every render-hooks invocation of the blocks against the expected workstream name (null: no --ws at all).
 * Returns one failure text per broken call, naming file:line.
 */
function judge(blocks, { expected, ...run }) {
  const got = runBlocks(blocks, run);
  const failures = [];
  for (const block of blocks) {
    for (const n of block.callIndexes) {
      const site = `${block.file}:${block.start + n}`;
      const seen = got.get(site) || [];
      if (!seen.length) failures.push(`${site} did not invoke loop render-hooks`);
      for (const argv of seen) {
        if (carriesRun(argv)) {
          if (argv.includes('--ws')) failures.push(`${site} passes --ws beside --run: ${argv}`);
          continue;
        }
        if (expected === null && argv.includes('--ws')) failures.push(`${site} passes --ws with no workstream: ${argv}`);
        if (expected !== null && !argv.includes(`[--ws=${expected}]`)) failures.push(`${site} omits --ws=${expected}: ${argv}`);
      }
    }
  }
  return failures;
}

const assertNoFailures = (failures) => assert.equal(failures.length, 0, `\n${failures.join('\n')}`);

// Files an agent Reads: the workflow loader substitutes `$ARGUMENTS` in the top-level workflows only, so these are
// the references and every file in a subfolder of workflows/.
const isReadFile = (file) => file.startsWith('gsd-core/references/') || /^gsd-core\/workflows\/[^/]+\//.test(file);
const SUBSTITUTION_NOTE = (line) => line.includes("parent command's original argument string") && line.includes('#4772');

/**
 * Of the render-hooks blocks of one Read file that parse `$ARGUMENTS`, the ones (as file:line) that do not say,
 * in the block or before the file's first fence, what to write in its place.
 */
function missingSubstitutionNote(file, lines) {
  const firstFence = lines.findIndex((l) => /^\s*(`{3,}|~{3,})/.test(l));
  if (lines.slice(0, firstFence).some(SUBSTITUTION_NOTE)) return [];
  return renderHookFences(file, lines)
    .filter((b) => b.body.some((l) => !/^\s*#/.test(l) && l.includes('$ARGUMENTS')) && !b.body.some(SUBSTITUTION_NOTE))
    .map((b) => `${b.file}:${b.start}`);
}

/**
 * Per file, in file order, the arguments each call passes to `loop render-hooks` besides --ws: the hook point and
 * the call's own flags. A new or changed call updates this table.
 */
const raw = (point) => [point, '--raw'];
const TDD = ['execute:post', '--active-cap', 'tdd'];
const AFTER_FINGERPRINT = ['verify:post', '--after-fingerprint', 'PHASE DIR', '--raw'];
// #6533: the annotated renders name the quick task; its id placeholder stands as written in these runs.
const quick = (point) => [point, '--context', 'quick', '--quick', '{quick_id}', '--quick-modes', 'none', '--raw'];
const legacy = (point, context) => [point, '--context', context, '--raw'];
const CALL_ARGUMENTS = {
  'gsd-core/references/autonomous-ui-design-contract.md': [raw('plan:pre')],
  'gsd-core/workflows/audit-milestone.md': [raw('verify:post')],
  'gsd-core/workflows/autonomous.md': [raw('execute:post'), AFTER_FINGERPRINT],
  'gsd-core/workflows/code-review/steps/reviewer-rules.md': [raw('execute:post')],
  'gsd-core/workflows/discuss-phase.md': [raw('discuss:pre'), raw('discuss:post')],
  'gsd-core/workflows/execute-phase.md': [raw('execute:post'), TDD, raw('execute:wave:pre'), raw('execute:wave:post')],
  'gsd-core/workflows/execute-phase/steps/pre-execute-gate-hooks.md': [raw('execute:pre')],
  'gsd-core/workflows/execute-phase/steps/tdd-gate-split-dispatch.md': [TDD],
  'gsd-core/workflows/execute-phase/steps/verify-phase-goal.md': [TDD, raw('execute:post'), raw('verify:post'), raw('execute:post')],
  'gsd-core/workflows/plan-phase.md': [raw('plan:pre'), raw('plan:pre'), raw('plan:pre'), raw('plan:pre'), raw('plan:post')],
  'gsd-core/workflows/quick-batch/steps/planner-wave.md': [legacy('plan:pre', 'quick-batch-legacy')],
  'gsd-core/workflows/quick.md': [
    quick('plan:pre'), legacy('plan:pre', 'quick-legacy'), quick('execute:post'), legacy('execute:post', 'quick-legacy'),
  ],
  'gsd-core/workflows/review.md': [raw('review:pre')],
  'gsd-core/workflows/secure-phase.md': [raw('verify:post')],
  'gsd-core/workflows/ship.md': [raw('ship:pre'), raw('ship:post')],
  'gsd-core/workflows/validate-phase.md': [raw('verify:post')],
  'gsd-core/workflows/verify-work.md': [raw('verify:pre'), AFTER_FINGERPRINT],
};

describe('#6925 loop render-hooks calls forward the named workstream', () => {
  const calls = renderHookCalls();

  test('the scan finds exactly the known call sites (a new call site updates this count and must forward --ws)', () => {
    assert.equal(calls.length, 34, `expected 34 render-hooks calls, saw ${calls.length}`);
    assert.ok(calls.some((c) => c.file === 'gsd-core/references/autonomous-ui-design-contract.md'), 'the references directory is scanned');
  });

  test('#7292: every call the scan finds belongs to a shell block that is run below', () => {
    const inBlocks = renderHookBlocks().flatMap((b) => b.callIndexes.map((n) => `${b.file}:${b.start + n}`));
    assert.deepEqual(inBlocks.sort(), calls.map((c) => `${c.file}:${c.line}`).sort());
  });

  test('#7888: a call with --run renders the hooks of the workstream the run was started with', (t) => {
    const project = makeProject(t, { config: {}, workstreams: ['B'] });
    fs.writeFileSync(path.join(project.planning, 'workstreams', 'B', 'config.json'), JSON.stringify({ workflow: { research: false } }));
    const run = startRun(project, 'quick', '--ws B fix it');
    const hooks = (...more) => ok(project, ['loop', 'render-hooks', 'plan:pre', ...more, '--raw'])
      .activeHooks.map((hook) => `${hook.capId}:${hook.kind}`);
    const named = hooks('--ws=B');
    assert.notDeepEqual(named, hooks(), 'the two configs must give different hooks, or the case proves nothing');
    assert.deepEqual(hooks('--run', run), named);
  });

  test('#7292: every block of a Read file that parses $ARGUMENTS says what to write there (#4772)', () => {
    const read = markdownFiles().filter(({ file, lines }) => isReadFile(file) && renderHookFences(file, lines).length);
    assert.ok(read.some(({ file }) => file.endsWith('execute-phase/steps/verify-phase-goal.md')), 'the step files are checked');
    assertNoFailures(read.flatMap(({ file, lines }) => missingSubstitutionNote(file, lines)));
  });

  test('a block of a Read file without the #4772 note is reported', () => {
    const fence = ['```bash', 'GSD_ARGS="$ARGUMENTS"', 'X=$(gsd_run loop render-hooks plan:pre --raw)', '```'];
    const note = "Write the parent command's original argument string in place of $ARGUMENTS (#4772).";
    assert.deepEqual(missingSubstitutionNote('made-up.md', fence), ['made-up.md:2']);
    assert.deepEqual(missingSubstitutionNote('made-up.md', [note, ...fence]), []);
    assert.deepEqual(missingSubstitutionNote('made-up.md', [...fence, note]), ['made-up.md:2']);
  });
});

describe('#7292 shipped blocks parse --ws before they render hooks', { skip: skipUnless('bash') }, () => {
  const blocks = renderHookBlocks();

  test('each call passes --ws once and keeps its hook point and flags in order', () => {
    const got = runBlocks(blocks, { args: '1 --ws B' });
    const passed = {};
    for (const block of blocks) {
      for (const n of block.callIndexes) {
        const site = `${block.file}:${block.start + n}`;
        const seen = got.get(site) || [];
        assert.ok(seen.length >= 1, `${site} did not invoke loop render-hooks`);
        const own = seen.map((argv) => {
          const all = [...argv.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]).slice(2);
          const run = carriesRun(argv);
          assert.equal(all.filter((a) => a.startsWith('--ws=')).length, run ? 0 : 1, `${site} must pass the workstream once: ${argv}`);
          return JSON.stringify(all.filter((a) => !a.startsWith('--ws=') && !(run && (a === '--run' || a === '{run}'))));
        });
        (passed[block.file] ||= []).push(...[...new Set(own)].map((a) => JSON.parse(a)));
      }
    }
    assert.deepEqual(passed, CALL_ARGUMENTS);
  });

  test('started with --ws B, every render-hooks call receives --ws=B', () => {
    assertNoFailures(judge(blocks, { args: '1 --ws B', expected: 'B' }));
  });

  test('started without --ws, no call gains a --ws argument', () => {
    assertNoFailures(judge(blocks, { args: '1', expected: null }));
  });

  test('a stale GSD_WS in the environment is re-assigned, so no call gains a --ws argument', () => {
    assertNoFailures(judge(blocks, { args: '1', preset: '--ws stale', expected: null }));
  });

  for (const args of ['1 --ws "B"', "1 --ws 'B'", '--ws B 1', '1 --auto --ws B']) {
    test(`every call receives --ws=B from the arguments ${args}`, () => {
      assertNoFailures(judge(blocks, { args, expected: 'B' }));
    });
  }

  test('a block that uses GSD_WS before it sets it is reported', () => {
    const made = renderHookFences('made-up.md', [
      '```bash',
      'PRE=$(gsd_run loop render-hooks plan:pre ${GSD_WS:+--ws=${GSD_WS##* }} --raw)',
      "IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true",
      '$ARGUMENTS',
      'GSD_ARGS_END',
      "GSD_WS=$(echo \" $GSD_ARGS\" | sed -nE 's/.* --ws +([A-Za-z0-9._-]+).*/--ws \\1/p' | head -1)",
      'POST=$(gsd_run loop render-hooks plan:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw)',
      '```',
    ]);
    const failures = judge(made, { args: '1 --ws B', expected: 'B' });
    assert.equal(failures.length, 1, failures.join('\n'));
    assert.ok(failures[0].startsWith('made-up.md:2 omits --ws=B'), failures[0]);
  });

  for (const dedent of [false, true]) {
    test(`a block indented in a list receives --ws=B ${dedent ? 'with its indent removed' : 'as written'}`, () => {
      const indented = blocks.filter((b) => b.indent > 0);
      assert.ok(indented.length > 0, 'the shipped files hold indented render-hooks blocks');
      assertNoFailures(judge(indented, { args: '1 --ws B', expected: 'B', dedent }));
    });
  }
});

// #6533: `quick-tasks-task-json` looks the task up in the workstream's quick directory, so its block is held to the
// same rule. #7888: it passes `--run`, and the run holds the workstream it was started with.
describe('#6533 the quick-tasks-task-json block names the workstream by its run', { skip: skipUnless('bash') }, () => {
  for (const [text, scope] of [['--ws B add a page', ['workstreams', 'B']], ['add a page', []]]) {
    test(`started with "${text}" the call passes the run and no --ws, for the task under ${scope.join('/') || 'the root'}`, (t) => {
      const project = makeProject(t, { workstreams: ['B'] });
      const run = startRun(project, 'quick', text);
      const init = ok(project, ['query', 'init.quick', '--run', run]);
      const call = quickHookCallLines().find((c) => c.text.includes('quick-tasks-task-json'));
      const r = runFence({ project, run }, call, { quickId: init.quick_id, gsdRun: `printf '%s\\n' "$@" > argv.txt; cat >/dev/null` });
      assert.equal(r.exitCode, 0, r.stderr);
      const argv = fs.readFileSync(path.join(project.root, 'argv.txt'), 'utf8').split(/\r?\n/).filter(Boolean);
      assert.equal(argv[0], 'quick-tasks-task-json');
      assert.deepEqual(argv.filter((a) => a.startsWith('--ws')), []);
      assert.equal(argv[argv.indexOf('--run') + 1], run);
      // The verb looks the task up in the quick directory of the run's workstream.
      const taskDir = String(ok(project, ['run', 'get', 'task_dir', '--run', run, '--raw']));
      assert.ok(taskDir.includes(['.planning', ...scope, 'quick', ''].join('/')), taskDir);
    });
  }
});

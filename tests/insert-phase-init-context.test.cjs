'use strict';

// #5961: the insert-phase init_context fence called `init.phase-op` with an unassigned `"${after_phase}"`, so the
// verb got an empty phase and reported the phase as not found. The fence is RUN here with `gsd_run` stubbed to record
// the argv it receives; the launcher preamble line is dropped because the stub stands in for it.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'insert-phase.md');

function stepFence(step, nth = 0) {
  const text = fs.readFileSync(WORKFLOW, 'utf-8');
  const open = text.indexOf(`<step name="${step}">`);
  const close = text.indexOf('</step>', open);
  assert.ok(open !== -1 && close > open, `insert-phase.md must have a ${step} step`);
  const lines = splitLines(text.slice(open, close));
  const hit = scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1)[nth];
  assert.ok(hit, 'the step carries a bash fence');
  return lines.slice(hit.openLineIdx + 1, hit.closeLineIdx).filter((l) => !l.startsWith('_GSD_SHIM_NAME=')).join('\n');
}

/**
 * Run one step's fence with `args` as the typed $ARGUMENTS and `gsd_run` stubbed. `argv` is what `verb` received (undefined
 * if it never ran); `fail` makes `verb` print an error and exit 1; `reached` tells whether the code after the fence ran.
 */
function runFence(step, verb, args, { nth = 0, fail = false, shell = 'bash' } = {}) {
  const dir = createTempDir('gsd-5583-');
  try {
    const log = path.join(dir, 'argv.log');
    // forward slashes: bash eats the backslashes of a Windows path typed into the control's `touch`
    const marker = path.join(dir, 'pwned').replaceAll('\\', '/');
    const fence = stepFence(step, nth).replace('$ARGUMENTS', () => args.replaceAll('MARKER', marker));
    const script = [
      `gsd_run() { if [ "$1" = query ] && [ "$2" = ${verb} ]; then shift 2; printf "%s\\n" "$@" > "$ARGV"; [ -z "$FAIL" ] || { echo '{"error":"${verb} failed"}'; return 1; }; echo '{"phase_number":"15.2.1"}'; return 0; fi; echo '{"roadmap_exists":true}'; }`,
      fence,
      ': > "$ARGV.next"',
    ].join('\n');
    const [flag, ...rest] = shell === 'zsh' ? ['-f', '-c', script] : ['-c', script];
    const res = runHook(flag, rest, { interpreter: shell, cwd: dir, env: isolatedEnv({ home: dir, override: { ARGV: log, FAIL: fail ? '1' : '' } }) });
    const raw = fs.existsSync(log) ? splitLines(fs.readFileSync(log, 'utf8')) : undefined;
    const argv = raw && raw.length && raw[raw.length - 1] === '' ? raw.slice(0, -1) : raw;
    return { res, argv, reached: fs.existsSync(`${log}.next`), marker, pwned: fs.existsSync(marker) };
  } finally {
    cleanup(dir);
  }
}

/** The argv `verb` received; the fence must exit 0 and call it. */
function verbArgv(step, verb, args, nth = 0) {
  const { res, argv } = runFence(step, verb, args, { nth });
  assert.equal(res.exitCode, 0, res.stderr);
  assert.ok(argv, `${verb} was called`);
  return argv;
}

const runInit = (args) => runFence('init_context', 'init.phase-op', args);
const runInsert = (args, fail = false) => runFence('insert_phase', 'phase.insert', args, { fail });
const phaseOpArgv = (args) => verbArgv('init_context', 'init.phase-op', args);
const insertArgv = (args) => verbArgv('insert_phase', 'phase.insert', args);

describe('#5583: the update_project_state fences read --ws the same way as the other two', () => {
  test('--ws=name, a tab and a space after --ws each reach the state verbs as --ws=name', () => {
    for (const ws of ['--ws=foo', '--ws\tfoo', '--ws foo']) {
      assert.equal(verbArgv('update_project_state', 'state.patch', `--insert 15.2 Fix it ${ws}`, 0)[0], '--ws=foo', ws);
      assert.equal(verbArgv('update_project_state', 'state.add-roadmap-evolution', `--insert 15.2 Fix it ${ws}`, 1)[0], '--ws=foo', ws);
    }
  });
});

describe('#6964: the insert-phase handoff names the workstream', () => {
  const PATCH_WITHOUT_WS = '{"Current Phase":"{decimal_phase}","Next recommended run":"/gsd:plan-phase {decimal_phase}"}';
  const patchArgv = (args) => verbArgv('update_project_state', 'state.patch', args);
  const nextRun = (json) => JSON.parse(json)['Next recommended run'];

  // The completion step's command line with GSD_WS filled in by bash. The model prints this line, no shell does, so
  // these rows pin the text of the line only.
  function printedCommand(gsdWs) {
    const line = splitLines(stepFence('completion')).find((l) => l.startsWith('`/gsd:plan-phase '));
    assert.ok(line, 'the completion text prints a plan-phase command');
    const res = runHook('-c', [`printf '%s' "${line.slice(1, -1)}"`], { interpreter: 'bash', env: { ...process.env, GSD_WS: gsdWs } });
    assert.equal(res.exitCode, 0, res.stderr);
    return res.stdout;
  }

  test('with --ws B the recorded next run carries --ws B and the state call still gets --ws=B', () => {
    for (const ws of ['--ws B', '--ws=B', '--ws "B"']) {
      const [flag, json] = patchArgv(`--insert 5 ${ws} x`);
      assert.equal(flag, '--ws=B', ws);
      assert.equal(nextRun(json), '/gsd:plan-phase {decimal_phase} --ws B', ws);
    }
  });

  test('the text of the Next Up line, with GSD_WS filled in, carries --ws B (not what a model prints)', () => {
    assert.equal(printedCommand('--ws B'), '/gsd:plan-phase {decimal_phase} --ws B');
  });

  test('without --ws the recorded value is unchanged and the text of the Next Up line adds no name', () => {
    assert.deepEqual(patchArgv('--insert 5 x'), [PATCH_WITHOUT_WS]);
    assert.equal(printedCommand('').trimEnd(), '/gsd:plan-phase {decimal_phase}');
  });

  test('a name with dots, dashes and underscores keeps the patch valid JSON', () => {
    assert.equal(nextRun(patchArgv('--insert 5 --ws a.b-c_1 x')[1]), '/gsd:plan-phase {decimal_phase} --ws a.b-c_1');
  });
});

describe('#5961: insert-phase init_context passes the typed after-phase to init.phase-op', () => {
  test('an integer after-phase reaches init.phase-op, not an empty string', () => {
    assert.deepEqual(phaseOpArgv('--insert 72 Fix critical auth bug'), ['72']);
  });

  test('a decimal after-phase reaches init.phase-op', () => {
    assert.deepEqual(phaseOpArgv('--insert 15.2 Tighten the gate'), ['15.2']);
  });

  test('--ws is forwarded as a flag and is not mistaken for the after-phase', () => {
    assert.deepEqual(phaseOpArgv('--insert --ws foo 72 Fix critical auth bug'), ['--ws=foo', '72']);
    assert.deepEqual(phaseOpArgv('--ws foo --insert 72 Fix it'), ['--ws=foo', '72']);
    assert.deepEqual(phaseOpArgv('72 --ws "foo" Fix it'), ['--ws=foo', '72']);
  });

  test('--ws=name and a tab after --ws read as --ws name, and the name stays out of the description', () => {
    for (const ws of ['--ws=foo', '--ws\tfoo', '--ws foo']) {
      assert.deepEqual(phaseOpArgv(`--insert ${ws} 72 Fix it`), ['--ws=foo', '72'], ws);
      assert.deepEqual(insertArgv(`--insert 15.2 Fix it ${ws}`), ['--ws=foo', '15.2', 'Fix it'], ws);
    }
  });

  test('a --ws whose value does not parse is refused before init.phase-op or phase.insert runs', () => {
    for (const args of ['--insert 72 Fix it --ws -x', '--insert 72 Fix it --ws $(touch MARKER)', '--insert 72 Fix it --ws', '--insert 72 --ws= Fix it']) {
      for (const run of [runInit, runInsert]) {
        const { res, argv, pwned } = run(args);
        assert.equal(res.exitCode, 1, args);
        assert.equal(argv, undefined, args);
        assert.equal(pwned, false, args);
      }
    }
  });

  test('a flag after the description does not change the after-phase', () => {
    assert.deepEqual(phaseOpArgv('--insert 72 Fix it --sibling'), ['72']);
  });

  test('a quoted after-phase loses its quotes, and a single-dash or leading flag is not taken for it', () => {
    assert.deepEqual(phaseOpArgv('--insert "72" Fix it'), ['72']);
    assert.deepEqual(phaseOpArgv("--insert '72' Fix it"), ['72']);
    assert.deepEqual(phaseOpArgv('--insert -x 72 Fix it'), ['72']);
  });

  test('with no after-phase typed the verb gets an empty value, never a flag', () => {
    assert.deepEqual(phaseOpArgv('--insert'), ['']);
  });

  test('$ARGUMENTS text that looks like a replacement pattern is passed through unchanged', () => {
    assert.deepEqual(insertArgv("--insert 72 Fix $& and $' it"), ['72', "Fix $& and $' it"]);
  });

  test('phase.insert receives the same after-phase and the description, from the same split', () => {
    assert.deepEqual(insertArgv('--insert 72 Fix critical auth bug'), ['72', 'Fix critical auth bug']);
    assert.deepEqual(insertArgv('--insert --ws foo 15.2 Tighten the gate'), ['--ws=foo', '15.2', 'Tighten the gate']);
    assert.deepEqual(insertArgv('--insert "72" Fix it'), ['72', 'Fix it']);
  });

  test('property: any numeric after-phase followed by a plain description is the value passed', () => {
    fc.assert(fc.property(
      fc.oneof(fc.integer({ min: 1, max: 999 }).map(String), fc.tuple(fc.integer({ min: 1, max: 99 }), fc.integer({ min: 1, max: 9 })).map(([a, b]) => `${a}.${b}`)),
      fc.array(fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,8}$/), { minLength: 1, maxLength: 4 }),
      fc.boolean(),
      (after, words, ws) => {
        const args = `--insert ${ws ? '--ws team1 ' : ''}${after} ${words.join(' ')}`;
        assert.deepEqual(phaseOpArgv(args), ws ? ['--ws=team1', after] : [after]);
        assert.deepEqual(insertArgv(args), [...(ws ? ['--ws=team1'] : []), after, words.join(' ')]);
      },
    ), { numRuns: 25 });
  });
});

describe('#5583: insert-phase forwards --sibling and refuses empty input', () => {
  test('--sibling reaches phase.insert in any position and is not part of the description', () => {
    for (const args of ['--insert 15.2 --sibling Fix it', '--insert 15.2 Fix it --sibling', '--sibling --insert 15.2 Fix it', '--insert 15.2 --sibling --sibling Fix it']) {
      assert.deepEqual(runInsert(args).argv, ['15.2', '--sibling', 'Fix it'], args);
    }
    assert.deepEqual(runInsert('--insert --ws foo 15.2 --sibling Fix it').argv, ['--ws=foo', '15.2', '--sibling', 'Fix it']);
    assert.deepEqual(runInsert('--insert 15.2 Fix it').argv, ['15.2', 'Fix it']);
  });

  test('property: --sibling at any position leaves the other words as the description', () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom('--sibling', 'alpha', 'Beta', 'x1'), { minLength: 1, maxLength: 6 }).filter((w) => w.some((x) => x !== '--sibling')),
      (words) => {
        const rest = words.filter((w) => w !== '--sibling').join(' ');
        const expected = words.includes('--sibling') ? ['15.2', '--sibling', rest] : ['15.2', rest];
        assert.deepEqual(runInsert(`--insert 15.2 ${words.join(' ')}`).argv, expected);
      },
    ), { seed: 5583, numRuns: 15, verbose: 1 });
  });

  test('a description with shell metacharacters, quotes or Unicode reaches phase.insert as one argument and runs nothing', () => {
    for (const desc of ['$(touch MARKER)', '`touch MARKER`', 'a; touch MARKER', 'say "hi" and \'there\'', 'Größe ✓ 日本語']) {
      const { argv, marker, pwned } = runInsert(`--insert 15.2 ${desc}`);
      assert.deepEqual(argv, ['15.2', desc.replaceAll('MARKER', marker)], desc);
      assert.equal(pwned, false, desc);
    }
  });

  test('an empty or whitespace-only after-phase or description is refused before phase.insert runs', () => {
    for (const args of ['--insert', '--insert 15.2', '--insert --sibling', '--insert 15.2    ', '--insert 15.2 --sibling   ']) {
      const { res, argv, reached } = runInsert(args);
      assert.equal(res.exitCode, 1, args);
      assert.equal(argv, undefined, args);
      assert.equal(reached, false, args);
    }
  });

  test('a successful phase.insert prints its result and the step continues', () => {
    const { res, reached } = runInsert('--insert 15.2 Fix it');
    assert.equal(res.exitCode, 0);
    assert.deepEqual(JSON.parse(res.stdout), { phase_number: '15.2.1' });
    assert.equal(reached, true);
  });

  test('a failed phase.insert stops the step and prints its result', () => {
    const { res, reached } = runInsert('--insert 15.2 Fix it', true);
    assert.equal(res.exitCode, 1);
    assert.deepEqual(JSON.parse(res.stderr), { error: 'phase.insert failed' });
    assert.equal(reached, false);
  });
});

// #6968: the Bash tool runs the user's shell, which is zsh on macOS, so each fence that splits the typed arguments runs
// in both. The zsh rows are reported as skipped where zsh is not installed; the bash rows always run.
const probe = runHook('--version', [], { interpreter: 'zsh' });
const NO_ZSH = !(probe.outcome === OUTCOME.EXITED && probe.exitCode === 0) && 'zsh is not installed';

const SPLIT_FENCES = [
  { step: 'init_context', verb: 'init.phase-op', nth: 0, expected: (ws, after) => [...ws, after] },
  { step: 'insert_phase', verb: 'phase.insert', nth: 0, expected: (ws, after, desc) => [...ws, after, desc] },
  { step: 'update_project_state', verb: 'state.add-roadmap-evolution', nth: 1, expected: (ws, after, desc) => [...ws, '--phase', '{decimal_phase}', '--action', 'inserted', '--after', after, '--note', desc, '--urgent'] },
];

/** Rows of [typed arguments, --ws flags, after-phase, description], as bash splits them. */
const SPLIT_ROWS = {
  'an after-phase and a description': [
    ['--insert 5 some description', [], '5', 'some description'],
    ['--insert 5 "some description"', [], '5', '"some description"'],
  ],
  'leading flags, a quoted after-phase and --ws before, between and after': [
    ['--ws B --insert -x "5" Fix it', ['--ws=B'], '5', 'Fix it'],
    ["--insert --ws B '5' Fix it", ['--ws=B'], '5', 'Fix it'],
    ['--insert "5" --ws B Fix it', ['--ws=B'], '5', 'Fix it'],
    ['--insert 5 Fix it --ws B', ['--ws=B'], '5', 'Fix it'],
  ],
  'globs, a tilde, $x, a backtick, a quote and a backslash stay literal': [
    ['--insert 5 * ? [a] ~ =ls $x `y "q a\\b', [], '5', '* ? [a] ~ =ls $x `y "q a\\b'],
  ],
  'a \\c or an escaped space before --ws in the description is not expanded': [
    ['--insert 5 fix a\\c here --ws B', ['--ws=B'], '5', 'fix a\\c here'],
    ['--insert 5 fix\\x20--ws prod', [], '5', 'fix\\x20--ws prod'],
  ],
  'several spaces and a tab between words': [
    ['  --insert   5\t some \t  description  here  ', [], '5', 'some description here'],
  ],
};

for (const shell of ['bash', 'zsh']) {
  describe(`#6968: insert-phase splits its arguments under ${shell}`, { skip: shell === 'zsh' && NO_ZSH }, () => {
    for (const { step, verb, nth, expected } of SPLIT_FENCES) {
      for (const [name, rows] of Object.entries(SPLIT_ROWS)) {
        test(`${step}: ${name}`, () => {
          for (const [args, ws, after, desc] of rows) {
            const { res, argv } = runFence(step, verb, args, { nth, shell });
            assert.equal(res.exitCode, 0, res.stderr);
            assert.deepEqual(argv, expected(ws, after, desc), args);
          }
        });
      }
    }

    test('insert_phase: only an after-phase, or nothing, is refused', () => {
      for (const args of ['--insert 5', '--insert', '']) {
        const { res, argv } = runFence('insert_phase', 'phase.insert', args, { shell });
        assert.equal(res.exitCode, 1, args);
        assert.match(res.stderr, /Both phase number and description required/, args);
        assert.equal(argv, undefined, args);
      }
    });
  });
}

test('#6968: property: bash and zsh give phase.insert the same arguments', { skip: NO_ZSH }, () => {
  const word = fc.constantFrom('alpha', '*', '?', '[a]', '~', '=ls', '$x', '"q', 'a\\b', '-x', '5');
  fc.assert(fc.property(fc.array(word, { minLength: 2, maxLength: 6 }), (words) => {
    const args = `--insert ${words.join(' ')}`;
    const [bash, zsh] = ['bash', 'zsh'].map((shell) => runFence('insert_phase', 'phase.insert', args, { shell }));
    assert.deepEqual([zsh.res.exitCode, zsh.argv], [bash.res.exitCode, bash.argv], args);
  }), { seed: 6968, numRuns: 20 });
});

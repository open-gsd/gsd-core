'use strict';

// #4777, #6218, #6684, #4863: the shipped lines that derive the phase or the milestone name from the typed text.
// The first block of tests runs the frozen forms under bash; the second runs the lines the workflows ship.
// Where a shell fence reads PHASE_ARG without one of these forms, rule R4 of lint-shipped-contract says so.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { CANONICAL_FORMS, NOTICE_FORMS, TEXT_FORM } = require('../scripts/lib/shipped-bindings.cjs');
const { QUICK_SPAWN_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { runHook } = require('./helpers/process-seam.cjs');

const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');

/** Indentation and runs of blanks do not decide whether two lines are the same text. */
function normalizeForParity(line) {
  return line.trim().replace(/\s+/g, ' ');
}

// bash availability is probed, never assumed: these tests execute the frozen forms, and on Windows,
// where this suite runs, the POSIX shell they need is not there.
const NO_BASH = (() => {
  if (process.platform === 'win32') return 'POSIX-only: these arms execute the frozen forms under bash';
  const probe = require('node:child_process').spawnSync('bash', ['-c', 'exit 0'], {
    encoding: 'utf8',
    timeout: QUICK_SPAWN_TIMEOUT_MS,
  });
  return !probe.error && probe.status === 0 ? false : 'bash is not available on this host';
})();

describe('#4777 review Minor — canonical forms against a quoted value', { skip: NO_BASH }, () => {
  // The `positional` form strips one quoted `--ws` token (#6218), matching the workstream parse every workflow
  // carries. The `phaseFlag` form still assumes an unquoted value (every argument-hint in the repo documents
  // that as primary), so a quoted `--phase` value reproduces the #4777 defect for that input shape; that is a
  // known limitation in CANONICAL_FORMS.
  const { execFileSync } = require('node:child_process');

  function runForm(form, argumentsValue) {
    const prelude = form === CANONICAL_FORMS.positional ? `${TEXT_FORM}\n` : '';
    const script = `GSD_ARGS='${argumentsValue.replace(/'/g, "'\\''")}'\n${prelude}${form}\necho -n "$PHASE_ARG"`;
    return execFileSync('bash', ['-c', script], { encoding: 'utf8', timeout: QUICK_SPAWN_TIMEOUT_MS });
  }

  test('positional: a double- or single-quoted --ws value is stripped like the bare one (#6218)', () => {
    for (const value of ['feature', '"feature"', "'feature'"]) {
      assert.equal(runForm(CANONICAL_FORMS.positional, `4 --ws ${value}`), '4', value);
      assert.equal(runForm(CANONICAL_FORMS.positional, `--ws ${value} 4 --auto`), '4', value);
    }
  });

  test('positional: a quoted --ws value holding a space is removed whole', () => {
    assert.equal(runForm(CANONICAL_FORMS.positional, '4 --ws "my team"'), '4');
    assert.equal(runForm(CANONICAL_FORMS.positional, "4 --ws 'my team' --auto"), '4');
  });

  test('phaseFlag: a quoted --phase value yields an empty PHASE_ARG, reproducing #4777 for this shape', () => {
    const result = runForm(CANONICAL_FORMS.phaseFlag, '--phase "4"');
    assert.equal(result, '', 'documents the current (wrong) output: phase_found would be false again');
  });

  test('phaseFlag: `--phase 4` and `--phase=4` both yield 4; a flag-looking value yields nothing (#4863)', () => {
    assert.equal(runForm(CANONICAL_FORMS.phaseFlag, '--phase 4 --codex'), '4');
    assert.equal(runForm(CANONICAL_FORMS.phaseFlag, '--codex --phase=4.1'), '4.1');
    assert.equal(runForm(CANONICAL_FORMS.phaseFlag, '--phase --codex'), '');
  });

  test('phaseFlag: exactly one `=` or a run of blanks separates the value; `--phase==4` and `--phase = 4` yield nothing', () => {
    assert.equal(runForm(CANONICAL_FORMS.phaseFlag, '--phase==4'), '');
    assert.equal(runForm(CANONICAL_FORMS.phaseFlag, '--phase = 4'), '');
    assert.equal(runForm(CANONICAL_FORMS.phaseFlag, '--phase =4'), '');
    assert.equal(runForm(CANONICAL_FORMS.phaseFlag, '--phase   4'), '4');
  });
});

describe('#4777 the workflows that lost their derivation line', () => {
  // Named individually so a future edit that drops one assignment fails on that file. Rule R4 reads
  // shell fences only, so the form of every line is checked here too.
  const regressed = [
    'secure-phase.md', 'validate-phase.md', 'ui-review.md',
    'eval-review.md', 'ship.md', 'extract-learnings.md', 'review.md',
  ];
  const canonical = new Set(Object.values(CANONICAL_FORMS).map(normalizeForParity));

  for (const rel of regressed) {
    test(`${rel} assigns PHASE_ARG in a canonical form`, () => {
      const assigned = fs.readFileSync(path.join(WORKFLOWS, rel), 'utf8').split(/\r?\n/)
        .map(normalizeForParity).filter((line) => line.startsWith('PHASE_ARG='));
      assert.ok(assigned.length > 0, `${rel}: no PHASE_ARG assignment`);
      assert.deepEqual(assigned.filter((line) => !canonical.has(line)), [], rel);
    });
  }
});

// #6684: the positional derivation joined every typed line into one argument (and broke on a stray quote).
// Each case executes the line a workflow actually ships, not the canonical constant, so a workflow that drifts
// from the canonical form fails here.
describe('#6684 a phase argument followed by more text still resolves', { skip: NO_BASH }, () => {
  const fc = require('fast-check');

  const PHASE_WORKFLOWS = [
    'verify-work.md', 'secure-phase.md', 'validate-phase.md', 'ui-review.md',
    'eval-review.md', 'extract-learnings.md', 'ship.md',
  ];
  const MILESTONE_WORKFLOW = 'new-milestone.md';

  /** The one shipped assignment line for `name` in a workflow. */
  function shippedLine(rel, name) {
    const lines = fs.readFileSync(path.join(WORKFLOWS, rel), 'utf8').split(/\r?\n/);
    const hits = lines.filter((l) => l.startsWith(`${name}=$(`));
    assert.equal(hits.length, 1, `${rel}: expected exactly one ${name}= line`);
    return hits[0];
  }

  /** Run `line` after `pre` (the typed-text line the workflows share) and print `$name`, or nothing when `name` is null. */
  function derive(line, name, typed, pre = TEXT_FORM) {
    const print = name ? `\nprintf '%s' "$${name}"` : '';
    const r = runHook('-c', [`${pre}\n${line}${print}`], {
      interpreter: 'bash',
      env: { ...process.env, GSD_ARGS: typed },
    });
    assert.equal(r.exitCode, 0, r.stderr);
    return { value: r.stdout, stdout: r.stdout, stderr: r.stderr };
  }

  const TYPED = [
    '6',
    '6\nnext step one',
    '6\nnext step one\nnext step two',
    '6 --ws foo\nmore',
    "6\ndon't stop",
  ];

  for (const rel of PHASE_WORKFLOWS) {
    test(`${rel}: the first token is the phase, with no error output`, () => {
      const line = shippedLine(rel, 'PHASE_ARG');
      const pre = shippedLine(rel, '_GSD_TXT');
      for (const typed of TYPED) {
        const { value, stderr } = derive(line, 'PHASE_ARG', typed, pre);
        assert.equal(value, '6', JSON.stringify(typed));
        assert.equal(stderr, '', JSON.stringify(typed));
      }
    });

    test(`${rel}: the lines are the canonical text and positional forms`, () => {
      assert.equal(normalizeForParity(shippedLine(rel, '_GSD_TXT')), normalizeForParity(TEXT_FORM));
      assert.equal(normalizeForParity(shippedLine(rel, 'PHASE_ARG')), normalizeForParity(CANONICAL_FORMS.positional));
    });
  }

  test('a --ws pair before the phase leaves the phase as the first token', () => {
    assert.equal(derive(CANONICAL_FORMS.positional, 'PHASE_ARG', '--ws foo 6\nmore').value, '6');
    assert.equal(derive(CANONICAL_FORMS.positional, 'PHASE_ARG', '--ws "my team"\n6').value, '6');
  });

  test('new-milestone keeps the first line whole and drops the lines after it', () => {
    const line = shippedLine(MILESTONE_WORKFLOW, 'MILESTONE_ARG');
    assert.equal(normalizeForParity(line), normalizeForParity(CANONICAL_FORMS.milestoneLine));
    for (const [typed, want] of [
      ['v1.1 Notifications', 'v1.1 Notifications'],
      ['v1.1 Notifications\nnext step one', 'v1.1 Notifications'],
      ["v1.1 Notifications --ws foo\ndon't stop", 'v1.1 Notifications'],
      // #7474: the flag leaves the name in every spelling the workstream line reads.
      ['--ws=foo v1.1 Notifications', 'v1.1 Notifications'],
      ['v1.1 Notifications --ws="foo"', 'v1.1 Notifications'],
      ["v1.1 Notifications --ws 'foo'", 'v1.1 Notifications'],
      ['"--ws=foo" v1.1 Notifications', 'v1.1 Notifications'],
      ['v1.1 Notifications "--ws" "foo"', 'v1.1 Notifications'],
      ['v1.1 Notifications "--ws foo"', 'v1.1 Notifications'],
      // Only a flag that starts a word goes, a quoted title stays balanced, and backslashes stay as typed.
      ['"Name --ws foo"', 'Name'],
      ["'Name --ws=foo'", 'Name'],
      ['v1.1 the--ws switch', 'v1.1 the--ws switch'],
      ['"Name" --ws foo', '"Name"'],
      ['v1.1 a\\cb --ws foo', 'v1.1 a\\cb'],
    ]) {
      const { value, stderr } = derive(line, 'MILESTONE_ARG', typed);
      assert.equal(value, want, JSON.stringify(typed));
      assert.equal(stderr, '', JSON.stringify(typed));
    }
  });

  test('each workflow prints the ignored-text notice for extra text and stays silent for a lone argument', () => {
    for (const [rel, notice] of [...PHASE_WORKFLOWS.map((r) => [r, 'phase']), [MILESTONE_WORKFLOW, 'milestone']]) {
      const text = fs.readFileSync(path.join(WORKFLOWS, rel), 'utf8');
      const noticeLine = text.split(/\r?\n/).find((l) => l.startsWith('if [ "$(') && l.includes('ignored.'));
      assert.ok(noticeLine, `${rel}: no notice line`);
      assert.equal(normalizeForParity(noticeLine), normalizeForParity(NOTICE_FORMS[notice]), rel);
      const lone = notice === 'phase' ? '6' : 'v1.1 Notifications';
      const pre = notice === 'phase' ? shippedLine(rel, '_GSD_TXT') : '';
      assert.equal(derive(noticeLine, null, lone, pre).stdout, '', `${rel}: lone argument`);
      assert.match(derive(noticeLine, null, `${lone}\nnext step one`, pre).stdout, /ignored\./, `${rel}: extra text`);
      assert.equal(derive(noticeLine, null, `${lone}\r\n`, pre).stdout, '', `${rel}: CRLF lone argument`);
    }
    assert.equal(derive(NOTICE_FORMS.phase, null, '6 --ws foo').stdout, '', 'a --ws pair is not extra text');
  });

  test('empty, whitespace-only and CRLF input derive cleanly', () => {
    assert.equal(derive(CANONICAL_FORMS.positional, 'PHASE_ARG', '').value, '');
    assert.equal(derive(CANONICAL_FORMS.positional, 'PHASE_ARG', '  \n ').value, '');
    assert.equal(derive(CANONICAL_FORMS.positional, 'PHASE_ARG', '6\r\nnext\r\n').value, '6');
  });

  test('property: the phase token survives any text on the lines after it', () => {
    const tail = fc.array(fc.constantFrom('a', 'Z', '7', ' ', '\t', '\r', "'", '"', '\\', '$', '`', '-', '.', '*'), { maxLength: 40 }).map((c) => c.join(''));
    fc.assert(
      fc.property(
        fc.stringMatching(/^[0-9][A-Za-z0-9._-]{0,8}$/),
        fc.array(tail, { maxLength: 4 }),
        (token, rest) => derive(CANONICAL_FORMS.positional, 'PHASE_ARG', [token, ...rest].join('\n')).value === token,
      ),
      { numRuns: 25 },
    );
  });
});

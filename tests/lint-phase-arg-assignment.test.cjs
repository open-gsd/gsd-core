'use strict';

// #4777: unit tests for the PHASE_ARG assignment lint.
//
// Every arm drives the rule against a synthetic workflows directory rather
// than the live corpus. A test that only asserted "the real tree is clean"
// would pass just as happily against a rule that can detect nothing — which
// is the exact failure this lint exists to close, since the defect it guards
// (a read with no assignment anywhere in the file) was invisible to every
// existing gate for six months.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CANONICAL_FORMS,
  NOTICE_FORMS,
  TEXT_FORM,
  EXEMPT,
  DEFAULT_ROOT,
  inspect,
  scan,
} = require('../scripts/lint-phase-arg-assignment.cjs');
const { cleanup } = require('./helpers.cjs');
const { QUICK_SPAWN_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { runHook } = require('./helpers/process-seam.cjs');

/** Write a synthetic workflows dir from `{ 'name.md': contents }`; returns its path. */
function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-4777-'));
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, contents);
  }
  return dir;
}

const bash = (...lines) => ['```bash', ...lines, '```', ''].join('\n');

describe('#4777 inspect', () => {
  test('a bash-block read with no assignment is unassigned', () => {
    const report = inspect(bash('INIT=$(gsd_run query init.phase-op "${PHASE_ARG}")'));
    assert.equal(report.reads, true);
    assert.deepEqual(report.assignments, []);
    assert.equal(report.hasProse, false);
  });

  test('a prose mention outside a bash block is not a read', () => {
    // "Phase ${PHASE_ARG} not found" in an error-message example is
    // documentation. Treating it as a consumption would make the rule fire on
    // files that never run the variable.
    const report = inspect('The workflow prints `Phase ${PHASE_ARG} not found.`\n');
    assert.equal(report.reads, false);
  });

  test('each canonical form is recognised and none is flagged as drift', () => {
    // milestoneLine assigns MILESTONE_ARG, which the lint does not read (tests below pin it).
    for (const form of Object.values(CANONICAL_FORMS).filter((f) => f.startsWith('PHASE_ARG='))) {
      const report = inspect(bash(form, 'INIT=$(q "${PHASE_ARG}")'));
      assert.deepEqual(report.nonCanonical, [], `flagged as drift: ${form}`);
      assert.equal(report.assignsBeforeRead, true);
    }
  });

  test('the phaseFlag form is the two-spelling one; the retired space-only variant is drift (#4863)', () => {
    assert.match(CANONICAL_FORMS.phaseFlag, /--phase\(=\|\[\[:space:\]\]\+\)/);
    const retired = 'PHASE_ARG=$(echo "$GSD_ARGS" | sed -nE \'s/.*--phase[[:space:]]+([A-Za-z0-9._-]+).*/\\1/p\')';
    const report = inspect(bash(retired, 'INIT=$(q "${PHASE_ARG}")'));
    assert.equal(report.nonCanonical.length, 1);
    const split = inspect(bash('PHASE_ARG=$(echo "$GSD_ARGS" | sed -nE \'s/.*--phase=([A-Za-z0-9._-]+).*/\\1/p\')', 'INIT=$(q "${PHASE_ARG}")'));
    assert.equal(split.nonCanonical.length, 1);
    // The earlier two-spelling form let `=` and blanks mix (`--phase==4`, `--phase = 4`): it is drift too.
    const mixed = 'PHASE_ARG=$(echo "$GSD_ARGS" | sed -nE \'s/.*--phase[=[:space:]]+([A-Za-z0-9][A-Za-z0-9._-]*).*/\\1/p\')';
    assert.equal(inspect(bash(mixed, 'INIT=$(q "${PHASE_ARG}")')).nonCanonical.length, 1);
    assert.deepEqual(inspect(bash(CANONICAL_FORMS.phaseFlag, 'INIT=$(q "${PHASE_ARG}")')).nonCanonical, []);
  });

  test('a hand-rolled pipeline is drift even though it assigns', () => {
    const report = inspect(bash('PHASE_ARG=$(echo "$ARGUMENTS" | cut -d" " -f1)', 'INIT=$(q "${PHASE_ARG}")'));
    assert.equal(report.nonCanonical.length, 1);
  });

  test('indentation does not decide the verdict', () => {
    const report = inspect(bash(`  ${CANONICAL_FORMS.firstPositional}`, 'INIT=$(q "${PHASE_ARG}")'));
    assert.deepEqual(report.nonCanonical, []);
  });

  test('a prose derivation step counts as saying where the value comes from', () => {
    const arrow = inspect(`- First positional token → \`PHASE_ARG\`\n\n${bash('INIT=$(q "${PHASE_ARG}")')}`);
    assert.equal(arrow.hasProse, true);
    const store = inspect(`- Phase number → store as \`$PHASE_ARG\`\n\n${bash('INIT=$(q "${PHASE_ARG}")')}`);
    assert.equal(store.hasProse, true);
  });

  test('an assignment after the first read does not count as assigned before it', () => {
    const report = inspect(bash('INIT=$(q "${PHASE_ARG}")', CANONICAL_FORMS.firstPositional));
    assert.equal(report.assignsBeforeRead, false);
  });
});

describe('#4777 scan', () => {
  let dir = null;
  const t = (files) => { dir = fixture(files); return scan(dir, new Map()); };

  test('reports the shipped defect: a read with no assignment', () => {
    // The literal shape of secure-phase.md / validate-phase.md before the fix.
    const result = t({ 'secure-phase.md': bash('INIT=$(gsd_run query init.phase-op "${PHASE_ARG}")') });
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].kind, 'unassigned');
    assert.equal(result.violations[0].file, 'secure-phase.md');
  });

  test('accepts a file carrying a canonical assignment before the read', () => {
    const result = t({ 'ok.md': bash(CANONICAL_FORMS.positional, 'INIT=$(q "${PHASE_ARG}")') });
    assert.deepEqual(result.violations, []);
    assert.equal(result.scanned, 1);
  });

  test('flags a late assignment separately from a missing one', () => {
    const result = t({ 'late.md': bash('INIT=$(q "${PHASE_ARG}")', CANONICAL_FORMS.positional) });
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].kind, 'late-assignment');
  });

  test('walks nested step directories', () => {
    const result = t({ 'steps/dispatch.md': bash('FIX_ARGS="${PHASE_ARG}"') });
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].file, 'steps/dispatch.md');
  });

  test('a file that neither reads nor assigns is not scanned', () => {
    const result = t({ 'unrelated.md': bash('echo hello') });
    assert.equal(result.scanned, 0);
    assert.deepEqual(result.violations, []);
  });

  test('an exemption suppresses the violation and is reported as used', () => {
    dir = fixture({ 'child.md': bash('INIT=$(q "${PHASE_ARG}")') });
    const result = scan(dir, new Map([['child.md', 'assigned by its parent']]));
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.staleExemptions, []);
  });

  test('an exemption for a file that no longer needs one is stale', () => {
    dir = fixture({ 'child.md': bash(CANONICAL_FORMS.firstPositional, 'INIT=$(q "${PHASE_ARG}")') });
    const result = scan(dir, new Map([['child.md', 'assigned by its parent']]));
    assert.deepEqual(result.violations, []);
    assert.equal(result.staleExemptions.length, 1);
  });

  test.afterEach(() => { if (dir) cleanup(dir); dir = null; });
});

// bash availability is probed, never assumed. These two arms are the only ones
// that *execute* a frozen form instead of matching its text, and the spawn named
// `/bin/bash` by absolute path — an ENOENT on Windows, where this suite runs but
// that path does not exist.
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
  // known limitation in CANONICAL_FORMS, and CANONICAL_FORMS does exact-text matching against the shipped
  // workflow files.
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

describe('#4777 the shipped tree', () => {
  test('every workflow that reads PHASE_ARG says where it comes from', () => {
    // The corpus assertion is deliberately LAST: it is meaningful only
    // because the arms above prove the rule can fail.
    const result = scan(DEFAULT_ROOT, EXEMPT);
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.staleExemptions, []);
  });

  test('the seven regressed workflows now derive the phase before using it', () => {
    // Named individually so a future edit that drops one assignment fails on
    // that file rather than on an aggregate count.
    const regressed = [
      'secure-phase.md', 'validate-phase.md', 'ui-review.md',
      'eval-review.md', 'ship.md', 'extract-learnings.md', 'review.md',
    ];
    for (const rel of regressed) {
      const report = inspect(fs.readFileSync(path.join(DEFAULT_ROOT, rel), 'utf8'));
      assert.equal(report.reads, true, `${rel}: expected a PHASE_ARG read`);
      assert.equal(report.assignments.length > 0, true, `${rel}: no PHASE_ARG assignment`);
      assert.deepEqual(report.nonCanonical, [], `${rel}: non-canonical assignment`);
      assert.equal(report.assignsBeforeRead, true, `${rel}: assigned after first use`);
    }
  });
});

// #6684: the positional derivation joined every typed line into one argument (and broke on a stray quote).
// Each case executes the line a workflow actually ships, not the canonical constant, so a workflow that drifts
// from the canonical form fails here and in the lint.
describe('#6684 a phase argument followed by more text still resolves', { skip: NO_BASH }, () => {
  const fc = require('fast-check');

  const PHASE_WORKFLOWS = [
    'verify-work.md', 'secure-phase.md', 'validate-phase.md', 'ui-review.md',
    'eval-review.md', 'extract-learnings.md', 'ship.md',
  ];
  const MILESTONE_WORKFLOW = 'new-milestone.md';

  /** The one shipped assignment line for `name` in a workflow. */
  function shippedLine(rel, name) {
    const lines = fs.readFileSync(path.join(DEFAULT_ROOT, rel), 'utf8').split(/\r?\n/);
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

  test('the lint rejects a workflow that goes back to the xargs derivation', () => {
    const text = fs.readFileSync(path.join(DEFAULT_ROOT, 'secure-phase.md'), 'utf8');
    const reverted = text.replace(shippedLine('secure-phase.md', 'PHASE_ARG'), OLD_XARGS_FORM);
    assert.equal(inspect(reverted).nonCanonical.length, 1);
    assert.equal(inspect(text).nonCanonical.length, 0);
  });

  test('each workflow prints the ignored-text notice for extra text and stays silent for a lone argument', () => {
    for (const [rel, notice] of [...PHASE_WORKFLOWS.map((r) => [r, 'phase']), [MILESTONE_WORKFLOW, 'milestone']]) {
      const text = fs.readFileSync(path.join(DEFAULT_ROOT, rel), 'utf8');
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

const OLD_XARGS_FORM = 'PHASE_ARG=$(echo "$GSD_ARGS" | sed -E \'s/--ws[[:space:]]+("[^"]*"|\'\\\'\'[^\'\\\'\']*\'\\\'\'|[A-Za-z0-9._-]+)//g\' | xargs)';
function normalizeForParity(line) {
  return line.trim().replace(/\s+/g, ' ');
}


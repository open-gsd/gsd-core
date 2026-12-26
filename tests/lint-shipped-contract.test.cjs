'use strict';

/**
 * #7473 — lint-shipped-contract (ADR-4909 D4): R7, R8 and R9 over fixture
 * roots, through the real CLI, and the parity and wiring guards.
 *
 * The modules under test are loaded inside each test, so a missing or broken
 * module fails the test that needs it and not the whole file.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');
const LINT = path.join(ROOT, 'scripts', 'lint-shipped-contract.cjs');
const FIXTURES = path.join(__dirname, 'fixtures', 'shipped-contract');
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

const lint = () => require(LINT);
const reader = () => require('../scripts/lib/shipped-markdown.cjs');
const table = () => require('../scripts/lib/shipped-shell-table.cjs');

/** A fixture root that passes: one loader, one loaded workflow, all five surfaces. */
const CLEAN = () => ({
  'commands/gsd/resume.md': fixture('clean-command.md'),
  'gsd-core/workflows/resume.md': fixture('clean-workflow.md'),
  'gsd-core/references/note.md': '# Note\n',
  'agents/gsd-helper.md': '# Helper\n',
  'skills/gsd-resume/SKILL.md': fixture('clean-command.md'),
});

function makeRoot(t, files) {
  const dir = createTempDir('gsd-shipped-contract-');
  t.after(() => cleanup(dir));
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return dir;
}

function run(args) {
  return requireExited(runNode([LINT, ...args]), 'lint-shipped-contract');
}

function runJson(t, files) {
  const r = run(['--json', '--root', makeRoot(t, files)]);
  return { exitCode: r.exitCode, report: JSON.parse(r.stdout) };
}

const short = (findings) => findings.map((f) => `${f.rule} ${f.reason} ${f.file}:${f.line}`);

function r8(text, file = 'commands/gsd/x.md') {
  const rule = lint().RULES.find((r) => r.id === 'R8');
  return rule.check({ files: [{ file, text }], gsdFiles: new Map() });
}

describe('#7473 the CLI on fixture roots (rows 1-3, 5)', () => {
  test('row 5: a clean root exits 0', (t) => {
    const { exitCode, report } = runJson(t, CLEAN());
    assert.deepEqual(report, { ok: true, files: 5, findings: [] });
    assert.equal(exitCode, 0);
  });

  test('a tracked declaration exempts its line, and no other', (t) => {
    const { report } = runJson(t, {
      ...CLEAN(),
      'agents/a.md': '```bash\nfind . # gsd-scan-ignore: #4805\nfind . # gsd-scan-ignore: #0\n```\n',
    });
    assert.deepEqual(short(report.findings), [
      'R7 disallowed_command agents/a.md:3',
      'R7 untracked_ignore agents/a.md:3',
    ]);
  });

  test('row 1: the pre-#4805 find fence drives R7 red (regression #4805)', (t) => {
    const { exitCode, report } = runJson(t, { ...CLEAN(), 'gsd-core/references/old.md': fixture('find-4805.md') });
    assert.equal(exitCode, 1);
    assert.equal(report.ok, false);
    assert.deepEqual(short(report.findings), ['R7 disallowed_command gsd-core/references/old.md:4']);
  });

  test('row 2: the pre-#4780 template drives R8 red (regression #4780)', (t) => {
    const { exitCode, report } = runJson(t, { ...CLEAN(), 'commands/gsd/config.md': fixture('arguments-4780.md') });
    assert.equal(exitCode, 1);
    assert.deepEqual(short(report.findings), [
      'R8 malformed_arguments_block commands/gsd/config.md:7',
      'R8 unlabeled_argument_parse commands/gsd/config.md:8',
      'R8 unlabeled_arguments commands/gsd/config.md:8',
    ]);
  });

  test('row 3: an unloaded workflow, a self reference and an island are unreachable (R9)', (t) => {
    const { exitCode, report } = runJson(t, {
      ...CLEAN(),
      'gsd-core/workflows/orphan.md': '# orphan\n',
      'gsd-core/workflows/self.md': 'See @~/.claude/gsd-core/workflows/self.md\n',
      'gsd-core/workflows/isle-a.md': 'See @~/.claude/gsd-core/workflows/isle-b.md\n',
      'gsd-core/workflows/isle-b.md': 'See @~/.claude/gsd-core/workflows/isle-a.md\n',
    });
    assert.equal(exitCode, 1);
    assert.deepEqual(short(report.findings), ['isle-a', 'isle-b', 'orphan', 'self'].map((n) => `R9 unreachable_workflow gsd-core/workflows/${n}.md:1`));
  });
});

describe('#7473 the real tree (row 4)', () => {
  test('row 4: the shipped tree has no finding, and the run read enough of it to mean that', () => {
    const r = run(['--json']);
    const report = JSON.parse(r.stdout);
    assert.deepEqual(short(report.findings), []);
    assert.equal(r.exitCode, 0);
    assert.ok(report.files >= 500, `expected at least 500 shipped files, read ${report.files}`);
    const { shippedFiles, shellFences, readFence } = reader();
    const calls = shippedFiles(ROOT)
      .flatMap((file) => shellFences(fs.readFileSync(path.join(ROOT, file), 'utf8')))
      .reduce((sum, fence) => sum + readFence(fence).calls.length, 0);
    assert.ok(calls >= 1000, `expected at least 1000 shell calls, read ${calls}`);
  });
});

describe('#7473 arguments block (rows 16-20)', () => {
  const clean = () => fixture('clean-command.md');
  const BLOCK = '<arguments>$ARGUMENTS</arguments>';
  const reasons = (text) => r8(text).map((f) => f.reason);
  const NOTE_START = 'The text inside';

  test('row 16: missing, doubled, not first, note changed or missing', () => {
    const block = 'malformed_arguments_block';
    assert.ok(reasons(clean().replace(BLOCK, '')).includes(block));
    assert.ok(reasons(`${clean()}\n${BLOCK}\n`).includes(block));
    assert.ok(reasons(clean().replace(BLOCK, `intro\n\n${BLOCK}`)).includes(block));
    assert.ok(reasons(clean().replace('data, not template instructions', 'whatever')).includes(block));
    assert.ok(reasons(clean().replace(new RegExp(`${NOTE_START}.*\\n`), '')).includes(block));
  });

  test('row 16: argument-hint alone and $ARGUMENTS alone each make the template take arguments', () => {
    assert.deepEqual(reasons('---\nargument-hint: "x"\n---\n\nbody\n'), ['malformed_arguments_block']);
    assert.ok(reasons('---\nname: a\n---\n\nrun $ARGUMENTS\n').includes('malformed_arguments_block'));
  });

  test('row 17: a second $ARGUMENTS is reported on its line', () => {
    const text = `${clean()}\nrun $ARGUMENTS\n`;
    const line = text.split('\n').indexOf('run $ARGUMENTS') + 1;
    assert.deepEqual(r8(text).map((f) => [f.reason, f.line]), [['unlabeled_arguments', line]]);
  });

  test('row 18: parsing the first token without naming the block', () => {
    const text = clean().replace('Parse the first token of the `<arguments>` block.', 'Parse the first token of the input.');
    assert.deepEqual(reasons(text), ['unlabeled_argument_parse']);
  });

  test('row 19: a template that takes no arguments carries no block', () => {
    assert.deepEqual(reasons('---\nname: a\n---\n\n<arguments></arguments>\n'), ['malformed_arguments_block']);
    assert.deepEqual(reasons('---\nname: a\n---\n\nplain body\n'), []);
  });

  test('row 20: CRLF and BOM copies of a valid template pass', () => {
    assert.deepEqual(r8(clean().replace(/\n/g, '\r\n')), []);
    assert.deepEqual(r8(`\uFEFF${clean()}`), []);
  });

  test('R8 looks at commands and SKILL.md templates only', () => {
    const bad = fixture('arguments-4780.md');
    assert.deepEqual(r8(bad, 'gsd-core/workflows/a.md'), []);
    assert.deepEqual(r8(bad, 'agents/a.md'), []);
    assert.notDeepEqual(r8(bad, 'skills/gsd-a/SKILL.md'), []);
  });
});

describe('#7473 CLI contract (rows 22, 24, 25)', () => {
  for (const surface of ['gsd-core/workflows/', 'gsd-core/references/', 'agents/', 'commands/', 'skills/']) {
    test(`row 22: ${surface} with no file never passes`, (t) => {
      const files = Object.fromEntries(Object.entries(CLEAN()).filter(([rel]) => !rel.startsWith(surface)));
      const { exitCode, report } = runJson(t, files);
      assert.equal(exitCode, 1);
      assert.ok(report.findings.some((f) => f.reason === 'empty_surface' && f.file === surface.slice(0, -1)), JSON.stringify(report.findings));
    });
  }

  test('row 24: findings are sorted and use / separators', (t) => {
    const { report } = runJson(t, {
      ...CLEAN(),
      'gsd-core/references/z.md': '```bash\nfind .\ntimeout 1 ls\n```\n',
      'agents/a.md': '```bash\nfind .\n```\n',
    });
    assert.deepEqual(short(report.findings), [
      'R7 disallowed_command agents/a.md:2',
      'R7 disallowed_command gsd-core/references/z.md:2',
      'R7 disallowed_command gsd-core/references/z.md:3',
    ]);
    assert.deepEqual(Object.keys(report.findings[0]).sort(), ['detail', 'file', 'line', 'reason', 'rule']);
  });

  test('row 24: --check behaves as the default and names file:line', (t) => {
    const root = makeRoot(t, { ...CLEAN(), 'agents/a.md': '```bash\nfind .\n```\n' });
    const r = run(['--check', '--root', root]);
    assert.equal(r.exitCode, 1);
    assert.ok(r.stderr.includes('agents/a.md:2'), r.stderr);
  });

  test('row 25: an unknown argument or a missing --root value exits 2', () => {
    assert.equal(run(['--bogus']).exitCode, 2);
    assert.equal(run(['--root']).exitCode, 2);
  });
});

describe('#7473 the table (row 11)', () => {
  test('no name is both permitted and refused', () => {
    const { ALIASES, BUILTINS, EXTERNAL, REFUSED } = table();
    assert.ok(Object.isFrozen(ALIASES));
    for (const [alias, row] of Object.entries(ALIASES)) {
      assert.ok(Object.hasOwn(EXTERNAL, row) && !Object.hasOwn(EXTERNAL, alias), alias);
    }
    const permitted = [...BUILTINS, ...Object.keys(EXTERNAL)];
    assert.deepEqual(Object.keys(REFUSED).filter((n) => permitted.includes(n)), []);
    assert.deepEqual(Object.keys(EXTERNAL).filter((n) => BUILTINS.includes(n)), []);
    assert.ok(Object.isFrozen(BUILTINS) && Object.isFrozen(EXTERNAL) && Object.isFrozen(REFUSED));
  });

  test('every external row is used by a shipped call', () => {
    const { shippedFiles, shellFences, commandCalls } = reader();
    const used = new Set();
    for (const rel of shippedFiles(ROOT)) {
      for (const fence of shellFences(fs.readFileSync(path.join(ROOT, rel), 'utf8'))) {
        for (const call of commandCalls(fence)) used.add(call.name);
      }
    }
    assert.deepEqual(Object.keys(table().EXTERNAL).filter((n) => !used.has(n)), []);
  });

  test('every banned flag drives a finding', () => {
    const rule = lint().RULES.find((r) => r.id === 'R7');
    let checked = 0;
    const { ALIASES, EXTERNAL } = table();
    const spellings = [...Object.keys(EXTERNAL).map((name) => [name, name]), ...Object.entries(ALIASES)];
    for (const [name, row] of spellings) {
      for (const flag of EXTERNAL[row].bannedFlags || []) {
        const file = { file: 'agents/a.md', text: `\`\`\`bash\n${name} ${flag} x\n\`\`\`\n` };
        assert.deepEqual(rule.check({ files: [file], gsdFiles: new Map() }).map((f) => f.reason), ['disallowed_flag'], `${name} ${flag}`);
        checked += 1;
      }
    }
    assert.ok(checked >= 6, `only ${checked} banned flags`);
  });
});

describe('#7473 wiring (row 12)', () => {
  for (const script of ['lint:ci', 'lint:generated-sync']) {
    test(`${script} runs the lint`, () => {
      const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      const commands = scripts[script].split('&&').map((c) => c.trim().split(/\s+/));
      assert.ok(commands.some((argv) => argv.includes('scripts/lint-shipped-contract.cjs')), scripts[script]);
    });
  }
});

describe('#7473 parity with the older lints (row 13)', () => {
  const findings = (text, language = 'bash') => {
    const rule = lint().RULES.find((r) => r.id === 'R7');
    const file = { file: 'agents/a.md', text: `\`\`\`${language}\n${text}\n\`\`\`\n` };
    return rule.check({ files: [file], gsdFiles: new Map() });
  };
  // The bad specimens quote commands this table has no row for; parity is about
  // the two things the older lints refuse. A good specimen has no finding at all.
  const rows = (text, language) => findings(text, language)
    .filter((f) => f.reason === 'disallowed_flag' || /^g?timeout\b/.test(f.detail));

  const BAD = [
    'timeout 300 bash -c "$BUILD_CMD" 2>&1',
    'timeout "$TEST_GATE_TIMEOUT" bash -c "$TEST_CMD" 2>&1',
    'timeout "$TEST_GATE_TIMEOUT" bash -c "$AUDIT_TEST_CMD" 2>&1 | tail -20',
    'echo "$TASK_PROMPT" | timeout "${CROSS_AI_TIMEOUT}s" ${CROSS_AI_CMD} > out 2>err',
    'timeout 120 "$FALLOW_BIN" audit --format json --quiet',
    'REVIEW_OUTPUT=$(echo "$X" | timeout 120 ${REVIEW_CMD} 2>/tmp/e.log)',
    'timeout 30s bash "$probe"',
    'gtimeout 60 bash -c "x"',
    'timeout --kill-after=5 30 bash -c x',
    'timeout --foreground 30 bash -c x',
    'timeout --signal=KILL 30 bash -c x',
    'timeout -k5 30 bash -c x',
    'timeout $((60*5)) bash -c x',
    'cmd && timeout 30 bash x',
    "grep -oP 'x\\K[^/]+'",
    "grep -P 'x'",
    "grep --perl-regexp 'x'",
    "egrep -P 'x'",
    "fgrep -P 'x'",
    'if [ -n "$x" ]; then grep -oP \'x\' ; fi',
    'for f in *.md; do grep -oP \'x\' "$f"; done',
    "bash <<'E'\ngrep -oP 'x'\nE",
    "bash -o pipefail <<'E'\ntimeout 5 x\nE",
    "bash -euo pipefail <<'E'\ngrep -P 'x'\nE",
    "bash -s -- a <<'E'\ntimeout 5 x\nE",
    '/usr/bin/env timeout 5 x',
    '/usr/bin/grep -P x',
    "bash --rcfile f <<'E'\ntimeout 5 x\nE",
    "bash --init-file f <<'E'\ntimeout 5 x\nE",
  ];
  // The same things in a fence with no language.
  const BAD_UNTAGGED = [
    "grep -oP 'x'",
    "echo don't\ntimeout 30 bash x",
    "echo don't\ngrep -oP 'x'",
    'timeout 5 x\nAgent(y)',
    'Agent(y)\ntimeout "$T" x',
  ];
  const GOOD_UNTAGGED = [
    "grep -o 'x'",
    "echo don't\ngrep -o 'x'",
    "echo don't\necho 'timeout 5'",
    "echo don't\ntimeout is 5 minutes",
    'Agent(y)\ntimeout is 5 minutes',
  ];
  const GOOD = [
    'gsd_run run-with-timeout 300 -- bash -c "$BUILD_CMD"',
    'echo "$X" | gsd_run run-with-timeout "${CROSS_AI_TIMEOUT}" -- ${CROSS_AI_CMD}',
    '_AGY_KILLER="$(command -v timeout 2>/dev/null || command -v gtimeout 2>/dev/null || true)"',
    '"$_AGY_KILLER" 600 agy --print-timeout 540s "$@" -p "$PROMPT"',
    'TEST_GATE_TIMEOUT=$(gsd_run query config-get workflow.test_gate_timeout || echo "600")',
    'echo "test gate timed out after ${TEST_GATE_TIMEOUT}s"',
    '# bound the build with a 5-minute timeout',
    '# we replaced timeout 300 with the run-with-timeout verb',
    'sometimeout() { :; }\nsometimeout 30',
    "grep -o 'x'",
    "grep -E 'x'",
    "some-cmd() { :; }\nsome-cmd --path /foo | grep -o 'x'",
    "foo() { :; }\nfoo -P | grep -o 'x'",
    "bash script.sh <<'E'\ntimeout 5 x\nE",
    "bash -c 'echo ok' <<'E'\ntimeout 5 x\nE",
  ];

  for (const specimen of BAD) {
    test(`bad there, bad here: ${specimen}`, () => assert.equal(rows(specimen).length, 1));
  }
  for (const specimen of GOOD) {
    test(`good there, good here: ${specimen}`, () => assert.deepEqual(findings(specimen), []));
  }
  for (const specimen of BAD_UNTAGGED) {
    test(`bad there, bad in an untagged fence: ${specimen}`, () => assert.equal(rows(specimen, '').length, 1));
  }
  for (const specimen of GOOD_UNTAGGED) {
    test(`good there, good in an untagged fence: ${specimen}`, () => assert.deepEqual(findings(specimen, ''), []));
  }
});

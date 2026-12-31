'use strict';

/**
 * #7473 / #7474 — lint-shipped-contract (ADR-4909 D4): R4, R7, R8 and R9 over
 * fixture roots, through the real CLI, and the parity and wiring guards.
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
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { span, runBash } = require('./helpers/doc-bash-span.cjs');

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
  test('lint:generated-sync runs the lint', () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const commands = scripts['lint:generated-sync'].split('&&').map((c) => c.trim().split(/\s+/));
    assert.ok(commands.some((argv) => argv.includes('scripts/lint-shipped-contract.cjs')), scripts['lint:generated-sync']);
  });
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
    // Heredoc text is judged whether or not the child shell reads it as a script.
    "bash script.sh <<'E'\ntimeout 5 x\nE",
    "bash -c 'echo ok' <<'E'\ntimeout 5 x\nE",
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

// ── #7474: R4, every shell variable a shipped text reads is bound ────────────

const bindings = () => require('../scripts/lib/shipped-bindings.cjs');
const fence = (body, language = 'bash') => `\`\`\`${language}\n${body}\n\`\`\`\n`;

/** R4 findings over `files` (`{ path: text }`), as `file:line NAME`. */
function r4(files) {
  const rule = lint().RULES.find((r) => r.id === 'R4');
  const list = Object.entries(files).map(([file, text]) => ({ file, text }));
  const gsdFiles = new Map(list
    .filter(({ file }) => file.startsWith('gsd-core/'))
    .map(({ file, text }) => [file.slice('gsd-core/'.length), text]));
  return rule.check({ files: list, gsdFiles }).map((f) => {
    assert.equal(f.reason, 'unassigned_variable');
    return `${f.file}:${f.line} ${f.detail.split(' ')[0]}`;
  });
}

const unbound = (body) => r4({ 'agents/a.md': fence(body) }).map((f) => f.split(' ')[1]);
const inText = (text) => r4({ 'agents/a.md': text }).map((f) => f.split(' ')[1]);

describe('#7474 reads (matrix T1-T6)', () => {
  for (const name of ['secure-phase', 'validate-phase']) {
    test(`T1: ${name}.md as it was before #4831 is unassigned_variable`, (t) => {
      const file = `gsd-core/workflows/${name}.md`;
      const { exitCode, report } = runJson(t, {
        ...CLEAN(),
        'commands/gsd/load.md': `Read \`${file}\`.\n`,
        [file]: fixture(`${name}-pre-4831.md`),
      });
      assert.equal(exitCode, 1);
      assert.ok(short(report.findings).includes(`R4 unassigned_variable ${file}:21`), JSON.stringify(report.findings));
      assert.ok(report.findings.some((f) => f.line === 21 && f.detail.startsWith('PHASE_ARG ')), JSON.stringify(report.findings));
    });
  }

  for (const body of [
    'echo $X', 'echo ${X}', 'echo "$X"', 'echo "a ${X} b"', 'cat <<E\n$X\nE', 'cat <<E\n${X}\nE',
    '[[ -n $X ]]', 'echo a > "$X"', 'echo a > $X', 'for f in $X; do :; done', 'case "$X" in a) ;; esac',
    'case a in "$X") ;; esac', 'y=$(echo "$X")', 'y=${Z:-$X}', 'echo $((${X} + 1))', 'a=("$X")', 'echo "`echo $X`"',
    'echo "${#X}"', 'echo "${X%/}"',
  ]) {
    test(`T2: read in ${JSON.stringify(body)}`, () => assert.deepEqual(unbound(body), ['X']));
  }

  test('T3: single quotes, $\'…\', a quoted heredoc, a comment, awk and jq programs read nothing', () => {
    for (const body of [
      "echo '$X ${X}'", "echo $'$X'", "cat <<'E'\n$X ${X}\nE", 'cat <<\\E\n$X\nE', '# $X ${X}', 'ls # $X',
      "awk '{ print $X }' f", "jq '.a | $X' f", 'echo "\\$X"', 'cat <<E\n\\$X\nE',
    ]) assert.deepEqual(unbound(body), [], body);
  });

  test('T4: positional and special parameters, substitutions, placeholders and ARGUMENTS', () => {
    for (const body of [
      'echo $1 ${2} $@ $# $? $$ $! $* $- $0 ${#} ${10} $_', 'echo $(date) $((1+1)) "$$x"', 'echo {placeholder} {a.b}',
      'echo "${hook.check.query}"', 'echo "$ARGUMENTS" ${ARGUMENTS}',
    ]) assert.deepEqual(unbound(body), [], body);
  });

  test('T5: each guard operator, and a read inside a guarded expansion of the same name', () => {
    for (const op of [':-', '-', ':=', '=', ':+', '+', ':?', '?']) {
      assert.deepEqual(unbound(`echo "\${X${op}v}"`), [], op);
    }
    assert.deepEqual(unbound('cmd ${X:+--flag "$X"}'), []);
    assert.deepEqual(unbound('cmd "${X:+--flag ${X}}"'), []);
    assert.deepEqual(unbound('cat <<E\n${X:+--flag $X}\nE'), []);
    assert.deepEqual(unbound('cmd ${X:+$Y}'), ['Y']);
    assert.deepEqual(unbound(': "${X:=v}"\necho "$X"'), []);
  });

  test('T6: a test of the value is no guard', () => {
    assert.deepEqual(unbound('[ -n "$X" ] && echo ok'), ['X']);
  });
});

describe('#7474 assignments (matrix T7-T9)', () => {
  for (const form of [
    'X=1', 'X+=1', 'X=(a b)', 'X[0]=1', 'A=1 X=2', 'true && X=1', 'if a; then X=1; fi', '( X=1 )', 'f() { X=1; }',
    'for X in a b; do :; done', 'select X in a b; do :; done', 'for ((X=0; X<1; X++)); do :; done',
    'read X', 'read -r X', "read -r -d '' X", 'while IFS= read -r X; do :; done < f', 'read -ra X <<< "a b"',
    'mapfile -t X < <(ls)', 'readarray -d x X', 'local X', 'declare -a X', 'typeset X=1', 'export X=1',
    'readonly X=1','printf -v X %s a', '(( X = 1 ))', '(( X += 1 ))', ': "${X:=v}"', 'y=$( X=1 )', 'command read X',
  ]) {
    test(`T7: ${JSON.stringify(form)} binds`, () => {
      assert.deepEqual(unbound(`${form}\necho "$X"`), []);
      assert.ok(unbound(`echo "$X"\n${form}`).includes('X'), 'the read before it');
    });
  }

  test('T7: the value of an assignment is read before the name is bound', () => {
    assert.deepEqual(unbound('X="$X:a"'), ['X']);
  });

  test('T8: a name that is not in command position binds nothing', () => {
    for (const body of ['echo "X=1"', 'cmd --set X=1', 'echo X=1', 'grep read X', "bash -c 'X=1'", 'echo local X']) {
      assert.deepEqual(unbound(`${body}\necho "$X"`), ['X'], body);
    }
  });

  test('T8: a prefix assignment, and an export or readonly without a value, bind nothing', () => {
    for (const body of [
      'X=1 cmd', 'X=1 cmd arg', 'A=2 X=1 cmd', 'X=1 >out cmd', 'export X', 'readonly X', 'export -n X', 'export A=1 X',
    ]) assert.deepEqual(unbound(`${body}\necho "$X"`), ['X'], body);
    for (const body of ['X=1 # note', 'X=1 >out', 'X=$(cmd) Y=2', 'X=1; cmd', 'X=1 && cmd', 'X=1 || cmd', '{ X=1; }']) {
      assert.deepEqual(unbound(`${body}\necho "$X"`), [], body);
    }
  });

  test('T9: an earlier fence binds; a later one and another language do not', () => {
    assert.deepEqual(inText(`${fence('X=1')}${fence('echo "$X"')}`), []);
    assert.deepEqual(inText(`${fence('echo "$X"')}${fence('X=1')}`), ['X']);
    assert.deepEqual(inText(`${fence('X=1', 'text')}${fence('echo "$X"')}`), ['X']);
    assert.deepEqual(inText(`${fence('X = 1', 'python')}${fence('echo "$X"')}`), ['X']);
  });
});

describe('#7474 binding forms (matrix T10-T13)', () => {
  test('T10: every row of the table carries an example that binds and a counterexample that does not', () => {
    const { BINDING_FORMS, CANONICAL_FORMS } = bindings();
    assert.deepEqual(BINDING_FORMS.map((r) => r.form), ['json-keys', 'instruction', 'from-caller']);
    for (const row of BINDING_FORMS) {
      assert.ok(row.example && row.counterexample, `${row.form} needs both`);
      assert.deepEqual(r4(row.example), [], `${row.form} example`);
      assert.notDeepEqual(r4(row.counterexample), [], `${row.form} counterexample`);
    }
    assert.ok(Object.isFrozen(BINDING_FORMS) && Object.isFrozen(CANONICAL_FORMS));
  });

  test('T10: the instruction spellings', () => {
    for (const line of [
      'Set `X`.', 'Set `$X` to the phase.', '- **Bind `X`** now.', 'Store `X` for later.', 'Bind `A`, `B` and `X`.',
      'Store the first token as `X`.', 'Store it as `$X`.', 'First token → `X=1`.', 'Parse JSON: `a`, `X`.',
      'Extract from init JSON: `X`.', '2. Use values from init: `X`.', '**Parse** JSON for: `X`.',
    ]) assert.deepEqual(inText(`${line}\n\n${fence('echo "$X"')}`), [], line);
  });

  test('T11: a key binds the spelling it is written in', () => {
    const read = fence('echo "$PHASE_DIR"');
    assert.deepEqual(inText(`Parse JSON: \`phase_dir\`.\n${read}`), ['PHASE_DIR']);
    assert.deepEqual(inText(`Parse JSON: \`phase_dir\` as \`PHASE_DIR\`.\n${read}`), []);
  });

  test('T12: a mention binds nothing', () => {
    for (const line of [
      'The value of `X` is printed.', 'The script prints `X=1`.', 'If the flag is set, `X=true`.', 'Do not set the `X` flag.',
      'Parse the flags (for example `X`).', 'Parse the input. `X` is not read.', 'This step will set `X` later.',
    ]) assert.deepEqual(inText(`${line}\n\n${fence('echo "$X"')}`), ['X'], line);
  });

  test('T12: a binding line below the read, or in a shell fence, binds nothing', () => {
    assert.deepEqual(inText(`${fence('echo "$X"')}Set \`X\`.\n`), ['X']);
    assert.deepEqual(inText(fence('# Set `X`.\necho "$X"')), ['X']);
  });

  test('T12: an arrow binds only with `NAME=` or "store as"', () => {
    for (const line of ['Run `find-phase` → `$X`', 'First token → `$X`.', 'The result -> `$X`.']) {
      assert.deepEqual(inText(`${line}\n\n${fence('echo "$X"')}`), ['X'], line);
    }
    for (const line of ['First token → `$X=1`.', 'First token → store as `X`.', 'The result -> store it as `$X`.']) {
      assert.deepEqual(inText(`${line}\n\n${fence('echo "$X"')}`), [], line);
    }
  });

  test('T12: Set, Bind and Store bind nothing in a fence of another language, or after "Never" and "Do not"', () => {
    for (const text of [
      fence('Set `X`.', 'text'), fence('Store it as `X`.', 'markdown'), fence('Bind `X`.', ''), 'Never Set `X`.\n',
      'Do not Store the token as `X`.\n', 'Never, in this step, Bind `X`.\n',
    ]) assert.deepEqual(inText(`${text}\n${fence('echo "$X"')}`), ['X'], text);
    assert.deepEqual(inText(`Never guess. Set \`X\`.\n\n${fence('echo "$X"')}`), []);
  });

  const PART = 'gsd-core/workflows/a/steps/p.md';
  const part = `From the caller: \`X\`, \`Y\`.\n\n${fence('echo "$X" "$Y"')}`;
  const load = `Read and execute \`${PART}\`.\n`;
  const bind = fence('X=1\nY=1');
  const withPart = (files) => r4({ [PART]: part, ...files });

  test('T13: a loader that binds first is clean', () => {
    assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': `${bind}${load}` }), []);
    assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': `Set \`X\` and \`Y\`.\n@~/.claude/${PART}\n` }), []);
  });

  test('T13: a loader that binds after the load, or not at all, has the finding', () => {
    const expected = ['gsd-core/workflows/a.md:1 X', 'gsd-core/workflows/a.md:1 Y'];
    assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': `${load}${bind}` }), expected);
    assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': load }), expected);
  });

  test('T13: of two loaders only the one that does not bind has the finding', () => {
    assert.deepEqual(
      withPart({ 'gsd-core/workflows/a.md': `${bind}${load}`, 'gsd-core/workflows/b.md': `${fence('X=1')}${load}` }),
      ['gsd-core/workflows/b.md:4 Y'],
    );
  });

  test('T13: a part that no file loads keeps its findings; a mention is no loader', () => {
    const own = [`${PART}:4 X`, `${PART}:4 Y`];
    assert.deepEqual(withPart({}), own);
    assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': `The same rule is in \`${PART}\`.\n` }), own);
  });

  test('T13: a load that wraps over two lines is a load', () => {
    const wrapped = `Verify the goal: read and execute\n\`${PART}\` — the one action.\n`;
    assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': `${bind}${wrapped}` }), []);
    assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': wrapped }), ['gsd-core/workflows/a.md:2 X', 'gsd-core/workflows/a.md:2 Y']);
  });

  test('T13: the load phrases shipped texts use', () => {
    for (const before of [
      'Read+execute ', 'Run ', 'First read and execute\n', 'Run the installed ', 'read and follow ', 'following ',
      'Read and execute **Part 1** of ', 'read and execute the "Sequential-dispatch check" section of\n',
      '# Resolve it: read and execute the "Resolve ISOLATION"\n# section of ',
    ]) {
      assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': `${bind}${before}\`${PART}\`.\n` }), [], before);
    }
  });

  test('T13: the call form `Read(path)` is a load', () => {
    assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': `${bind}- If set: \`Read(${PART})\` and execute it.\n` }), []);
    assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': `\`Read(${PART})\`.\n` }), ['gsd-core/workflows/a.md:1 X', 'gsd-core/workflows/a.md:1 Y']);
  });

  test('T13: a verb that does not stand before the path loads nothing', () => {
    const own = [`${PART}:4 X`, `${PART}:4 Y`];
    for (const mention of [
      `Record the deviation, then re-run the review: one entry per plan. The value is required. See \`${PART}\`.\n`,
      `Read and executed by the \`review\` step of \`${PART}\`, after review returns.\n`,
      `Read the file. The rule is in \`${PART}\`.\n`,
      `Run the tests\n\nThe rule is in \`${PART}\`.\n`,
    ]) assert.deepEqual(withPart({ 'gsd-core/workflows/a.md': mention }), own, mention);
  });

  test('T13: a part may hand a name on to the part it loads', () => {
    const inner = 'gsd-core/workflows/a/steps/q.md';
    assert.deepEqual(r4({
      [inner]: `From the caller: \`X\`.\n${fence('echo "$X"')}`,
      [PART]: `From the caller: \`X\`.\nRead \`${inner}\`.\n`,
      'gsd-core/workflows/a.md': `${bind}${load}`,
    }), []);
  });
});

describe('#7474 ambient names, the escape, fence shapes (matrix T14-T16, T21)', () => {
  test('T14: every name in either table has a reason, and no name is in both', () => {
    const { AMBIENT, OPTIONAL } = bindings();
    for (const table of [AMBIENT, OPTIONAL]) {
      assert.ok(Object.isFrozen(table));
      for (const [name, reason] of Object.entries(table)) {
        assert.ok(typeof reason === 'string' && reason.length >= 10, `${name} needs a reason`);
      }
    }
    assert.deepEqual(Object.keys(OPTIONAL).filter((name) => Object.hasOwn(AMBIENT, name)), []);
  });

  test('T14: an ambient name is one that always has a value, and is read freely', () => {
    const { AMBIENT } = bindings();
    assert.deepEqual(Object.keys(AMBIENT).sort(), ['BASH_REMATCH', 'BASH_SOURCE', 'EUID', 'HOME', 'IFS', 'LINENO', 'OLDPWD',
      'OPTIND', 'PATH', 'PIPESTATUS', 'PPID', 'PROGRAMFILES', 'PWD', 'RANDOM', 'SECONDS', 'SHLVL', 'UID']);
    for (const name of Object.keys(AMBIENT)) assert.deepEqual(unbound(`echo "$${name}"`), [], name);
    for (const name of ['TMPDIR', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE']) assert.deepEqual(unbound(`echo "$${name}"`), [name], name);
  });

  test('T14: an optional name is read in a test of it, and after one in the same fence', () => {
    const { OPTIONAL } = bindings();
    for (const name of ['TMPDIR', 'CODEX_HOME', 'HERMES_HOME', 'KILO_CONFIG', 'OPENCODE_CONFIG', 'XDG_CONFIG_HOME', 'CLAUDECODE']) {
      assert.ok(Object.hasOwn(OPTIONAL, name), name);
    }
    for (const name of Object.keys(OPTIONAL)) {
      for (const body of [
        `[ -n "$${name}" ]`, `[ -z "$${name}" ]`, `[[ -d $${name} ]]`, `[ -n "$${name}" ] && cd "$${name}"`,
        `if [ -n "\${${name}:-}" ]; then\n  echo "$${name}"\nfi`, `x=$([ -z "$${name}" ] || echo "$${name}")`,
      ]) assert.deepEqual(unbound(body), [], body);
      assert.deepEqual(unbound(`echo "$${name}"`), [name], name);
    }
  });

  test('T14: a test of another name, in another fence, later or of another kind accepts nothing', () => {
    for (const body of [
      'echo "$TMPDIR"\n[ -n "$TMPDIR" ]', '[ -n "$HERMES_HOME" ] && echo "$TMPDIR"', '[ -d "$TMPDIR" ] && echo ok',
      'echo -n "$TMPDIR"',
    ]) assert.deepEqual(unbound(body), ['TMPDIR'], body);
    assert.deepEqual(inText(`${fence('[ -n "$TMPDIR" ]')}${fence('echo "$TMPDIR"')}`), ['TMPDIR']);
    // One finding per name and line.
    assert.deepEqual(unbound('[ -n "$PHASE" ] && echo "$PHASE"'), ['PHASE']);
  });

  test('T15: a GSD value is never ambient', () => {
    assert.deepEqual(unbound('echo "$GSD_WS" "$PHASE"'), ['GSD_WS', 'PHASE']);
  });

  test('T16: a tracked declaration exempts its line; one without an issue is untracked_ignore', (t) => {
    const { report } = runJson(t, {
      ...CLEAN(),
      'agents/a.md': fence('echo "$X" # gsd-scan-ignore: #123\necho "$Y" # gsd-scan-ignore: because'),
    });
    assert.deepEqual(short(report.findings), ['R4 unassigned_variable agents/a.md:3', 'R7 untracked_ignore agents/a.md:3']);
  });

  test('T21: CRLF, ~~~, an indented fence in a list, four backticks', () => {
    for (const text of [
      '```bash\r\necho "$X"\r\n```\r\n', '~~~bash\necho "$X"\n~~~\n', '- item\n\n  ```sh\n  echo "$X"\n  ```\n',
      '````zsh\necho "$X"\n````\n',
    ]) assert.deepEqual(r4({ 'agents/a.md': text }).map((f) => f.split(' ')[1]), ['X'], JSON.stringify(text));
  });
});

describe('#7474 heredoc bodies and deep nesting', () => {
  const r7 = (body) => lint().RULES.find((r) => r.id === 'R7')
    .check({ files: [{ file: 'agents/a.md', text: fence(body) }], gsdFiles: new Map() })
    .map((f) => f.reason);

  // Scanning an unclosed `${` past its body and then again takes 2^40 steps
  // here: the case ends only when the scan ends at the body.
  test('an unclosed `${` in an unquoted heredoc is scanned once, to the end of the body', () => {
    const body = Array(40).fill('$(cat <<E\n${\nE\n)').join('\n');
    assert.deepEqual(r7(body), []);
    assert.deepEqual(unbound(`${body}\necho "$X"`), ['X']);
    assert.deepEqual(unbound('cat <<E\n${ $X\nE\necho "$Y"'), ['X', 'Y']);
  });

  test('a single quote is literal in the body of an unquoted heredoc', () => {
    assert.deepEqual(r7("cat <<E\n${X:-'$(find .)'}\nE"), ['disallowed_command']);
    assert.deepEqual(unbound("cat <<E\n${Y:-'$X'}\nE"), ['X']);
    assert.deepEqual(unbound("echo ${Y:-'$X'}"), []);
  });

  test('a nesting too deep to read is a finding, not a crash', () => {
    for (const open of ['$(', '${a:-', '"$(']) assert.ok(r7(`echo ${open.repeat(100000)}`).includes('unparsed_shell'), open);
  });
});

describe('#7474 `shopt …; setopt …` (matrix T17)', () => {
  const reasons = (body) => lint().RULES.find((r) => r.id === 'R7')
    .check({ files: [{ file: 'agents/a.md', text: fence(body) }], gsdFiles: new Map() })
    .map((f) => f.reason);

  test('the `;` form is refused, also in a subshell and a substitution', () => {
    for (const body of [
      'shopt -s nullglob 2>/dev/null; setopt NULL_GLOB 2>/dev/null',
      '(shopt -s nullglob 2>/dev/null; setopt NULL_GLOB 2>/dev/null; ls)',
      'x=$(shopt -s nullglob; setopt NULL_GLOB; ls)',
    ]) assert.deepEqual(reasons(body), ['unguarded_setopt'], body);
  });

  test('the two on lines of their own are refused too, past blank and comment lines', () => {
    for (const body of [
      'shopt -s nullglob 2>/dev/null\nsetopt NULL_GLOB 2>/dev/null',
      'shopt -s nullglob 2>/dev/null\n\n# zsh\nsetopt NULL_GLOB 2>/dev/null',
      'x=$(\n  shopt -s nullglob\n  setopt NULL_GLOB\n  ls\n)',
    ]) assert.deepEqual(reasons(body), ['unguarded_setopt'], body);
  });

  // The lexer reads substitutions nested deeper than a second recursive walk can follow.
  test('a deeply nested substitution is a finding or nothing, never a crash', () => {
    for (let depth = 500; depth <= 4000; depth += 100) {
      const body = `# setopt\necho ${'"$('.repeat(depth)}x${')"'.repeat(depth)}`;
      assert.doesNotThrow(() => reasons(body), `depth ${depth}`);
    }
  });

  test('the guarded forms are accepted', () => {
    for (const body of [
      'shopt -s nullglob 2>/dev/null || true\nsetopt NULL_GLOB 2>/dev/null || true',
      'shopt -s nullglob 2>/dev/null\nsetopt NULL_GLOB 2>/dev/null || true',
      'shopt -s nullglob 2>/dev/null || setopt NULL_GLOB 2>/dev/null',
      'shopt -s nullglob 2>/dev/null || true; setopt NULL_GLOB 2>/dev/null || true',
      'shopt -s nullglob 2>/dev/null; setopt NULL_GLOB 2>/dev/null || true',
      "echo 'shopt -s nullglob; setopt NULL_GLOB'",
    ]) assert.deepEqual(reasons(body), [], body);
  });
});

describe('#7474 the real defects stay fixed (matrix T19)', () => {
  // [file under gsd-core/workflows/, name that was read with no value]
  const ROWS = [
    ['ui-phase.md', 'PHASE'], ['ai-integration-phase.md', 'PHASE'], ['plan-phase.md', 'PHASE'], ['plan-phase.md', 'MVP_MODE'],
    ['execute-plan.md', 'PHASE'], ['execute-plan.md', 'PLAN'], ['transition.md', 'current_phase'], ['edit-phase.md', 'target'],
    ['remove-phase.md', 'target'], ['quick-batch/steps/research-phase.md', 'ITEM_COUNT'],
    ['quick-batch/steps/worktree-dispatch.md', 'ITEM_COUNT'], ['quick-batch/steps/completion.md', 'ITEM_COUNT'],
    ['quick-batch/steps/merge-wave.md', 'MERGE_MANIFEST_PATH'], ['complete-milestone.md', 'VERSION'],
    ['secure-phase.md', 'PHASE'], ['validate-phase.md', 'PHASE'], ['execute-phase/detail/elaboration.md', 'CANDIDATE_SUMMARY'],
    ['execute-phase/detail/elaboration.md', 'ERROR_LOG'], ['pr-branch.md', 'INCLUDED_COMMITS'],
    ['reapply-patches.md', 'GSD_HOME'], ['review.md', 'EXPLICIT_FLAG'],
  ];
  let found;
  const unboundInTree = () => {
    found ??= new Set(lint().lintTree(ROOT).findings
      .filter((f) => f.rule === 'R4')
      .map((f) => `${f.file} ${f.detail.split(' ')[0]}`));
    return found;
  };

  for (const [file, name] of ROWS) {
    test(`${file}: ${name} has a value`, () => {
      assert.ok(fs.existsSync(path.join(ROOT, 'gsd-core', 'workflows', file)), file);
      assert.ok(!unboundInTree().has(`gsd-core/workflows/${file} ${name}`));
    });
  }
});

describe('#7474 a fixed block passes its value on (matrix T19)', () => {
  const wf = (file) => `gsd-core/workflows/${file}`;
  // Runs the documented lines under bash; returns what `probe` (or the lines) printed.
  const run = (lines, preamble, probe = '') => {
    const r = runBash(lines, { stdout: '', rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };

  test('execute-plan: the plan path gives the phase number and the plan number', skipUnless('bash'), () => {
    const lines = span(wf('execute-plan.md'), 'PLAN_ID=', 'PLAN=');
    for (const [planPath, expected] of [
      ['.planning/phases/01-setup/01-02-PLAN.md', '01|02'],
      ['.planning/phases/02.1-fix/02.1-03-PLAN.md', '02.1|03'],
      // A milestone-prefixed phase has two parts.
      ['.planning/phases/3-01-core/3-01-01-PLAN.md', '3-01|01'],
    ]) {
      const preamble = [`PLAN_PATH=${planPath}`, `PHASE_NUMBER=${expected.split('|')[0]}`];
      assert.equal(run(lines, preamble, 'printf \'%s|%s\' "$PHASE" "$PLAN"'), expected);
    }
  });

  test('review: only a lane named by a flag is invoked as explicit', skipUnless('bash'), () => {
    const lines = span(wf('review.md'), 'local EXPLICIT_FLAG', 'case ",$EXPLICIT_SLUGS,"');
    for (const [named, slug, expected] of [
      ['codex,qwen', 'qwen', '[--explicit]'],
      ['codex', 'qwen', '[]'],
      ['', 'codex', '[]'],
    ]) {
      const script = ['lane() {', 'local SLUG="$1"', ...lines, 'printf \'[%s]\' "$EXPLICIT_FLAG"', '}', `lane ${slug}`];
      assert.equal(run(script, [`EXPLICIT_SLUGS=${named}`]), expected);
    }
  });

  test('reapply-patches: the verifier runs from the config directory', skipUnless('bash'), () => {
    for (const [name, args] of [['CLASSIFY_OUTPUT', 'CLASSIFY_ARGS'], ['HUNKS_OUTPUT', 'HUNKS_ARGS'], ['VERIFY_OUTPUT', 'VERIFY_ARGS']]) {
      const lines = span(wf('reapply-patches.md'), `${name}=`, `${name}=`);
      assert.equal(
        run(lines, ['node() { printf %s "$1"; }', 'VERIFIER=/cfg/verify-reapply-patches.cjs', `${args}=(--json)`], `printf %s "$${name}"`),
        '/cfg/verify-reapply-patches.cjs',
      );
    }
  });

  test('elaboration: the external command writes its summary and error files', skipUnless('bash'), () => {
    // The orchestrator writes the three printed paths into the block.
    const lines = span(wf('execute-phase/detail/elaboration.md'), 'CANDIDATE_SUMMARY=', '[ "$EXIT_CODE" -eq 0 ]')
      .map((line) => line.replace('{prompt_file}', '$TASK_PROMPT_FILE').replace('{command_file}', '$COMMAND_FILE')
        .replace('{timeout_file}', '$TIMEOUT_FILE'));
    const out = run(
      lines,
      // The stub ignores its arguments: it copies the piped prompt to stdout and warns on stderr.
      ['gsd_exec() { cat; echo warned >&2; }', 'TASK_PROMPT_FILE=$(mktemp)', 'printf prompt > "$TASK_PROMPT_FILE"',
        'COMMAND_FILE=$(mktemp)', 'printf cmd > "$COMMAND_FILE"', 'TIMEOUT_FILE=$(mktemp)', 'printf 300 > "$TIMEOUT_FILE"'],
      'cat "$CANDIDATE_SUMMARY" "$ERROR_LOG"; rm -f "$CANDIDATE_SUMMARY" "$ERROR_LOG" "$TASK_PROMPT_FILE" "$COMMAND_FILE" "$TIMEOUT_FILE"',
    );
    assert.match(out, /prompt\nwarned$/);
  });

  test('quick-batch resume: the item count comes from the resumed batch', skipUnless('bash'), () => {
    const lines = span(wf('quick-batch/steps/resume-mode.md'), 'BATCH_ID=', 'ITEM_COUNT=');
    const preamble = ['RESUME_BATCH_ID=b1', 'QB_RESUME_JSON=\'{"manifest":{"items":[1,2,3]}}\''];
    assert.equal(run(lines, preamble, 'printf %s "$ITEM_COUNT"'), '3');
  });

  test('merge-wave: the merge manifest is a new file holding an empty worktree list', skipUnless('bash'), () => {
    const lines = span(wf('quick-batch/steps/merge-wave.md'), 'MERGE_MANIFEST_PATH=', 'printf \'%s\' \'{"worktrees":[]}\'');
    const out = run(lines, [], 'cat "$MERGE_MANIFEST_PATH"; rm -f "$MERGE_MANIFEST_PATH"');
    const manifest = JSON.parse(out.split('\n').pop());
    assert.deepEqual(Object.values(manifest), [[]]);
    // The key the block wrote is one `worktree.cleanup-wave` takes entries from.
    const { normalizeCleanupManifest } = require('../gsd-core/bin/lib/worktree-safety.cjs');
    const entry = { worktree_path: '/w', branch: 'worktree-agent-a1', expected_base: 'abc1234' };
    const [key] = Object.keys(manifest);
    assert.equal(normalizeCleanupManifest({ [key]: [entry] }).entries.length, 1);
  });
});

// ── #6055: the rules of the older scans ─────────────────────────────────────

/** `RULE reason file:line` of the findings of rule `id` over `files`. */
function judged(id, files) {
  const rule = lint().RULES.find((r) => r.id === id);
  const list = Object.entries(files).map(([file, text]) => ({ file, text }));
  const gsdFiles = new Map(list
    .filter(({ file }) => file.startsWith('gsd-core/'))
    .map(({ file, text }) => [file.slice('gsd-core/'.length), text]));
  return rule.check({ files: list, gsdFiles }).map((f) => `${id} ${f.reason} ${f.file}:${f.line}`);
}
const reasonsOf = (id, text, file = 'agents/a.md') => judged(id, { [file]: text }).map((f) => f.split(' ')[1]);

describe('#6055 R4: a pinned name has a value and a pinned spelling (matrix 1-5)', () => {
  const read = (body) => reasonsOf('R4', fence(body));

  test('row 1: a default of PHASE_ARG is a read, before and after its assignment', () => {
    for (const body of ['q "${PHASE_ARG:-}"', 'q "${PHASE_ARG-}"', 'q ${PHASE_ARG:+x}', '[ -n "${PHASE_ARG:-}" ] && echo x']) {
      assert.deepEqual(read(body), ['unassigned_variable'], body);
      assert.deepEqual(read(`PHASE_ARG="\${1}"\n${body}`), [], body);
    }
    assert.deepEqual(read('q "${PHASE_ARG:-}"\nPHASE_ARG="${1}"'), ['unassigned_variable']);
    // `:=` assigns in a spelling of its own.
    assert.deepEqual(read('q "${PHASE_ARG:=4}"'), ['noncanonical_binding']);
    assert.deepEqual(read('q "${OTHER:=4}"'), []);
  });

  test('row 4: the text before #4831 with an assignment of its own is noncanonical_binding', () => {
    for (const name of ['secure-phase-pre-4831.md', 'validate-phase-pre-4831.md']) {
      const given = (line) => reasonsOf('R4', fixture(name).replace('```bash\n', `\`\`\`bash\n${line}\n`));
      assert.ok(given('PHASE_ARG="$ARGUMENTS"').includes('noncanonical_binding'), name);
      assert.ok(!given('PHASE_ARG="${1}"').includes('noncanonical_binding'), name);
    }
  });

  test('row 2: a default of another name stays a guarded read', () => {
    assert.deepEqual(read('echo "${FORCE:-false}"'), []);
  });

  test('row 3: a single-quoted child script reads only what it sets or is given', () => {
    for (const shell of ['bash', 'sh', 'zsh', 'dash']) {
      assert.deepEqual(read(`${shell} -c 'echo "$X"'`), ['unassigned_variable'], shell);
      assert.deepEqual(read(`X=1\n${shell} -c 'echo "$X"'`), ['unassigned_variable'], shell);
    }
    for (const body of [
      "bash -c 'X=1; echo \"$X\"'", "export X=1\nbash -c 'echo \"$X\"'", "X=1\nexport X\nbash -c 'echo \"$X\"'",
      "X=1 bash -c 'echo \"$X\"'", "env X=1 bash -c 'echo \"$X\"'", "bash -c 'echo \"$1\" \"${Y:-}\" \"$HOME\"' _ a",
      'X=1\nbash -c "echo $X"',
    ]) assert.deepEqual(read(body), [], body);
  });

  test('row 4: a spelling that is not a canonical form is noncanonical_binding, on every surface', () => {
    const text = fixture('r4-noncanonical-binding.md');
    for (const file of ['agents/a.md', 'skills/gsd-a/SKILL.md']) {
      assert.deepEqual(reasonsOf('R4', text, file), ['noncanonical_binding'], file);
    }
  });

  test('row 5: each canonical form passes, indented and with other runs of blanks', () => {
    for (const form of Object.values(bindings().CANONICAL_FORMS)) {
      if (!form.startsWith('PHASE_ARG=')) continue;
      const setup = 'GSD_ARGS=1\n_GSD_TXT=1';
      for (const spelling of [form, `    ${form}`, form.replace(/ \| /g, '   |   ')]) {
        assert.deepEqual(read(`${setup}\n${spelling}`), [], spelling);
      }
    }
  });
});

describe('#6055 R4: every assignment of a pinned name, and every script the reader reads (matrix 2-5)', () => {
  const read = (body) => reasonsOf('R4', fence(body));

  test('row 4: any assignment the shell reader finds has to be a canonical form', () => {
    for (const body of ['export PHASE_ARG=$(echo hi)', 'x=1; PHASE_ARG=$2', 'if a; then PHASE_ARG=$2; fi', 'local PHASE_ARG',
      'declare "PHASE_ARG=$2"', 'read -r PHASE_ARG', 'PHASE_ARG+=x', ': "${PHASE_ARG:=}"', "bash -c 'PHASE_ARG=$2'",
      "eval 'PHASE_ARG=$2'"]) {
      assert.deepEqual(read(body), ['noncanonical_binding'], body);
    }
    assert.deepEqual(read('export X=$(echo hi)'), []);
    assert.deepEqual(read('    PHASE_ARG="${1}"'), []);
  });

  test('row 5: the line that drops the quotes of the typed phase passes, and gives no value by itself', () => {
    const { QUOTE_FORM } = bindings();
    assert.deepEqual(read(`PHASE_ARG="\${1}"\n${QUOTE_FORM}\nq "$PHASE_ARG"`), []);
    assert.deepEqual([...new Set(read(`${QUOTE_FORM}\nq "$PHASE_ARG"`))], ['unassigned_variable']);
    assert.ok(read(`PHASE_ARG="\${1}"\n${QUOTE_FORM.replace('%?}', '%??}')}`).includes('noncanonical_binding'));
  });

  test('row 3: each way of handing a script to the shell is read', () => {
    for (const body of ["bash -c 'echo \"$X\"'", "bash -lc 'echo \"$X\"'", "bash -ec 'echo \"$X\"'", "bash -c $'echo $X'",
      'bash -c "echo \\$X"', "bash <<'E'\necho \"$X\"\nE", 'bash <<E\necho \\$X\nE', "trap 'echo \"$X\"' EXIT",
      "eval 'echo \"$X\"'", "bash -c 'echo \"${PHASE_ARG:-}\"'", "eval 'echo \"${PHASE_ARG:-}\"'",
      "bash -c 'echo \"$X\"'\nX=1\nexport X", "set -a\nset +a\nX=1\nbash -c 'echo \"$X\"'"]) {
      assert.deepEqual(read(body), ['unassigned_variable'], body);
    }
  });

  test('row 3: eval and trap read the block, and a child gets every export', () => {
    for (const body of ["X=1\neval 'echo \"$X\"'", "trap 'rm \"$X\"' EXIT\nX=1", "eval 'X=1'\necho \"$X\"", "eval 'X=1; echo $X'",
      'X=1\nbash -c "echo $X"', "declare -x X=1\nbash -c 'echo $X'", "typeset -x X=1\nbash -c 'echo $X'",
      "set -a; X=1\nbash -c 'echo $X'", "set -o allexport\nX=1\nbash -c 'echo $X'", "export X\nX=1\nbash -c 'echo $X'",
      "X=1\nexport X\nbash -c 'echo $X'", "bash <<'E'\nX=1\necho \"$X\"\nE", 'X=1\nbash <<E\necho $X\nE',
      "bash -c 'echo \"$IFS $SECONDS $LINENO $BASH_SOURCE $UID $PPID $RANDOM\"'", 'echo "$IFS $SECONDS $UID"']) {
      assert.deepEqual(read(body), [], body);
    }
  });
});

describe('#6055 R4: what a child script and the block hand each other (matrix 2-5)', () => {
  const read = (body) => reasonsOf('R4', fence(body));
  const unassigned = ['unassigned_variable'];

  test('row 3: a trap in a child script runs after every assignment of it', () => {
    assert.deepEqual(read("bash <<'E'\ntrap 'rm \"$T\"' EXIT\nT=$(mktemp)\nE"), []);
    assert.deepEqual(read("bash <<'E'\ntrap 'rm \"$T\"' EXIT\nE"), unassigned);
  });

  test('row 4: a prefix assignment of a pinned name is judged like every other', () => {
    for (const body of ["PHASE_ARG=$2 bash -c 'echo 1'", 'PHASE_ARG=$2 gsd_run state', 'env PHASE_ARG=$2 gsd_run state']) {
      assert.deepEqual(read(body), ['noncanonical_binding'], body);
    }
    assert.deepEqual(read('X=$2 gsd_run state'), []);
  });

  test('#7825: env named by path gives its command the assignments, as env by name does', () => {
    assert.deepEqual(read('/usr/bin/env X=1 bash -c \'echo "$X"\''), []);
    assert.deepEqual(read('/usr/bin/env PHASE_ARG=$2 gsd_run state'), ['noncanonical_binding']);
  });

  test('#7825: a name taken from the caller and exported has a value in the child, as in the block', () => {
    const part = 'gsd-core/workflows/a/steps/p.md';
    const taken = (body) => ({ [part]: `From the caller: \`X\`.\n\n${fence(body)}` });
    const loader = { 'gsd-core/workflows/a.md': `${fence('X=1')}Read and execute \`${part}\`.\n` };
    const child = 'bash -c \'echo "$X"\'';
    assert.deepEqual(r4({ ...taken(`export X\n${child}`), ...loader }), []);
    assert.deepEqual(r4({ ...taken(child), ...loader }), [`${part}:4 X`], 'not exported');
    assert.deepEqual(r4(taken(`export X\n${child}`)), [`${part}:5 X`], 'no loader');
  });

  test('row 3: an export that ends, or stands in another child, gives the child nothing', () => {
    const child = "bash -c 'echo \"$X\"'";
    for (const body of [`export X=1\nexport -n X\n${child}`, `export X=1\ndeclare +x X\n${child}`,
      `X=1\nbash -c 'export X'\n${child}`]) {
      assert.deepEqual(read(body), unassigned, body);
    }
    assert.deepEqual(read(`export X=1\nexport -n X\nexport X=2\n${child}`), []);
    // An `unset` often stands in a function, a subshell or an `if`, so it ends no export.
    assert.deepEqual(read(`export X=1\ncleanup() { unset X; }\n${child}`), []);
  });

  test('row 3: a here-string is a child script', () => {
    assert.deepEqual(read("bash <<<'echo \"$X\"'"), unassigned);
    assert.deepEqual(read('X=1\nbash <<<"echo $X"'), []);
    assert.deepEqual(read("bash <<<'X=1; echo \"$X\"'"), []);
    assert.deepEqual(reasonsOf('R7', fence("bash <<<'find . -name x'")), ['disallowed_command']);
  });

  test('row 3: the values the shell sets, and REPLY after a read without a name', () => {
    assert.deepEqual(read('echo "$OLDPWD $PPID"'), []);
    // Empty in zsh, or outside getopts.
    for (const name of ['BASH_VERSION', 'HOSTNAME', 'OPTARG']) assert.deepEqual(read(`echo "$${name}"`), unassigned, name);
    assert.deepEqual(read('read -r\necho "$REPLY"'), []);
    assert.deepEqual(read('read -r X\necho "$REPLY"'), unassigned);
  });
});

describe('#6055 R7: a GNU-only command in text the shell reader does not read (matrix 6-9)', () => {
  const COMMANDS = ['grep -P x f', 'grep -oP x f', 'egrep -P x f', 'grep --perl-regexp x f', 'timeout 30 x',
    'timeout -k 5 30 x', 'gtimeout "$T" x'];
  const PLACES = {
    prose: [(c) => `\`${c}\`\n`, 1],
    inline: [(c) => `Run \`${c}\` now.\n`, 1],
    text: [(c) => `\`\`\`text\n${c}\n\`\`\`\n`, 2],
    console: [(c) => `\`\`\`console\n${c}\n\`\`\`\n`, 2],
    nested: [(c) => `\`\`\`\`markdown\n\`\`\`bash\n${c}\n\`\`\`\n\`\`\`\`\n`, 3],
    comment: [(c) => fence(`ls # (${c})`), 2],
    heredoc: [(c) => fence(`cat > x.sh <<'E'\n${c}\nE`), 3],
    quoted: [(c) => fence(`echo "a; ${c}"`), 2],
  };
  const reason = (c) => (c.includes('grep') ? 'disallowed_flag' : 'disallowed_command');

  for (const [place, [wrap, line]] of Object.entries(PLACES)) {
    test(`row 6: ${place}`, () => {
      for (const command of COMMANDS) {
        assert.deepEqual(judged('R7', { 'agents/a.md': wrap(command) }), [`R7 ${reason(command)} agents/a.md:${line}`], command);
      }
    });
  }

  test('row 7: in a shell fence each command is one finding', () => {
    for (const command of COMMANDS) assert.deepEqual(reasonsOf('R7', fence(command)), [reason(command)], command);
  });

  test('row 8: probes, the verb and the look-alikes pass', () => {
    for (const text of ['command -v timeout', 'which timeout', 'gsd_run run-with-timeout 30 -- x', 'It timed out after 5 minutes.',
      'agy --print-timeout 5', 'grep -o x f', 'grep --path f']) {
      assert.deepEqual(reasonsOf('R7', `\`${text}\`\n`), [], text);
    }
  });

  test('row 9: skills, CRLF and a last line without a newline', () => {
    for (const text of ['`grep -P x f`', 'a\r\n`timeout 3 x`\r\n', '`timeout 3 x`']) {
      assert.equal(judged('R7', { 'skills/gsd-a/SKILL.md': text }).length, 1, JSON.stringify(text));
    }
  });
});

describe('#6055 R4: predicate gates and inline code (matrix 13, 17)', () => {
  test('row 13: a gate block that reads a phase value it never set is unassigned', () => {
    assert.deepEqual(reasonsOf('R4', fence('q --phase-dir "${PHASE_DIR}"')), ['unassigned_variable']);
  });

  test('row 17: an inline command reads only what has a value', () => {
    const call = '`gsd_run query init.phase-op "${PHASE_ARG}"`';
    assert.deepEqual(reasonsOf('R4', fixture('r4-inline-read.md')), ['unassigned_variable']);
    assert.deepEqual(reasonsOf('R4', `Set \`PHASE_ARG\` to the number.\n\n${call}\n`), []);
    assert.deepEqual(r4({
      'gsd-core/workflows/x/steps/part.md': `From the caller: \`PHASE_ARG\`.\n\n${call}\n`,
      'gsd-core/workflows/x.md': 'Set `PHASE_ARG`.\nRead and execute `gsd-core/workflows/x/steps/part.md`.\n',
    }), []);
    assert.deepEqual(reasonsOf('R4', 'Run `X=1; gsd_run query find-phase "$X"`.\n'), []);
    assert.deepEqual(reasonsOf('R4', 'Run `gsd_run query find-phase "$ARGUMENTS"`.\n'), []);
  });
});

describe('#6055 R8: the arguments block (matrix 23-25)', () => {
  test('row 23: a template that takes no arguments names the block nowhere', () => {
    assert.deepEqual(reasonsOf('R8', fixture('r8-mentioned-block.md'), 'commands/gsd/x.md'), ['malformed_arguments_block']);
    assert.deepEqual(reasonsOf('R8', '---\nname: a\n---\n\n<arguments>\n</arguments>\n', 'commands/gsd/x.md'),
      ['malformed_arguments_block']);
  });

  test('row 24: the parse phrase is followed by the block', () => {
    const text = fixture('clean-command.md')
      .replace('Parse the first token of the `<arguments>` block.', 'Parse the first token of the input, not <arguments>:');
    assert.deepEqual(reasonsOf('R8', text, 'commands/gsd/x.md'), ['unlabeled_argument_parse']);
    assert.deepEqual(reasonsOf('R8', '---\nname: a\n---\n\nRead it from the provided arguments.\n', 'commands/gsd/x.md'), []);
  });

  test('row 25: the real tree holds what the rule is for', () => {
    const { templateFacts } = lint();
    const { markdownFiles } = reader();
    const facts = markdownFiles(ROOT, 'commands').map((file) => templateFacts(fs.readFileSync(path.join(ROOT, file), 'utf8')));
    assert.ok(facts.filter((f) => f.takesArguments).length >= 40);
    assert.ok(facts.filter((f) => f.parsesFirst).length >= 9);
  });
});

describe('#6055 the escape and the audit (matrix 29, 31)', () => {
  const extended = {
    'R4 default': 'r4-default-read.md', 'R4 spelling': 'r4-noncanonical-binding.md', 'R4 child': 'r4-child-shell.md',
    'R4 inline': 'r4-inline-read.md', R7: 'r7-portable-prose.md', 'R3 inline': 'r3-inline-predicate-4483.md',
    'R3 value': 'r3-call-site-value.md', inline: 'inline-calls.md',
  };
  /** The fixture with `declaration` on each line that has a finding. */
  const declare = (t, name, declaration) => {
    const file = 'agents/x.md';
    const { report } = runJson(t, { ...CLEAN(), [file]: fixture(name) });
    const lines = fixture(name).split('\n');
    for (const f of report.findings) lines[f.line - 1] += declaration;
    return [report.findings.length, runJson(t, { ...CLEAN(), [file]: lines.join('\n') }).report.findings.length];
  };

  for (const [label, name] of Object.entries(extended)) {
    test(`row 29: ${label} is exempt only with a numbered declaration`, (t) => {
      const [before, after] = declare(t, name, ' # gsd-scan-ignore: #123');
      assert.ok(before > 0, name);
      assert.equal(after, 0);
      assert.ok(declare(t, name, ' # gsd-scan-ignore')[1] >= before);
    });
  }

  test('row 31: each rule has a fixture that turns it red, and each fixture is used', (t) => {
    const red = {
      R1: 'r1-unknown-verb.md', R2: 'r2-unknown-flag.md', R3: 'r3-missing-input.md', R3b: 'r3b-workstream.md',
      R4: 'r4-default-read.md', R7: 'find-4805.md', R8: 'arguments-4780.md', R9: 'r9-unreachable-workflow.md',
    };
    const places = { R8: 'commands/gsd/x.md', R9: 'gsd-core/workflows/orphan.md' };
    assert.deepEqual(Object.keys(red).sort(), lint().RULES.map((r) => r.id).sort());
    for (const [id, name] of Object.entries(red)) {
      const { report } = runJson(t, { ...CLEAN(), [places[id] ?? 'agents/x.md']: fixture(name) });
      assert.ok(report.findings.some((f) => f.rule === id), id);
    }
    const suites = ['lint-shipped-contract.test.cjs', 'shipped-call-contracts.test.cjs']
      .map((name) => fs.readFileSync(path.join(__dirname, name), 'utf8')).join('');
    assert.deepEqual(fs.readdirSync(FIXTURES).filter((name) => !suites.includes(`'${name}'`)), []);
  });
});

describe('#7875 the launcher of each call', () => {
  const judged = (t, code) => {
    const { report } = runJson(t, { ...CLEAN(), 'agents/x.md': `\`\`\`bash\n${code}\n\`\`\`\n` });
    return report.findings.map((f) => `${f.rule} ${f.reason}`);
  };

  test('a flag that the verb does not have is reported on gsd_exec as on gsd_run', (t) => {
    assert.deepEqual(judged(t, 'gsd_run capability state --nope'), ['R2 unknown_flag']);
    assert.deepEqual(judged(t, 'gsd_exec capability update --all --nope'), ['R2 unknown_flag']);
  });

  test('a verb through the launcher that the registry does not name is reported', (t) => {
    assert.deepEqual(judged(t, 'gsd_run capability update --all'), ['R1 wrong_launcher']);
    assert.deepEqual(judged(t, 'gsd_exec capability state'), ['R1 wrong_launcher']);
    assert.deepEqual(judged(t, 'gsd_exec capability update --all'), []);
    assert.deepEqual(judged(t, 'gsd_run capability state'), []);
  });
});

'use strict';

/**
 * #6053 — lint-shipped-contract R1, R2, R3 and R3b (ADR-4909 D4): shipped
 * `gsd_run` calls against the CLI registry, over fixture roots through the real
 * CLI. Rows are those of the stage 1 test matrix.
 *
 * The modules under test are loaded in a child process, so a missing rule fails
 * the row that needs it and not the whole file.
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
const AGENT = 'agents/calls.md';
const CALL_RULES = new Set(['R1', 'R2', 'R3', 'R3b']);

/** The findings of the four call rules for a clean root plus `agents/calls.md`. */
const findings = (t, text) => allFindings(t, text).filter((f) => CALL_RULES.has(f.rule));

/** Every finding for that root. */
function allFindings(t, text) {
  const dir = createTempDir('gsd-call-contracts-');
  t.after(() => cleanup(dir));
  const files = {
    'commands/gsd/resume.md': fixture('clean-command.md'),
    'gsd-core/workflows/resume.md': fixture('clean-workflow.md'),
    'gsd-core/references/note.md': '# Note\n',
    'skills/gsd-resume/SKILL.md': fixture('clean-command.md'),
    [AGENT]: text,
  };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const run = requireExited(runNode([LINT, '--json', '--root', dir]), 'lint-shipped-contract');
  return JSON.parse(run.stdout).findings;
}

const fence = (...lines) => ['```bash', ...lines, '```', ''].join('\n');
/** `rule reason line` of each finding in the fixture file. */
const short = (found) => found.map((f) => `${f.rule} ${f.reason} ${f.line}`);
const lint = (t, ...lines) => short(findings(t, fence(...lines)));

describe('#6053 R1: the verb exists (rows 2, 3)', () => {
  test('row 2: a misspelled verb is unknown_verb, with its file and line', (t) => {
    const found = findings(t, fence('gsd_run query state.jsonn'));
    assert.deepEqual(found.map((f) => [f.rule, f.reason, f.file, f.line]), [['R1', 'unknown_verb', AGENT, 2]]);
    assert.match(found[0].detail, /state\.jsonn/);
  });

  test('row 2: a misspelled word-form verb is unknown_verb', (t) => {
    assert.deepEqual(lint(t, 'gsd_run state jsonn'), ['R1 unknown_verb 2']);
    assert.deepEqual(lint(t, 'gsd_run frobnicate'), ['R1 unknown_verb 2']);
  });

  test('row 3: the dotted and the spaced form of a verb and of an alias pass', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run query state.json',
      'gsd_run state json',
      'gsd_run query verify.plan-structure p.md',
      'gsd_run verify plan-structure p.md'), []);
  });
});

describe('#6053 R2: every flag belongs to the verb (rows 4, 5)', () => {
  test('row 4: an unknown flag in each form', (t) => {
    const found = findings(t, fence(
      'Y=1',
      'gsd_run query state.json --nope v',
      'gsd_run query state.json --nope=v',
      'gsd_run query state.json ${Y:+--nope}'));
    assert.deepEqual(short(found), ['R2 unknown_flag 3', 'R2 unknown_flag 4', 'R2 unknown_flag 5']);
    for (const f of found) assert.match(f.detail, /--nope/);
  });

  test('row 5: global flags pass before and after the verb', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run --raw --cwd /x query state.json --ws name --pick a',
      'gsd_run --ws name state json --raw --pick=a'), []);
  });
});

describe('#6053 flags before the verb (rows 4, 5)', () => {
  test('an unknown one is unknown_flag, and passes nothing to the verb', (t) => {
    assert.deepEqual(lint(t, 'gsd_run --nope query state.json'), ['R2 unknown_flag 2']);
    // #7875: the verb runs under `gsd_exec`, so a `gsd_run` call shows both findings.
    assert.deepEqual(lint(t, 'gsd_run query --all capability.update'),
      ['R3 missing_required_input 2', 'R2 unknown_flag 2', 'R1 wrong_launcher 2']);
  });
});

describe('#7878 R3: --run after the verb meets a need for run', () => {
  test('both forms are accepted, and the call without the flag is missing_required_input', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run query review.fix-finish --run code-review-0123456789abcdef',
      'gsd_run query review.fix-finish --run=code-review-0123456789abcdef'), []);
    assert.deepEqual(lint(t, 'gsd_run query review.fix-finish'), ['R3 missing_required_input 2']);
  });
});

describe('#7875 which launcher a shipped call names (R1)', () => {
  test('a verb that gsd_run always refuses needs gsd_exec', (t) => {
    assert.deepEqual(lint(t, 'gsd_exec commit-docs-guard enable'), []);
    assert.deepEqual(lint(t, 'gsd_exec worktree set-baseref'), []);
    assert.deepEqual(lint(t, 'gsd_run commit-docs-guard enable'), ['R1 wrong_launcher 2']);
    assert.deepEqual(lint(t, 'gsd_run worktree set-baseref'), ['R1 wrong_launcher 2']);
  });

  test('gsd_exec takes a verb that names a write target, and no other gsd_run verb', (t) => {
    assert.deepEqual(lint(t, 'gsd_exec query effort.sync'), []);
    assert.deepEqual(lint(t, 'gsd_run query effort.sync'), []);
    assert.deepEqual(lint(t, 'gsd_exec query state.json'), ['R1 wrong_launcher 2']);
  });

  test('an unknown name after gsd_exec query in inline code is unknown_verb', (t) => {
    assert.deepEqual(short(findings(t, 'Run `gsd_exec query state.jsonn` first.\n')), ['R1 unknown_verb 1']);
    assert.deepEqual(short(findings(t, 'Run `gsd_exec query run-with-timeout` first.\n')), []);
  });

  test('a node call of gsd-exec.cjs is a launcher call', (t) => {
    const exec = 'node "$HOME/.claude/gsd-core/bin/gsd-exec.cjs"';
    assert.deepEqual(lint(t, `${exec} frobnicate`), ['R1 unknown_verb 2']);
    assert.deepEqual(lint(t, `${exec} run-with-timeout 5 -- true`), []);
    assert.deepEqual(lint(t, `${exec} query state.json`), ['R1 wrong_launcher 2']);
    assert.deepEqual(short(findings(t, 'Run `gsd-exec.cjs query state.jsonn` first.\n')), ['R1 unknown_verb 1']);
  });
});

describe('#6053 R3: every demanded input is passed (rows 6-11)', () => {
  const predicate = (flags) => `gsd_exec query check.predicate --predicate '{}' ${flags}`;

  test('row 6 (#4483): check.predicate needs its three call-site flags', (t) => {
    const noDir = findings(t, fence(predicate('--phase-number {n} --phase-req-ids {ids}')));
    assert.deepEqual(short(noDir), ['R3 missing_required_input 2']);
    assert.match(noDir[0].detail, /--phase-dir/);
    const noIds = findings(t, fence(predicate('--phase-dir {d} --phase-number {n}')));
    assert.deepEqual(short(noIds), ['R3 missing_required_input 2']);
    assert.match(noIds[0].detail, /--phase-req-ids/);
    assert.deepEqual(lint(t, predicate('--phase-dir {d} --phase-number {n} --phase-req-ids {ids}')), []);
    // #7875: the wrong launcher does not hide the missing input.
    assert.deepEqual(lint(t, "gsd_run query check.predicate --predicate '{}' --phase-number {n} --phase-req-ids {ids}"),
      ['R3 missing_required_input 2', 'R1 wrong_launcher 2']);
  });

  test('row 7: one required positional is missing only at none', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run query find-phase',
      'gsd_run query find-phase 2',
      'gsd_run query find-phase 2 3'), ['R3 missing_required_input 2']);
  });

  test('row 8: alternatives are met by either, and the finding names both', (t) => {
    const found = findings(t, fence(
      'gsd_exec capability update',
      'gsd_exec capability update some-id',
      'gsd_exec capability update --all'));
    assert.deepEqual(short(found), ['R3 missing_required_input 2']);
    assert.match(found[0].detail, /--all/);
    assert.match(found[0].detail, /positional/);
  });

  test('row 9: a conditional input is missing only when both are', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run query commit --files a',
      'gsd_run query commit "docs: x" --files a',
      'gsd_run query commit --amend --files a'), ['R3 missing_required_input 2']);
  });

  test('row 10: a required flag inside a conditional expansion counts as passed', (t) => {
    assert.deepEqual(lint(t,
      'X=d',
      'gsd_run query review-scope.select ${X:+--phase-dir "$X"}'), []);
  });

  test('row 11: inputs hidden in a bundle are not judged', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run query find-phase "$@"',
      'ARGS=1',
      'gsd_run query find-phase $ARGS',
      'gsd_exec query capability.update $ARGS'), []);
  });
});

const SENTENCE = 'Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run\'s '
  + 'arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, '
  + 'empty only when neither names one; otherwise stop.';
const GUARD = ': "${GSD_WS?}"';

describe('#6053 R3b: the workstream is forwarded and bound (rows 12-15)', () => {
  const WS = 'GSD_WS="--ws a"';
  const forward = '${GSD_WS:+--ws=${GSD_WS##* }}';
  const bare = 'gsd_run query init.execute-phase 2';
  const call = `${bare} ${forward}`;
  const U = 'unbound_workstream_forward';
  const reasons = (t, text) => findings(t, text).map((f) => f.reason);
  /** The reasons of one fence, in a file that holds the sentence. */
  const guarded = (t, ...lines) => reasons(t, `${SENTENCE}\n\n${fence(...lines)}`);

  test('row 12 (#4772): a file that holds a workstream forwards it to each dependent verb', (t) => {
    const found = findings(t, fence(WS,
      'gsd_run query agent-skills gsd-planner',
      'gsd_run query init.execute-phase 2'));
    assert.deepEqual(short(found), ['R3b missing_workstream_forward 3', 'R3b missing_workstream_forward 4']);
  });

  test('row 12: prose that reads --ws from the arguments makes the file hold a workstream', (t) => {
    const text = `Read \`--ws\` from $ARGUMENTS.\n\n${fence(bare)}`;
    assert.deepEqual(reasons(t, text), ['missing_workstream_forward']);
  });

  test('row 12: a call that forwards through another variable makes the file hold a workstream', (t) => {
    assert.deepEqual(lint(t, `${bare} --ws "$WS"`, 'gsd_run query roadmap.analyze --raw'),
      ['R3b missing_workstream_forward 3']);
  });

  test('row 13: an independent verb, and a file without a workstream, pass', (t) => {
    assert.deepEqual(lint(t, WS, 'gsd_run query generate-slug x'), []);
    assert.deepEqual(lint(t, bare), []);
  });

  test('row 14: a forwarded variable is set in the same block, before the call', (t) => {
    assert.deepEqual(lint(t, WS, call), []);
    assert.deepEqual(lint(t, call, WS), [`R3b ${U} 2`]);
    assert.deepEqual(short(findings(t, fence(WS) + fence(call))), [`R3b ${U} 5`]);
    assert.deepEqual(lint(t, `gsd_run query generate-slug x ${forward}`), [`R3b ${U} 2`]);
  });

  test('row 14: an empty value and a value that reads itself set nothing', (t) => {
    for (const own of ['GSD_WS=""', 'GSD_WS=', 'GSD_WS="$GSD_WS"', 'GSD_WS=${GSD_WS}', 'GSD_WS="${GSD_WS:-}"',
      'GSD_WS="${GSD_WS:+$GSD_WS}"']) {
      assert.deepEqual(lint(t, own, call), [`R3b ${U} 3`], own);
    }
  });

  test('row 14: the guard at the top level of the fence, before the first use', (t) => {
    for (const guard of [GUARD, ': ${GSD_WS?}', ': "${GSD_WS?set it first}"', `${GUARD} 2>/dev/null`,
      'true\n: "${GSD_WS?}"; true',
      'if [[ -z "${GSD_WS+x}" ]]; then\n  echo "no scope" >&2\n  exit 1\nfi',
      'if [ -z "${GSD_WS+x}" ]; then exit 1; fi',
      '[[ -z "${GSD_WS+x}" ]] && exit 1',
      '[ -z "${GSD_WS+x}" ] && {\n  echo no >&2\n  exit 1\n}',
      '[[ -n "${GSD_WS+x}" ]] || exit 1']) {
      assert.deepEqual(guarded(t, guard, call), [], guard);
    }
  });

  test('row 14: a guard that need not run, or cannot stop the block, is none', (t) => {
    for (const guard of [
      'X=$(: "${GSD_WS?}")',
      `${GUARD} | cat`,
      `echo x | ${GUARD}`,
      `( ${GUARD} )`,
      `${GUARD} &`,
      `f() {\n  ${GUARD}\n}`,
      `function f {\n  ${GUARD}\n}`,
      `if false; then\n  ${GUARD}\nfi`,
      `for x in $Y; do ${GUARD}; done`,
      `case $Y in a) ${GUARD} ;; esac`,
      `false && ${GUARD}`,
      `true ||\n  ${GUARD}`,
      `{ ${GUARD}; } | cat`,
      `cat <<EOF\n${GUARD}\nEOF`,
      `# ${GUARD}`,
      ': "${GSD_WS:?}"',
      `GSD_WS="\${GSD_WS:-}"\n${GUARD}`,
      '[[ -z "${GSD_WS+x}" ]] && echo no',
      'if [[ -z "${GSD_WS+x}" ]]; then echo no; fi',
      'if [[ -z "${GSD_WS+x}" ]]; then false && exit 1; fi',
      'if [[ -z "$GSD_WS" ]]; then echo; else exit 1; fi',
    ]) {
      assert.deepEqual(guarded(t, guard, call), [U], guard);
    }
    assert.deepEqual(guarded(t, call, GUARD), [U]);
  });

  test('row 14: a guard that stops nothing is none', (t) => {
    for (const guard of [
      ": '${GSD_WS?}'",
      ': \\${GSD_WS?}',
      ': "\\${GSD_WS?}"',
      '! [ -z "${GSD_WS+x}" ] && exit 1',
      'if ! [ -z "${GSD_WS+x}" ]; then exit 1; fi',
      "[ -z '${GSD_WS+x}' ] && exit 1",
      ': "${GSD_WS:=}"\n' + GUARD,
      ': "${GSD_WS=}"\n' + GUARD,
    ]) {
      assert.deepEqual(guarded(t, guard, call), [U], guard);
    }
    assert.deepEqual(guarded(t, `${call}; ${GUARD}`), [U]);
    assert.deepEqual(guarded(t, `X=$(${call}); ${GUARD}`), [U]);
    assert.deepEqual(guarded(t, `${GUARD}; ${call}`), []);
  });

  test('row 14: the last assignment before the call decides', (t) => {
    assert.deepEqual(guarded(t, GUARD, 'GSD_WS=""', call), [U]);
    assert.deepEqual(guarded(t, GUARD, 'GSD_WS="${GSD_WS:-}"', call), []);
    assert.deepEqual(lint(t, WS, 'GSD_WS=', call), [`R3b ${U} 4`]);
    assert.deepEqual(lint(t, 'GSD_WS=""', WS, call), []);
    assert.deepEqual(lint(t, 'export GSD_WS="--ws a"', call), []);
    for (const own of ['GSD_WS="${GSD_WS:=}"', ': "${GSD_WS=}"']) assert.deepEqual(lint(t, own, call), [`R3b ${U} 3`], own);
  });

  test('row 14: an assignment sets GSD_WS only at the top level of the fence', (t) => {
    for (const lines of [
      ['if true; then', WS, 'fi'], ['for x in 1; do', WS, 'done'], ['f() {', WS, '}'], [`( ${WS} )`],
      [`true && ${WS}`], [`X=$(${WS})`],
    ]) assert.deepEqual(lint(t, ...lines, call).map((f) => f.split(' ')[1]), [U], lines.join(' / '));
    assert.deepEqual(lint(t, WS, call), []);
  });

  test('row 14: unset and read after the guard set nothing', (t) => {
    for (const line of ['unset GSD_WS', 'read -r GSD_WS']) {
      assert.deepEqual(guarded(t, GUARD, line, call), [U], line);
    }
    assert.deepEqual(guarded(t, 'unset GSD_WS', GUARD, call), []);
    assert.deepEqual(guarded(t, GUARD, 'GSD_WS="${GSD_WS:+}"', call), [U]);
    assert.deepEqual(guarded(t, GUARD, 'export GSD_WS', call), []);
  });

  test('row 14: a guard after a call spread over several lines comes too late', (t) => {
    assert.deepEqual(guarded(t, `X=$(\n${call}\n); ${GUARD}`), [U]);
    assert.deepEqual(guarded(t, `${call} \\\n  --raw; ${GUARD}`), [U]);
    assert.deepEqual(guarded(t, `echo "a\nb"; ${GUARD}; ${call}`), []);
  });

  test('row 14: the last assignment of another name decides', (t) => {
    const other = `${bare} \${W:+--ws=$W}`;
    assert.deepEqual(lint(t, WS, 'W="${GSD_WS##* }"', 'W=""', other), [`R3b ${U} 5`]);
    assert.deepEqual(lint(t, WS, 'W="${GSD_WS:+}"', other), [`R3b ${U} 4`]);
    assert.deepEqual(lint(t, WS, 'W="${GSD_WS:-}"', 'W="${W##* }"', other), []);
  });

  test('row 14: one line is read in order, and a guard after unset counts', (t) => {
    assert.deepEqual(guarded(t, 'unset GSD_WS', GUARD, call), []);
    assert.deepEqual(guarded(t, `GSD_WS=""; unset GSD_WS; ${GUARD}; ${call}`), []);
    assert.deepEqual(guarded(t, GUARD, `${call}; unset GSD_WS`), []);
    assert.deepEqual(guarded(t, GUARD, `unset GSD_WS; ${call}`), [U]);
    assert.deepEqual(lint(t, `${call}; ${WS}`), [`R3b ${U} 2`]);
    assert.deepEqual(lint(t, `${WS}; ${call}; GSD_WS=""`), []);
  });

  test('row 14: another name is set only at the top level, and unset removes it', (t) => {
    const other = `${bare} \${W:+--ws=$W}`;
    const set = 'W="${GSD_WS##* }"';
    for (const lines of [['if true; then', set, 'fi'], [`( ${set} )`], [set, 'unset W']]) {
      assert.deepEqual(lint(t, WS, ...lines, other).map((f) => f.split(' ')[1]), [U], lines.join(' / '));
    }
    assert.deepEqual(lint(t, WS, set, other), []);
    assert.deepEqual(lint(t, WS, 'N=a', 'GSD_WS="${N:+--ws $N}"', call), []);
  });

  test('row 14: the unbound message names the guard', (t) => {
    assert.match(findings(t, fence(call))[0].detail, /: "\$\{GSD_WS\?\}"/);
  });

  test('row 14: a file with a guard holds the sentence', (t) => {
    assert.deepEqual(lint(t, GUARD, call), ['R3b workstream_sentence_missing 2']);
    assert.deepEqual(reasons(t, `${SENTENCE}\n\n${fence(call)}`), [U]);
  });

  test('row 14: the sentence counts only as a whole sentence in prose', (t) => {
    const after = (prose) => reasons(t, `${prose}\n\n${fence(GUARD, call)}`);
    for (const prose of [
      SENTENCE,
      `# Shells\n\nRead the line. ${SENTENCE}`,
      `- ${SENTENCE}`,
      `> ${SENTENCE}`,
      SENTENCE.replace(/ /g, '\n'),
      `<process>\n${SENTENCE}\n</process>`,
      `Intro\n<step name="a">\n${SENTENCE}`,
      `---\nname: x\n---\n${SENTENCE}`,
      `- item\n\n    ${SENTENCE}`,
    ]) assert.deepEqual(after(prose), [], prose);
    for (const prose of [
      SENTENCE.replace('every shell', 'a shell'),
      `Do not ${SENTENCE.replace('Start', 'start')}`,
      `Do not ever. Never ${SENTENCE}`,
      `Ignore this: ${SENTENCE}`,
      SENTENCE.replace('; otherwise stop.', '.'),
      `<!-- ${SENTENCE} -->`,
      `\`\`\`text\n${SENTENCE}\n\`\`\``,
      `Intro.\n\n    ${SENTENCE}`,
      `---\ndescription: ${SENTENCE}\n---`,
    ]) assert.deepEqual(after(prose), ['workstream_sentence_missing'], prose);
  });

  test('row 14: many lines of only > do not stall the check', (t) => {
    assert.deepEqual(reasons(t, `${'>\n'.repeat(20000)}\n${fence(WS, call)}`), []);
  });

  test('row 14: another name is set only from a GSD_WS that is set', (t) => {
    const other = `${bare} \${W:+--ws=$W}`;
    assert.deepEqual(lint(t, other), [`R3b ${U} 2`]);
    assert.deepEqual(lint(t, 'W=a', `${bare} \${W:+--ws} \${W:+"$W"}`), [`R3b ${U} 3`]);
    assert.deepEqual(lint(t, 'W=$(printf %s "$GSD_ARGS" | sed -n "s/.*--ws //p")', other), [`R3b ${U} 3`]);
    assert.deepEqual(lint(t, WS, 'W="${GSD_WS##* }"', other), []);
    assert.deepEqual(lint(t, 'W="${GSD_WS##* }"', other), [`R3b ${U} 3`]);
    assert.deepEqual(guarded(t, GUARD, 'W="${GSD_WS##* }"', other), []);
    assert.deepEqual(lint(t, `${bare} --ws "$W"`, `${bare} --ws=$W`), []);
  });

  test('row 15: a form that passes "--ws <name>" as the name is unstripped', (t) => {
    const V = 'R3b unstripped_workstream_forward';
    for (const word of ['${GSD_WS:+--ws=$GSD_WS}', '--ws=${GSD_WS}', '--ws "$GSD_WS"', '--ws=${GSD_WS:-}',
      '${GSD_WS:+--ws} ${GSD_WS:+"$GSD_WS"}']) {
      assert.deepEqual(lint(t, WS, `${bare} ${word}`), [`${V} 3`], word);
    }
    for (const word of ['${W:+--ws=$W}', '--ws "$W"', '${W:+$W}']) {
      const own = word === '${W:+$W}' ? 'W="${GSD_WS:+--ws=$GSD_WS}"' : 'W="${GSD_WS}"';
      assert.deepEqual(lint(t, WS, own, `${bare} ${word}`), [`${V} 4`], word);
    }
    assert.deepEqual(lint(t, WS, `${bare} \${GSD_WS:+--ws=\${GSD_WS##*[[:space:]]}}`, `${bare} --ws "\${GSD_WS##* }"`), []);
    // A variable that was stripped on the way, or is stripped where it is used.
    assert.deepEqual(lint(t, WS, 'N=${GSD_WS:-}', 'N=${N##* }', `${bare} \${GSD_WS:+--ws=\${N}}`), []);
    assert.deepEqual(lint(t, WS, 'A=$(cat .ws)', `${bare} \${A:+--ws=\${A##* }}`), [`R3b ${U} 4`]);
  });

  test('row 15: "#* " strips the flag too, and a long chain of variables does not stall', (t) => {
    assert.deepEqual(lint(t, WS, `${bare} \${GSD_WS:+--ws=\${GSD_WS#* }}`), []);
    const chain = Array.from({ length: 20000 }, (_, i) => `V${i + 1}="$V${i}$V${i}"`);
    assert.deepEqual(lint(t, WS, 'V0="${GSD_WS}"', ...chain, `${bare} --ws "$V20000"`),
      ['R3b unstripped_workstream_forward 20004']);
  });

  test('row 15: the listed forms forward', (t) => {
    assert.deepEqual(lint(t,
      WS,
      `${bare} ${forward}`,
      `${bare} --ws name`,
      `${bare} --ws=name`,
      'W="${GSD_WS:+--ws=${GSD_WS##* }}"',
      `${bare} \${W:+$W}`), []);
  });

  test('row 15: a form that reaches the CLI as one word is unsplit_workstream_forward', (t) => {
    for (const word of ['${GSD_WS:+$GSD_WS}', '$GSD_WS', '"${GSD_WS}"', '${GSD_WS:+--ws $GSD_WS}']) {
      assert.deepEqual(lint(t, WS, `${bare} ${word}`), ['R3b unsplit_workstream_forward 3'], word);
    }
    for (const own of ['W="$GSD_WS"', 'W="${GSD_WS}"']) {
      assert.deepEqual(lint(t, WS, own, `${bare} $W`), ['R3b unsplit_workstream_forward 4'], own);
    }
  });

  test('row 15: an argument that only contains the variable forwards nothing', (t) => {
    assert.deepEqual(lint(t, WS,
      'gsd_run query state.add-blocker --text "next: resume ${GSD_WS:+ $GSD_WS}"',
      'gsd_run query state.patch \'{"a":"\'"${GSD_WS:+ $GSD_WS}"\'"}\''),
    ['R3b missing_workstream_forward 3', 'R3b missing_workstream_forward 4']);
  });

  test('row 15: text a command reads out of the arguments is not the workstream', (t) => {
    assert.deepEqual(lint(t, WS,
      'DESC=$(echo "$GSD_ARGS" | sed -E \'s/--ws [a-z]+//\')',
      `gsd_run query phase.add ${forward} "$DESC"`), []);
  });

  test('row 15: the placeholder is no argument of a launcher call', (t) => {
    for (const word of ['{GSD_WS}', '--ws={GSD_WS}', '--ws {GSD_WS}']) {
      assert.deepEqual(lint(t, `${bare} ${word}`), ['R3b placeholder_in_call 2'], word);
    }
    assert.deepEqual(lint(t, '{GSD_WS} query state.json', 'gsd_run {GSD_WS} query state.json'), ['R3b placeholder_in_call 3']);
  });

  test('row 15: the placeholder in a prompt is no finding', (t) => {
    assert.deepEqual(findings(t, 'Spawn with `GSD_WS="{GSD_WS}"`.\n'), []);
    assert.deepEqual(findings(t, '```text\nGSD_WS="{GSD_WS}"\n```\n'), []);
  });

  test('row 15: an assignment of the placeholder in a shell fence is placeholder_in_call', (t) => {
    assert.deepEqual(lint(t, 'GSD_WS="{GSD_WS}"', call), ['R3b placeholder_in_call 2']);
  });

  test('row 15: ${GSD_WS} is not the placeholder', (t) => {
    assert.deepEqual(lint(t, WS, `${bare} \${GSD_WS}`), ['R3b unsplit_workstream_forward 3']);
    assert.deepEqual(lint(t, WS, `${bare} --ws=\${GSD_WS}`), ['R3b unstripped_workstream_forward 3']);
  });

  // src/active-workstream-store.cts: GSD_WORKSTREAM names the workstream, and
  // GSD_SESSION_KEY, first of the session keys, names the pointer that is read.
  test('a call whose own prefix chooses the workstream forwards nothing', (t) => {
    assert.deepEqual(lint(t,
      ': "${GSD_WS?}"',
      'GSD_SESSION_KEY=my-terminal-a gsd_run query state.json',
      'GSD_WORKSTREAM=feature-a gsd_run query state.json',
      'OTHER=1 GSD_SESSION_KEY="term-$$" gsd_run query state.json',
    ).filter((f) => f.includes('missing_workstream_forward')), []);
  });

  test('a prefix that may be empty, another variable, or the prefix of another call does not', (t) => {
    const missing = (...lines) => lint(t, ': "${GSD_WS?}"', ...lines)
      .filter((f) => f.includes('missing_workstream_forward'));
    for (const prefix of ['GSD_SESSION_KEY=', 'GSD_SESSION_KEY=""', 'GSD_WORKSTREAM="$UNSET"',
      'CODEX_THREAD_ID=a', 'GSD_PROJECT=a']) {
      assert.deepEqual(missing(`${prefix} gsd_run query state.json`), ['R3b missing_workstream_forward 3'], prefix);
    }
    for (const lines of [['GSD_WORKSTREAM=a true; gsd_run query state.json'],
      ['GSD_WORKSTREAM=a true && gsd_run query state.json']]) {
      assert.deepEqual(missing(...lines), ['R3b missing_workstream_forward 3'], lines[0]);
    }
    for (const lines of [['GSD_WORKSTREAM=a', 'gsd_run query state.json'],
      ['export GSD_WORKSTREAM=a', 'gsd_run query state.json']]) {
      assert.deepEqual(missing(...lines), ['R3b missing_workstream_forward 4'], lines[0]);
    }
  });

  test('a command in inline code that expands GSD_WS starts with the guard', (t) => {
    const forward = '${GSD_WS:+--ws=${GSD_WS##* }}';
    const spans = (command) => reasons(t, `Run \`${command}\` now.`);
    for (const command of [`gsd_run query config-set workflow.x true ${forward}`, `gsd_run query state.json ${forward}`,
      `X=$(gsd_run query state.json ${forward})`, `gsd_run query state.json ${forward}; GSD_WS=""`]) {
      assert.deepEqual(spans(command), [U], command);
    }
    for (const command of [`: "\${GSD_WS?}"; gsd_run query state.json ${forward}`,
      `GSD_WS="--ws a"; gsd_run query state.json ${forward}`,
      'gsd_run query state.json', `args="${forward}"`, 'gsd_run query state.json --ws {GSD_WS}']) {
      assert.ok(!spans(command).includes(U), command);
    }
  });

  test('a command in inline code with an argument of its own forwards the workstream', (t) => {
    const forward = '${GSD_WS:+--ws=${GSD_WS##* }}';
    const bound = `${SENTENCE}\n${fence(': "${GSD_WS?}"', `gsd_run query state.json ${forward}`)}`;
    const span = (command, file = bound) => reasons(t, `${file}\nRun \`${command}\` now.\n`);
    const M = 'missing_workstream_forward';
    assert.deepEqual(span('gsd_run query config-get workflow.use_worktrees'), [M], 'scoped, with an argument');
    assert.deepEqual(span('gsd_run query state.load\n--raw'), [M], 'a span that wraps');
    assert.deepEqual(span('gsd_run query phase-plan-index <N>'), [M], 'a placeholder argument');
    assert.deepEqual(span('gsd_run query generate-slug "a b"'), [], 'unscoped, with an argument');
    assert.deepEqual(span('gsd_run query roadmap.analyze'), [], 'a bare verb is a mention');
    assert.deepEqual(span(`: "\${GSD_WS?}"; gsd_run query state.load ${forward} --raw`), [], 'with the forward');
    assert.deepEqual(span('GSD_WORKSTREAM=a gsd_run query state.load --raw'), [], 'its own chooser');
    assert.deepEqual(span('gsd_run query state.load --raw` now. # gsd-scan-ignore: #6053 `x'), [], 'ignore comment');
    assert.deepEqual(span('gsd_run query state.load --raw', ''), [], 'a file without a workstream');
  });

  test('a forward in a bad form in inline code is reported as in a fence', (t) => {
    const span = (command) => reasons(t, `Run \`: "\${GSD_WS?}"; ${command}\` now.\n`);
    assert.deepEqual(span('gsd_run query state.load $GSD_WS --raw'), ['unsplit_workstream_forward']);
    assert.deepEqual(span('gsd_run query state.load --ws=$GSD_WS --raw'), ['unstripped_workstream_forward']);
  });
});

describe('#6053 variables that hold flags (row 11)', () => {
  test('a flag variable is not a positional, and may hold any flag', (t) => {
    assert.deepEqual(lint(t,
      'WAVE_PARAM=""',
      'gsd_run query find-phase $WAVE_PARAM',
      'gsd_run query find-phase ${WAVE_PARAM} 2',
      'gsd_run query review-scope.select $MVP_FLAG_ARG'), ['R3 missing_required_input 3']);
  });

  test('a flag variable or a bundle stays one in its guarded spellings', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run query find-phase ${WAVE_PARAM:+$WAVE_PARAM}',
      'gsd_run query find-phase ${WAVE_PARAM:-} 2',
      'gsd_run query find-phase ${ARGS:-}',
      'gsd_exec query capability.update ${ARGS:+$ARGS}'), ['R3 missing_required_input 2']);
  });
});

describe('#6053 exemption, mentions and robustness (rows 16, 17, 25)', () => {
  test('row 16: a tracked declaration on the last line exempts a continued call', (t) => {
    assert.deepEqual(lint(t, 'gsd_run query state.jsonn \\', '  --raw # gsd-scan-ignore: #6053'), []);
    assert.deepEqual(lint(t, 'gsd_run query state.jsonn \\', '  --raw', 'true # gsd-scan-ignore: #6053'), ['R1 unknown_verb 2']);
  });

  test('row 25: a line over 20,000 characters is a finding, not a scan', (t) => {
    const found = allFindings(t, `${'Store '.repeat(4000)}\n`);
    assert.deepEqual(found.map((f) => `${f.rule} ${f.reason} ${f.line}`), ['R4 overlong_line 1']);
  });

  test('row 16: a tracked declaration exempts its line, an untracked one does not', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run query state.jsonn # gsd-scan-ignore: #6053',
      'gsd_run query state.jsonn # gsd-scan-ignore'), ['R1 unknown_verb 3']);
  });

  test('row 17: mentions and names built at run time are not judged', (t) => {
    const text = `Run \`gsd_run query phase\` when asked.\n\n${fence(
      'gsd_run {placeholder} 2',
      'gsd_run "$@"',
      'VERB=json',
      'gsd_run query "state.$VERB"',
      'gsd_run state "$VERB"',
      'gsd_run "$VERB" x')}`;
    assert.deepEqual(findings(t, text), []);
  });

  test('row 25: CRLF reads as LF, an empty file has no finding, an open fence is left to R7', (t) => {
    const text = fence('gsd_run query state.jsonn');
    assert.deepEqual(short(findings(t, text.replace(/\n/g, '\r\n'))), short(findings(t, text)));
    assert.deepEqual(findings(t, ''), []);
    assert.doesNotThrow(() => findings(t, '```bash\ngsd_run query state.json\n'));
  });
});

describe('#6053 each call rule has a fixture that drives it red (ADR-4909)', () => {
  const rows = [
    ['r1-unknown-verb.md', ['R1 unknown_verb']],
    ['r2-unknown-flag.md', ['R2 unknown_flag']],
    ['r3-missing-input.md', ['R3 missing_required_input']],
    ['r3b-workstream.md', ['R3b missing_workstream_forward', 'R3b placeholder_in_call', 'R3b unbound_workstream_forward',
      'R3b unsplit_workstream_forward', 'R3b unstripped_workstream_forward', 'R3b workstream_sentence_missing']],
  ];
  for (const [name, expected] of rows) {
    test(name, (t) => {
      const found = findings(t, fixture(name));
      assert.deepEqual([...new Set(found.map((f) => `${f.rule} ${f.reason}`))].sort(), expected);
    });
  }
});

describe('#6053 R5 and R6: an installed text names only installed files', () => {
  /**
   * The dangling paths of `text`, installed as a workflow of a claude tree below a fake home
   * (`local`: below the project). `files` are further files, by their path below the base.
   */
  function dangling(t, text, { local = false, files = {} } = {}) {
    const { judgeInstalled } = require('../scripts/installed-refs.cjs');
    const base = createTempDir('gsd-installed-refs-');
    t.after(() => cleanup(base));
    const home = path.join(base, 'home');
    const project = path.join(base, 'project');
    const configDir = path.join(local ? project : home, '.claude');
    const at = path.relative(base, path.join(configDir, 'gsd-core', 'workflows', 'resume.md'));
    const written = Object.entries({ ...files, [at]: text }).map(([rel, body]) => {
      fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
      fs.writeFileSync(path.join(base, rel), body);
      return path.join(base, rel);
    });
    fs.mkdirSync(project, { recursive: true });
    return judgeInstalled({
      files: written,
      roots: { base, home, project, configDir },
      isCorpus: () => false,
      isUnread: () => false,
    }).dangling.filter((f) => f.file === path.join(base, at)).map((f) => `${f.reason} ${f.line} ${f.raw}`);
  }

  test('each rule has a fixture that fails it', (t) => {
    assert.deepEqual(dangling(t, fixture('r5-dangling-ref.md')),
      ['dangling_ref 3 ~/.claude/gsd-core/references/no-such-note.md']);
    assert.deepEqual(dangling(t, fixture('r6-dangling-file.md')), [
      'dangling_file 3 $HOME/.claude/gsd-core/templates/no-such-template.md',
      'dangling_file 6 $HOME/.claude/gsd-core/bin/gsd-tools.cjs',
    ]);
  });

  test('#4841 and #4783: the text as it was then is a finding', (t) => {
    assert.deepEqual(dangling(t, fixture('regression-4841.md')),
      ['dangling_ref 3 gsd-core/references/planner-antipatterns.md']);
    assert.deepEqual(dangling(t, fixture('regression-4783.md')), ['dangling_file 3 continuation-prompt.md']);
  });

  test('#4772 and #4483: the text as it was then drives the call rules red', (t) => {
    assert.deepEqual(short(findings(t, fixture('regression-4772.md'))),
      ['R3b missing_workstream_forward 4', 'R3b missing_workstream_forward 5']);
    // #7875: the text of then calls the verb through `gsd_run`, so that finding is correct too.
    assert.deepEqual(short(findings(t, fixture('regression-4483.md'))),
      ['R3 missing_required_input 4', 'R1 wrong_launcher 4']);
  });

  test('every judged spelling of an installed file passes', (t) => {
    const files = { 'home/.claude/gsd-core/references/a.md': '', 'home/.claude/gsd-core/bin/gsd-tools.cjs': '',
      'home/.claude/gsd-core/templates/b-c.md': '', 'home/.claude/gsd-core/workflows/note.md': '',
      'project/.claude/gsd-core/references/a.md': '' };
    assert.deepEqual(dangling(t, [
      '@~/.claude/gsd-core/references/a.md',
      '@$HOME/.claude/gsd-core/references/a.md',
      '@./.claude/gsd-core/references/a.md',
      '@.claude/gsd-core/references/a.md',
      'Read references/a.md, templates/b-c.md and the b-c.md template.',
      'Read `${CLAUDE_SKILL_DIR}/note.md` and gsd-core/references/a.md.',
      'node "$HOME/.claude/gsd-core/bin/gsd-tools.cjs" query state.json',
    ].join('\n'), { files }), []);
  });

  test('a path the run builds, a file of the project, an example and a declared line are no finding', (t) => {
    assert.deepEqual(dangling(t, [
      '@gsd-core/references/{name}.md and ~/.claude/gsd-core/workflows/<name>.md',
      'Read "$DIR"/templates/x.md and ${ROOT}/gsd-core/references/x.md.',
      'Write `.planning/templates/x.md`, then @.planning/references/y.md.',
      'Write `gsd-core/references/own.md`, then read gsd-core/references/own.md.',
      'For example `@gsd-core/references/made-up.md`.',
      '## Example', '', '`gsd-core/workflows/made-up.md` found.',
      '## Rules', '',
      '@./.claude/CLAUDE.md and src/templates/page.md',
      'gsd-core/references/gone.md # gsd-scan-ignore: #6053',
    ].join('\n')), []);
  });

  test('only a redirect on the same line, or a verb, says that the text writes the file', (t) => {
    const named = (n) => `gsd-core/references/w${n}.md`;
    const lines = [`</files> ${named(1)}`, `<br > ${named(2)}`, `> ${named(3)}`, `then -> ${named(4)}`,
      '<step>', named(5), `echo x > ${named(6)}`, `node x.cjs 2>>"${named(7)}"`, `Write \`${named(8)}\``,
      ...[6, 7, 8].map((n) => `Read ${named(n)}.`)];
    assert.deepEqual(dangling(t, lines.join('\n')).map((f) => f.split(' ')[2]), [1, 2, 3, 4, 5].map(named));
  });

  test('a heredoc or an input redirect before the > is no tag', (t) => {
    const named = (n) => `gsd-core/references/w${n}.md`;
    assert.deepEqual(dangling(t, [`cat <<EOF > ${named(1)}`, `sort <in.txt > ${named(2)}`, `Read ${named(1)}.`,
      `Read ${named(2)}.`].join('\n')), []);
    assert.deepEqual(dangling(t, `<step name="x"> ${named(3)}`), [`dangling_file 1 ${named(3)}`]);
  });

  test('#7826: after "as" or "in" a name that does not end its clause is a model the text reads', (t) => {
    const gone = 'templates/gone.md';
    for (const text of [`Write the summary as \`${gone}\` shows.`, `Save it in the shape of \`${gone}\`.`,
      `Save it in \`${gone}\` format.`]) {
      assert.deepEqual(dangling(t, text), [`dangling_file 1 ${gone}`], text);
    }
  });

  test('#7826: a name that ends its clause, or follows "to" or the verb, is written', (t) => {
    for (const text of ['Save it as `templates/gone.md`.', 'Save it as templates/gone.md',
      'Write the summary in `templates/gone.md`, then commit.', 'Write the plan to `templates/gone.md` and commit it.',
      'Save the prompt in foo-prompt.md']) {
      assert.deepEqual(dangling(t, text), [], text);
    }
  });

  test('inline code in three backticks at the start of a line opens no fence', (t) => {
    const text = ['## Rules', '```x``` is code.', '## Examples', '`gsd-core/references/made-up.md` holds it.'].join('\n');
    assert.deepEqual(dangling(t, text), []);
  });

  test('a comment in a fence is no heading', (t) => {
    const text = ['## Rules', '```bash', '# Example', '```', '`gsd-core/references/made-up.md` holds it.'].join('\n');
    assert.deepEqual(dangling(t, text), ['dangling_file 5 gsd-core/references/made-up.md']);
  });

  test('a local install that names the home copy is a finding', (t) => {
    assert.deepEqual(dangling(t, '@$HOME/.claude/gsd-core/references/a.md', {
      local: true, files: { 'project/.claude/gsd-core/references/a.md': '' },
    }), ['dangling_ref 1 $HOME/.claude/gsd-core/references/a.md']);
  });

  const TDD = { 'home/.claude/gsd-core/references/tdd.md': '' };

  test('#6055: a pointer that continues past a file name, or has none, is read whole', (t) => {
    const pointer = (tail) => `~/.claude/gsd-core/references/${tail}`;
    assert.deepEqual(dangling(t, fixture('r5-pointer-shapes.md'), { files: TDD }),
      ['tdd.md/xx/yy', 'foo', 'foo.md_bak', '+x.md', 'é.md'].map((tail, at) => `dangling_ref ${at + 3} ${pointer(tail)}`));
  });

  test('#6055: a directory is no file, for a pointer and for a named file', (t) => {
    const files = { 'home/.claude/gsd-core/references/d.md/inner.md': '' };
    assert.deepEqual(dangling(t, '@~/.claude/gsd-core/references/d.md\nRead $HOME/.claude/gsd-core/references/d.md.', { files }), [
      'dangling_ref 1 ~/.claude/gsd-core/references/d.md',
      'dangling_file 2 $HOME/.claude/gsd-core/references/d.md',
    ]);
  });

  test('#6055: every @ line of an execution context is judged, and only its first word', (t) => {
    assert.deepEqual(dangling(t, fixture('r5-execution-context.md')), [
      'dangling_ref 4 nope.md',
      'dangling_ref 5 ~/.claude/other/x.md',
      'dangling_ref 6 ~/.claude/gsd-core/workflows/nope',
      'dangling_ref 9 also-nope.md',
    ]);
  });

  test('#6055: punctuation, packages, addresses, placeholders and project files are no finding', (t) => {
    const ref = '@~/.claude/gsd-core/references/tdd.md';
    assert.deepEqual(dangling(t, [
      `${ref}.`, `\`${ref}\``, `(${ref})`, `**${ref}**`, `${ref}, then ${ref}; or ${ref}:`,
      `<execution_context>${ref}</execution_context>`,
      'npm i @scope/package @gsd-build/sdk @opengsd/gsd-core', 'mail bot@gsd-core.dev/x',
      '@{path} @<file> @~/.claude/gsd-core/references/*', '@.planning/PROJECT.md @.planning/phases',
    ].join('\n'), { files: TDD }), []);
  });

  test('#6055: a -prompt.md name that no install holds is a finding (#4783)', (t) => {
    assert.deepEqual(dangling(t, fixture('r6-prompt-name.md')), ['dangling_file 3 continuation-prompt.md']);
  });

  test('#6055: a prompt the text writes to a run directory is no finding', (t) => {
    assert.deepEqual(dangling(t, [
      'Write to a temp file: `{run_dir}/gsd-review-prompt.md`',
      'cat plans.md >> "${RUN_DIR}/gsd-review-prompt.md"',
      'Every lane receives `gsd-review-prompt.md` whole.',
    ].join('\n')), []);
  });

  const context = (...pointers) => ['<execution_context>', ...pointers, '</execution_context>'].join('\n');
  const rawsOf = (found) => found.map((f) => f.split(' ')[2]);

  test('#6055: a pointer of an execution context ends at a blank and names a file inside the install', (t) => {
    const up = '../'.repeat(20);
    const outside = ['@/etc/hosts', `@~/.claude/gsd-core/${up}etc/hosts`];
    const built = ['@~/.claude/gsd-core/references/{name}.md', '@~/.claude/gsd-core/references/*.md',
      '@$X/references/tdd.md', '@.planning/PROJECT.md'];
    const glued = ['@~/.claude/gsd-core/references/tdd.md,nope', '@~/.claude/gsd-core/references/tdd.md)x'];
    const pointers = [...outside, ...built, ...glued];
    assert.deepEqual(rawsOf(dangling(t, context(...pointers), { files: TDD })), pointers.map((p) => p.slice(1)));
  });

  test('#6055: a pointer that goes on after a stop character is not whole', (t) => {
    const ref = '~/.claude/gsd-core/references/tdd.md';
    const tails = [',nope', '\\xx', '|x', ')x', '(x)', ';x'];
    assert.deepEqual(dangling(t, tails.map((tail) => `@${ref}${tail}`).join('\n'), { files: TDD }),
      tails.map((tail, at) => `dangling_ref ${at + 1} ${ref}${tail}`));
    assert.deepEqual(dangling(t, [`@${ref}, then`, `(@${ref})`, `(see @${ref}).`, `\`@${ref}\``,
      `@${ref},@${ref}`, `[@${ref}](x)`, `| @${ref}|`].join('\n'), { files: TDD }), []);
  });

  test('#6055: only a tag alone on its line opens an execution context', (t) => {
    assert.deepEqual(dangling(t, 'Read the files of the <execution_context> block.\n@nope.md'), []);
    assert.deepEqual(dangling(t, '<execution_context> lists them:\n@nope.md'), []);
    assert.deepEqual(rawsOf(dangling(t, context('@nope.md'))), ['nope.md']);
  });

  test('#6055: a file that the text says it writes to or saves as is no finding', (t) => {
    assert.deepEqual(dangling(t, [
      'Then write it to continuation-prompt.md and use continuation-prompt.md as the prompt.',
      'Save the prompt as foo-prompt.md, then start a run with foo-prompt.md.',
    ].join('\n')), []);
    assert.deepEqual(rawsOf(dangling(t, 'Create it according to references/gone.md.\nWrite the plan.\nSend it as gone-prompt.md')),
      ['references/gone.md', 'gone-prompt.md']);
  });

  test('#6055: a context closes at its closing tag and may open on the line of its first pointer', (t) => {
    for (const lines of [
      ['<execution_context>@nope.md</execution_context>'],
      ['<execution_context> <!-- inlined -->', '@nope.md', '</execution_context>'],
      ['<execution_context><!-- inlined -->@nope.md</execution_context>'],
    ]) assert.deepEqual(rawsOf(dangling(t, lines.join('\n'))), ['nope.md'], lines[0]);
    assert.deepEqual(dangling(t, '<execution_context>\n</execution_context> ends it\n@nope.md'), []);
    assert.deepEqual(dangling(t, '<execution_context>\n</execution_context><!-- end -->\n@nope.md'), []);
  });

  test('#6055: a pointer of an execution context is a finding even when the text writes the file', (t) => {
    const ref = '~/.claude/gsd-core/references/gone.md';
    assert.deepEqual(dangling(t, `${context(`@${ref}`)}\nWrite ${ref} first.`), [`dangling_ref 2 ${ref}`]);
  });

  test('#6055: a line that forbids the write does not write the file', (t) => {
    for (const verb of ['Never write', 'Do not write', 'do not save', 'Do **not** create', "Don't write"]) {
      assert.deepEqual(rawsOf(dangling(t, `${verb} gone-prompt.md.`)), ['gone-prompt.md'], verb);
    }
    assert.deepEqual(dangling(t, 'Save the prompt in foo-prompt.md, then start a run with foo-prompt.md.'), []);
  });

  test('#6055: each way of saying no, in any case and with either apostrophe', (t) => {
    for (const verb of ['Do NOT write', 'You must not save', 'You cannot create', 'CANNOT write', 'Never ever write',
      'Don’t write', "DON'T save", 'You should Not create']) {
      assert.deepEqual(rawsOf(dangling(t, `${verb} references/gone.md.`)), ['references/gone.md'], verb);
    }
  });

  test('a leaner profile that holds the text and not the file is named', (t) => {
    const check = require('../scripts/lint-install-rewrite.cjs');
    const { MANIFEST_PATH } = require('../scripts/gen-install-manifest.cjs');
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const base = createTempDir('gsd-installed-refs-');
    t.after(() => cleanup(base));
    const home = path.join(base, 'home');
    const configDir = path.join(home, '.claude');
    const files = {
      'gsd-core/VERSION': '1\n',
      'gsd-core/workflows/profile-user.md': '@$HOME/.claude/agents/gsd-user-profiler.md\n',
      'agents/gsd-user-profiler.md': '',
    };
    const written = Object.entries(files).map(([rel, body]) => {
      const file = path.join(configDir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
      return file;
    });
    const found = check.referenceFindings(written, { base, home, project: path.join(base, 'project'), configDir },
      { manifest, runtime: 'claude', scope: 'global', profile: 'full' });
    assert.deepEqual(check.describeReferences(found), [
      'home/.claude/gsd-core/workflows/profile-user.md:1: dangling_ref $HOME/.claude/agents/gsd-user-profiler.md '
        + 'is not installed in claude/global/core, claude/global/standard',
    ]);
  });
});

describe('#6053 a Codex local install names its own payload', () => {
  const PREFIX = '/w/my project/.codex/';
  const call = 'node "$HOME/.codex/gsd-core/bin/gsd-tools.cjs" query state.json';
  const kept = [
    'CODEX_HOME="${CODEX_HOME:-$HOME/.codex}" cat "${CODEX_HOME:-$HOME/.codex}/gsd-core/VERSION"',
    'Set it in $HOME/.codex/config.toml, ~/.codex/agents/x.toml or $HOME/.codex/gsd-local-patches.',
  ].join('\n');

  test('both spellings and a path with a space, in skills, agents and the payload', () => {
    const { retargetCodexLocalPayload, convertClaudeAgentToCodexAgent } = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
    const text = `${call}\n@~/.codex/gsd-core/references/gates.md\n${kept}`;
    const want = `node "${PREFIX}gsd-core/bin/gsd-tools.cjs" query state.json\n@${PREFIX}gsd-core/references/gates.md\n${kept}`;
    assert.equal(retargetCodexLocalPayload(text, PREFIX), want);
    const agent = convertClaudeAgentToCodexAgent('Run `gsd-tools query state.json`.', false, { pathPrefix: PREFIX });
    assert.equal(agent, `Run \`node "${PREFIX}gsd-core/bin/gsd-tools.cjs" query state.json\`.`);
  });

  test('a default inside ${…} of our own file is retargeted, and a global install is unchanged', () => {
    const { retargetCodexLocalPayload, convertClaudeAgentToCodexAgent } = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
    assert.equal(retargetCodexLocalPayload('"${TOOLS:-$HOME/.codex/gsd-core/bin/gsd-tools.cjs}"', PREFIX),
      `"\${TOOLS:-${PREFIX}gsd-core/bin/gsd-tools.cjs}"`);
    // A relative prefix leaves a shell default alone: it would resolve against the working directory.
    assert.equal(retargetCodexLocalPayload('"${TOOLS:-$HOME/.codex/gsd-core/x}"', '.codex/'), '"${TOOLS:-$HOME/.codex/gsd-core/x}"');
    assert.equal(retargetCodexLocalPayload(`${call}\n${kept}`, null), `${call}\n${kept}`);
    const source = 'Run `gsd-tools query state.json`.';
    assert.equal(convertClaudeAgentToCodexAgent(source, true, { pathPrefix: '/elsewhere/.codex/' }),
      convertClaudeAgentToCodexAgent(source));
  });
});

describe('#6053 a re-staged Kimi agent keeps the path of a file', () => {
  test('only a bare mention of the gsd-core folder is replaced', () => {
    const { neutralizeKimiAgentPrompt } = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
    assert.equal(neutralizeKimiAgentPrompt('Read ~/.claude/gsd-core when needed.\n@~/.claude/gsd-core/references/a.md\n'
      + '$HOME/.claude/gsd-core/bin\n$HOME/.claude/gsd-core.'),
    'Read GSD core when needed.\n@~/.claude/gsd-core/references/a.md\n$HOME/.claude/gsd-core/bin\nGSD core.');
  });
});

describe('#6055 the call rules read call-site values and inline code (matrix 10-12, 15, 16, 18)', () => {
  const gate = (flags) => `gsd_exec query check.predicate --predicate '{}' ${flags}`;
  const ALL = { 'phase-dir': '"${PHASE_DIR}"', 'phase-number': '"${PHASE_NUMBER}"', 'phase-req-ids': '"${PHASE_REQ_IDS}"' };
  const passed = (skip) => Object.entries(ALL).filter(([flag]) => flag !== skip).map(([f, v]) => `--${f} ${v}`).join(' ');
  const span = (command) => `Run \`${command}\` now.\n`;

  test('row 10 (#4483): a predicate gate in inline code passes all three flags', (t) => {
    for (const flag of Object.keys(ALL)) {
      const found = findings(t, span(gate(passed(flag))));
      assert.deepEqual(short(found), ['R3 missing_required_input 1'], flag);
      assert.match(found[0].detail, new RegExp(`--${flag}`));
    }
    assert.deepEqual(findings(t, span(gate(passed()))), []);
    assert.deepEqual(short(findings(t, fixture('r3-inline-predicate-4483.md'))), ['R3 missing_required_input 3']);
  });

  test('row 11: an empty call-site value is not passed, another verb may take one', (t) => {
    for (const empty of ['--phase-dir ""', "--phase-dir ''"]) {
      assert.deepEqual(lint(t, gate(`${passed('phase-dir')} ${empty}`)), ['R3 missing_required_input 2'], empty);
    }
    assert.deepEqual(lint(t, 'gsd_run query config-get x --default ""'), []);
  });

  test('row 12: a whole variable is the one named like its flag', (t) => {
    const number = (value) => lint(t, 'PHASE_DIR=d PHASE_NUMBER=1', gate(`${passed('phase-number')} --phase-number ${value}`));
    assert.deepEqual(number('"${PHASE_DIR}"'), ['R3 missing_required_input 3']);
    for (const ok of ['"${PHASE_NUMBER}"', '"$PHASE_NUMBER"', '{phase_number}', '"$(echo 1)"']) {
      assert.deepEqual(number(ok), [], ok);
    }
    assert.deepEqual(short(findings(t, fixture('r3-call-site-value.md'))),
      ['R3 missing_required_input 4', 'R3 missing_required_input 4']);
  });

  test('row 15: inline code with an argument is judged by R1, R2 and R3', (t) => {
    assert.deepEqual(short(findings(t, fixture('inline-calls.md'))),
      ['R1 unknown_verb 3', 'R2 unknown_flag 4', 'R3 missing_required_input 5']);
  });

  test('row 16: a mention in inline code is not judged, apart from its name', (t) => {
    assert.deepEqual(short(findings(t, span('gsd_run query state.jsonn'))), ['R1 unknown_verb 1']);
    for (const command of [
      'gsd_run query find-phase', 'gsd_run state', 'gsd_run query check ...',
      'gsd_run query graphify …', 'gsd_run query state.json --nope x ...', 'gsd_run query init.<workflow> 2',
      'gsd_run query\nfind-phase', 'gsd_run query find-phase <phase>',
    ]) assert.deepEqual(findings(t, span(command)), [], command);
  });

  test('row 18: a quoted value that starts with -- and holds a blank is a value', (t) => {
    const call = 'gsd_run query config-set k "--auto --analyze"';
    assert.deepEqual(lint(t, call), []);
    assert.deepEqual(findings(t, span(call)), []);
    // The CLI stores the word after the key, so it is the value; a word after that is a flag.
    assert.deepEqual(lint(t, 'gsd_run query config-set k "--auto"'), []);
    assert.deepEqual(lint(t, 'gsd_run query config-set k v --auto'), ['R2 unknown_flag 2']);
  });
});

describe('#6055 a call-site value, an ellipsis and a call outside code (matrix 10-16)', () => {
  const IDS = '--phase-number "${PHASE_NUMBER}" --phase-req-ids "${PHASE_REQ_IDS}"';
  const call = `gsd_exec query check predicate --predicate p ${IDS}`;
  const full = `${call} --phase-dir "\${PHASE_DIR}"`;

  test('row 12: a call-site flag takes its own variable, a placeholder or a substitution, and nothing else', (t) => {
    const R3 = ['R3 missing_required_input 2'];
    for (const bad of ['--phase-dir', '--phase-dir ""', '--phase-dir "  "', '--phase-dir "${A}x"', '--phase-dir "${PHASE_DIR:-}"',
      '--phase-dir "$OTHER"', '--phase-dir d', '--phase-dir $PHASE_DIR', '--phase-dir "$(a)$(b)"',
      '${PHASE_DIR:+--phase-dir "$PHASE_DIR"}']) {
      assert.deepEqual(lint(t, `${call} ${bad}`), R3, bad);
    }
    assert.deepEqual(lint(t, `gsd_exec query check predicate --predicate p --phase-dir ${IDS}`), R3);
    for (const ok of ['--phase-dir "${PHASE_DIR}"', '--phase-dir "{phase_dir}"',
      '--phase-dir {phase_dir}', '--phase-dir "<phase_dir>"', '--phase-dir "$(ls -d x)"']) {
      assert.deepEqual(lint(t, `${call} ${ok}`), [], ok);
    }
    // The CLI takes no `=` form of this flag.
    assert.deepEqual(lint(t, `${call} --phase-dir="$PHASE_DIR"`), ['R2 unknown_flag 2']);
  });

  test('row 16: only a whole word that is an ellipsis counts, and after a flag it is that flag\'s value', (t) => {
    const span = (command) => `Run \`${command}\` now.\n`;
    const create = (tail) => span(`gsd_run query worktree.create --manifest x ${tail}`);
    const elided = '--agent-id ... --path ... --branch ... --base ...';
    assert.deepEqual(short(findings(t, create(elided))), ['R3 missing_required_input 1']);
    assert.deepEqual(findings(t, create(`--root ... ${elided}`)), []);
    assert.deepEqual(findings(t, create('--agent-id a ...')), []);
    assert.deepEqual(short(findings(t, span('gsd_run query find-phase \'{"a":"..."}\' --nope x'))), ['R2 unknown_flag 1']);
  });

  test('row 10: a verb with call-site flags is judged wherever a line writes the call', (t) => {
    const places = {
      'a text fence': [`\`\`\`text\n${call}\n\`\`\`\n`, 2],
      'an untagged fence': [`\`\`\`\n${call}\n\`\`\`\n`, 2],
      prose: [`Run ${call} now\n`, 1],
      'a code tag': [`<code>${call}</code>\n`, 1],
      'a continued line': [`\`\`\`text\ngsd_exec query check predicate \\\n  --predicate p ${IDS}\n\`\`\`\n`, 2],
      'a code span, once': [`\`${call}\`\n`, 1],
    };
    for (const [place, [text, line]] of Object.entries(places)) {
      assert.deepEqual(short(findings(t, text)), [`R3 missing_required_input ${line}`], place);
    }
    for (const text of [`<code>${full}</code> and more\n`, `\`${full}\`\n`, 'Then gsd_exec check predicate\n']) {
      assert.deepEqual(findings(t, text), [], text);
    }
    assert.deepEqual(short(findings(t, 'Run gsd_run query no.such-verb now\n')), ['R1 unknown_verb 1']);
  });
});

describe('#6055 a sentence is no call, and a quoted value is what the shell passes (matrix 10, 12)', () => {
  const IDS = '--phase-number "${PHASE_NUMBER}" --phase-req-ids "${PHASE_REQ_IDS}"';
  const call = `gsd_exec query check predicate --predicate p ${IDS}`;
  const full = `${call} --phase-dir "\${PHASE_DIR}"`;
  const R3 = ['R3 missing_required_input'];
  const found = (t, text) => findings(t, text).map((f) => `${f.rule} ${f.reason}`);

  test('row 10: words, sentence marks and wrapped lines of prose', (t) => {
    for (const text of ['Use the gsd_exec check predicate verb.\n', `\`\`\`text\ngsd_exec check predicate decides\n\`\`\`\n`,
      `Run ${full}.\n`, `Run ${full}. Then stop.\n`, `Run ${full}, then stop.\n`,
      `Run ${call}\n--phase-dir "\${PHASE_DIR}" now\n`]) {
      assert.deepEqual(found(t, text), [], text);
    }
    assert.deepEqual(found(t, `Run ${call}\n\n--phase-dir "\${PHASE_DIR}"\n`), R3);
    assert.deepEqual(found(t, 'Run gsd_exec check predicate\n--predicate p now\n'), [...R3, ...R3, ...R3]);
  });

  test('row 12: only a double-quoted, unescaped variable is the variable, and a shell fence has no ellipsis', (t) => {
    const gate = (value) => fence(`${call} --phase-dir ${value}`);
    for (const bad of ["'${PHASE_DIR}'", "'$PHASE_DIR'", '"\\${PHASE_DIR}"', '\\$PHASE_DIR', "'$(pwd)'", '...',
      '"$(echo \')\')$(x)"']) {
      assert.deepEqual(found(t, gate(bad)), R3, bad);
    }
    assert.deepEqual(found(t, fence(`${call} --phase-dir='$PHASE_DIR'`)), [...R3, 'R2 unknown_flag']);
    for (const ok of ['"${PHASE_DIR}"', '"$PHASE_DIR"', '"$(pwd)"', '"$(echo \')\')"', '"$(echo ")")"']) {
      assert.deepEqual(found(t, gate(ok)), [], ok);
    }
    assert.deepEqual(found(t, fence(`R=$(${full})`)), []);
    assert.deepEqual(found(t, `\`${call} --phase-dir ...\`\n`), []);
  });
});

describe('#6055 each absorbed issue the call rules express has a regression (matrix 32)', () => {
  const rows = [['#4483', 'regression-4483.md'], ['#4483', 'r3-inline-predicate-4483.md'], ['#4772', 'regression-4772.md']];
  for (const [issue, name] of rows) {
    test(`${issue}: ${name}`, (t) => assert.notDeepEqual(findings(t, fixture(name)), []));
  }
});

describe('#6055 one row for each absorbed install and registration issue', () => {
  const { buildManifest, findDuplicateComponents } = require('../scripts/gen-install-manifest.cjs');
  const kinds = (problems) => problems.map((p) => p.kind);

  test('#4859: a runtime message that spells another runtime\'s form is a finding', async () => {
    const check = require('../scripts/lint-install-rewrite.cjs');
    const surfaces = [{ label: 'health rule', render: () => ['Run /gsd-quick to repair'] }];
    assert.deepEqual(await check.compiledFindings(surfaces, ['codex'], new Set(['quick'])),
      [{ runtime: 'codex', path: 'health rule', line: 1, found: '/gsd-quick', expected: '$gsd-quick' }]);
  });

  test('#4860: a command and a skill over one workflow are a duplicate registration', () => {
    const plugin = path.join(__dirname, 'fixtures', 'install-manifest', 'plugin-double', '.claude-plugin', 'plugin.json');
    assert.deepEqual(kinds(buildManifest({ pluginManifestPath: plugin }).problems), ['duplicate_registration']);
  });

  test('#4855: two agent files with one name in one directory are a duplicate registration', () => {
    const agent = (name) => ({ cell: 'claude/global/full', dest: `<CONFIG_DIR>/agents/${name}.md`, mode: 'copy',
      transform: 'none', source: '---\nname: gsd-x\n---\n' });
    assert.deepEqual(kinds(findDuplicateComponents([agent('a'), agent('b')], { readSource: (text) => text })),
      ['duplicate_registration']);
  });
});

describe('#6055 the deleted scans are gone from lint:ci', () => {
  const { scripts } = require('../package.json');
  const all = Object.values(scripts).join(' && ');

  test('no script runs a deleted lint, and the contract check runs once in lint:ci', () => {
    for (const gone of ['lint-phase-arg-assignment', 'lint-portable-grep', 'lint-portable-timeout']) {
      assert.ok(!all.includes(gone), gone);
    }
    const reached = (name) => scripts[name].split('&&').flatMap((part) => {
      const [, nested] = /^\s*npm run ([\w:-]+)\s*$/.exec(part) ?? [];
      return nested ? reached(nested) : [part.trim()];
    });
    assert.equal(reached('lint:ci').filter((part) => part === 'node scripts/lint-shipped-contract.cjs').length, 1);
  });
});

describe('#7854 the CLI\'s parser judges a shipped call (matrix 1-12)', () => {
  const { parseNamedArgs } = require('../gsd-core/bin/lib/command-arg-projection.cjs');
  const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');

  const rows = [
    ['row 1: a flag that a substitution echoes', 'r2-flag-from-substitution.md', 'R2 unknown_flag 4'],
    ['row 2: a flag that a variable holds', 'r2-flag-from-variable.md', 'R2 unknown_flag 5'],
    ['row 3: a surplus word', 'r2-surplus-word.md', 'R2 surplus_word 4'],
    ['row 4: a flag without its value', 'r3-flag-without-value.md', 'R3 missing_required_input 4'],
  ];
  for (const [label, name, finding] of rows) {
    test(label, (t) => assert.deepEqual(short(findings(t, fixture(name))), [finding]));
  }

  test('rows 5 and 6 (#7824): the lint and the parser refuse the same words', (t) => {
    // The words as a shell text and as the argv the shell makes of them.
    const cases = [
      ['', []],
      ['--phase 1', ['--phase', '1']],
      ['--phase=1', ['--phase=1']],
      ['--phase "a b"', ['--phase', 'a b']],
      ['--phase "--x"', ['--phase', '--x']],
      ["--rationale '--force is gone'", ['--rationale', '--force is gone']],
      ['--nope', ['--nope']],
      ['--nope=v', ['--nope=v']],
      ['"--nope is gone"', ['--nope is gone']],
      ['word', ['word']],
    ];
    const base = ['state', 'add-decision', '--summary', 's'];
    const found = findings(t, fence(...cases.map(([text]) => `gsd_run query state.add-decision --summary s ${text}`)));
    cases.forEach(([text, words], i) => {
      const refused = !parseNamedArgs([...base, ...words], CLI_SURFACE['state.add-decision']).ok;
      assert.equal(found.some((f) => f.line === i + 2), refused, `state.add-decision ${text}`);
    });
  });

  test('row 7: words the CLI takes are no finding', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run query config-set k "--auto"',
      'gsd_run query state patch --a 1 b 2',
      'gsd_exec run-with-timeout 5 x --y',
      'gsd_exec run-with-timeout 5 -- x --y'), []);
  });

  test('row 8: an unquoted variable passes each literal the file gives it', (t) => {
    const clear = (value) => lint(t, `K=""; K="${value}"`, 'gsd_run lane-evidence-clear "$R" $K');
    assert.deepEqual(clear('--keep-auto'), []);
    assert.deepEqual(clear('--nope'), ['R2 unknown_flag 3']);
  });

  test('rows 9 and 10: an unknown value is one word, a bundle or an ellipsis leaves the count unjudged', (t) => {
    assert.deepEqual(lint(t, 'gsd_run query find-phase $X'), []);
    assert.deepEqual(lint(t,
      'gsd_run lane-evidence-clear "$@"',
      'gsd_run query phase-plan-index $ARGS',
      'gsd_run query roadmap.analyze ...'), []);
  });

  test('row 11: one unknown flag is one finding', (t) => {
    assert.deepEqual(lint(t, 'gsd_run query roadmap.analyze --nope v'), ['R2 unknown_flag 2']);
  });

  test('row 12: a refused line with a scan-ignore marker is no finding', (t) => {
    assert.deepEqual(lint(t, 'gsd_run query roadmap.analyze --nope # gsd-scan-ignore: #7854'), []);
  });

  test('each echo of a substitution is one of the words it may pass', (t) => {
    for (const [a, b] of [['--nope', '--raw'], ['--raw', '--nope']]) {
      assert.deepEqual(lint(t, `gsd_run query roadmap.analyze $([ 1 ] && echo ${a} || echo ${b})`), ['R2 unknown_flag 2'], a);
    }
  });

  test('progress takes its format as the second word', (t) => {
    assert.deepEqual(lint(t, 'gsd_run progress json', 'gsd_run progress --json', 'gsd_run --raw progress --raw json',
      'gsd_run progress bar', 'gsd_run progress'), []);
    assert.deepEqual(lint(t, 'gsd_run progress json --nope'), ['R2 unknown_flag 2']);
  });

  test('a surplus word is shown as the text writes it', (t) => {
    const [finding] = findings(t, fence('gsd_run query roadmap.analyze "$X"'));
    assert.match(finding.detail, /takes no further word: "\$X"$/);
  });

  const R2 = (reason, line = 2) => [`R2 ${reason} ${line}`];

  test('a quoted word is one word, and an assigned value splits where the text shows it', (t) => {
    const wave = (flag) => lint(t, `WAVE_PARAM="${flag} \${BASH_REMATCH[2]}"`, 'gsd_run query init.execute-phase 1 $WAVE_PARAM');
    assert.deepEqual(wave('--wave'), []);
    assert.deepEqual(wave('--wvae'), R2('unknown_flag', 3));
    assert.deepEqual(lint(t, 'gsd_run query phases.list $(echo --type plans)',
      'gsd_run query phases.list ${X:+--include-archived}'), []);
    assert.deepEqual(lint(t, 'gsd_run query phases.list "$(echo --type plans)"'), R2('surplus_word'));
    assert.deepEqual(lint(t, 'gsd_run query phases.list "${X:+--include-archived}"'), R2('surplus_word'));
    assert.deepEqual(lint(t, 'T=""; T=$(cmd)', 'gsd_run query phases.list --type $T'), []);
    // Unquoted, a value the lint cannot read may also be empty.
    assert.deepEqual(lint(t, 'X=""; X=$(cmd)', 'gsd_run query roadmap.analyze $X'), []);
  });

  test('an echo is read only when it is all that the substitution puts out', (t) => {
    assert.deepEqual(lint(t, 'gsd_run query state.add-decision --summary "$(cat x; echo \'--- done ---\')"',
      'gsd_run query state.add-decision --summary "$(echo "--x 5" | cut -d\' \' -f2)"',
      'gsd_run query phases.list $([ 1 ] && echo --nope >&2; true)'), []);
    assert.deepEqual(lint(t, 'gsd_run query phases.list $(cat x; echo --nope)'), R2('unknown_flag'));
    assert.deepEqual(lint(t, 'gsd_run query phases.list $(echo --nope | cut -c1)'), []);
    assert.deepEqual(lint(t, 'gsd_run query current-timestamp $(echo --nope)'), R2('unknown_flag'));
  });

  test('a word the lint cannot read may pass any number of words', (t) => {
    for (const call of ['phases.list $(grep -q x f && echo --include-archived)',
      'init.execute-phase 1 $(command -v jq >/dev/null && echo --tdd)', 'init.execute-phase 1 $(! [ 1 ] && echo --tdd)',
      'init.execute-phase 1 $(if [ 1 ]; then echo --tdd; fi)', 'init.execute-phase 1 `[ 1 ] && echo --tdd`']) {
      assert.deepEqual(lint(t, `gsd_run query ${call}`), [], call);
    }
    assert.deepEqual(lint(t, 'A=""; A="$A --phase 3"', 'gsd_run query phases.list $A'), []);
    assert.deepEqual(lint(t, 'A="--phase $(cmd)"', 'gsd_run query phases.list $A'), []);
    for (const call of ['find-phase $(grep -q a f && echo --nope)', 'phases.list $(if [ 1 ]; then echo --nope; fi)']) {
      assert.deepEqual(lint(t, `gsd_run query ${call}`), R2('unknown_flag'), call);
    }
    assert.deepEqual(lint(t, 'A="$A --nope"', 'gsd_run query phases.list $A'), R2('unknown_flag', 3));
  });

  test('R1 reads a written command name wherever it stands', (t) => {
    const block = (tag, line) => `\`\`\`${tag}\n${line}\n\`\`\`\n`;
    const name = 'gsd_run query no.such';
    for (const [text, line] of [
      [`Run \`${name}\`.\n`, 1], [fence(`echo "run ${name}"`), 2], [fence(`# ${name}`), 2],
      [block('', name), 2], [block('text', name), 2], [block('markdown', name), 2],
      [`\`\`\`\`markdown\n${block('bash', `# ${name}`)}\`\`\`\`\n`, 3], [`Agent(prompt="${name} 1")\n`, 1],
    ]) {
      assert.deepEqual(short(findings(t, text)), [`R1 unknown_verb ${line}`], text);
    }
    assert.deepEqual(findings(t, ['<verb>', '$VERB', '{verb}', '…', 'init.<workflow>', 'init.*', 'check ...']
      .map((placeholder) => `Run \`gsd_run query ${placeholder}\`.`).join('\n')), []);
  });

  test('R1 leaves a call that a command reader read, and what is no name', (t) => {
    const text = [
      fence('gsd_run query phase "$SUB"'), fence('gsd_run query phase \\', '  add x'),
      fence('gsd_run query verify "artifacts" x'), fence('gsd_run query check auto-mode>out'),
      '**gsd_run query check auto-mode**', '[gsd_run query check auto-mode]', fence('echo "gsd_run query check auto-mode\\n"'),
      '`gsd_run query check auto-mode—x`', '`gsd_run query phase`', '`gsd_run query phase --help`', '`gsd_run query phase "$X"`',
      'Format the JSON output from gsd-tools query into a human-readable display.', 'Use gsd_run query to read the state.',
      'The gsd-tools query interface.',
    ].join('\n\n');
    assert.deepEqual(findings(t, text), []);
    for (const line of ['Agent(prompt="gsd_run query no.such 1")', '`gsd_run query phase nope`', '<code>gsd_run query nope</code>']) {
      assert.deepEqual(short(findings(t, `${line}\n`)), ['R1 unknown_verb 1'], line);
    }
    assert.deepEqual(short(findings(t, fence('gsd_run query state.json # gsd_run query nope'))), ['R1 unknown_verb 2']);
  });

  test('a read call answers for a site only when both words agree', (t) => {
    const nope = '`gsd_run query verify nope`';
    const good = '`gsd_run query verify artifacts "$P"`';
    for (const text of [`Use ${nope}, then ${good}.\n`, `Use ${good}, then ${nope}.\n`,
      fence('echo "gsd_run query phase nope"; gsd_run query phase add x'),
      fence('gsd_run query phase add x; echo "gsd_run query phase nope"'),
      '<code>gsd_run query phase nope</code> then `gsd_run query phase add x`.\n']) {
      assert.deepEqual(findings(t, text).map((f) => `${f.rule} ${f.reason}`), ['R1 unknown_verb'], text);
    }
    assert.deepEqual(findings(t, ['Run `gsd_run query phase add x` and `gsd_run query phase add y`.',
      fence('gsd_run query phase "$SUB"; gsd_run query phase add x')].join('\n\n')), []);
    // A second word that goes on in a quote, a brace list or a backtick is not the word as written.
    const unknown = (line) => findings(t, fence(line)).filter((f) => f.reason === 'unknown_verb');
    for (const line of ['gsd_run query check auto-"$M"', 'gsd_run query check auto-"mode"', 'gsd_run query phase next-"$S"',
      'gsd_run query phase ad{d,x} y', 'gsd_run query phase a"dd" x', 'gsd_run query phase ad`echo d` x']) {
      assert.deepEqual(unknown(line), [], line);
    }
    assert.equal(unknown('gsd_run query phase nope"x" x').length, 1);
  });

  test('R1 judges in plain prose only a name with a dot', (t) => {
    assert.deepEqual(findings(t, ['gsd_run query re-reads the file.', 'The gsd-tools query built-in verbs.',
      'gsd_run query commit-docs-guard is a check.'].join('\n\n')), []);
    assert.deepEqual(short(findings(t, 'Agent(prompt="gsd_run query no.such 1")\n')), ['R1 unknown_verb 1']);
  });

  test('a substitution with a case or a redirected echo may pass any number of words', (t) => {
    assert.deepEqual(lint(t, 'gsd_run query phases.list --phase $(echo 5 >&1)',
      'gsd_run query phases.list --phase $(echo 5 >f)', 'gsd_run query phases.list $(echo --nope >&2)',
      'gsd_run query phases.list $(case $x in a) echo --nope;; esac)'), []);
    assert.deepEqual(lint(t, 'gsd_run query phases.list $(case $x in (a) echo --nope;; esac)'), R2('unknown_flag'));
  });

  test('a flag that the verb does not declare is reported also where the CLI ignores it', (t) => {
    for (const call of ['config-get mode --defualt ""', 'find-phase "$P" --raww', 'current-timestamp --nope',
      'find-phase 1 --nope --nope=v', 'find-phase 1 --exit-contract']) {
      assert.deepEqual(lint(t, `gsd_run query ${call}`), R2('unknown_flag'), call);
    }
    assert.deepEqual(lint(t, 'gsd_run query config-get mode --default ""', 'gsd_run query state.patch --Status done',
      'gsd_run query config-set k --auto', 'gsd_run --exit-contract=v2 query state.json',
      'gsd_run query find-phase 1 --exit-contract=v2'), []);
  });

  test('a single-use flag given twice is a refused call', (t) => {
    assert.deepEqual(lint(t, 'gsd_run query state.begin-phase --phase 1 --name n --plans 1 --plans 2'), R2('refused_call'));
  });

  test('a finding is one printed line, whatever its word holds', (t) => {
    const [finding] = findings(t, fence('gsd_run query roadmap.analyze "a\u00010"'));
    assert.equal(finding.reason, 'surplus_word');
    const root = createTempDir('gsd-printed-');
    t.after(() => cleanup(root));
    fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', 'a.md'), fence('gsd_run query roadmap.analyze "a\n::error::x"'));
    const run = requireExited(runNode([LINT, '--root', root]), 'lint-shipped-contract');
    assert.match(run.stderr, /a\\u000a::error::x/);
    assert.ok(!run.stderr.split('\n').some((line) => line.startsWith('::error')), run.stderr);
    fs.writeFileSync(path.join(root, 'agents', 'a.md'), fence('gsd_run query roadmap.analyze "\u202Eabc"'));
    assert.match(requireExited(runNode([LINT, '--root', root]), 'lint-shipped-contract').stderr, /: \\u202eabc/i);
    fs.writeFileSync(path.join(root, 'agents', 'a.md'), fence('gsd_run query roadmap.analyze "\u{E0041}abc"'));
    assert.match(requireExited(runNode([LINT, '--root', root]), 'lint-shipped-contract').stderr, /: \\u\{e0041\}abc/);
  });
});

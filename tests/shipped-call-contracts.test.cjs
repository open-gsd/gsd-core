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
    assert.deepEqual(lint(t, 'gsd_run query --all capability.update'), ['R3 missing_required_input 2', 'R2 unknown_flag 2']);
  });
});

describe('#6053 R3: every demanded input is passed (rows 6-11)', () => {
  const predicate = (flags) => `gsd_run query check.predicate --predicate '{}' ${flags}`;

  test('row 6 (#4483): check.predicate needs its three call-site flags', (t) => {
    const noDir = findings(t, fence(predicate('--phase-number 1 --phase-req-ids A')));
    assert.deepEqual(short(noDir), ['R3 missing_required_input 2']);
    assert.match(noDir[0].detail, /--phase-dir/);
    const noIds = findings(t, fence(predicate('--phase-dir d --phase-number 1')));
    assert.deepEqual(short(noIds), ['R3 missing_required_input 2']);
    assert.match(noIds[0].detail, /--phase-req-ids/);
    assert.deepEqual(lint(t, predicate('--phase-dir d --phase-number 1 --phase-req-ids A')), []);
  });

  test('row 7: one required positional is missing only at none', (t) => {
    assert.deepEqual(lint(t,
      'gsd_run query find-phase',
      'gsd_run query find-phase 2',
      'gsd_run query find-phase 2 3'), ['R3 missing_required_input 2']);
  });

  test('row 8: alternatives are met by either, and the finding names both', (t) => {
    const found = findings(t, fence(
      'gsd_run capability update',
      'gsd_run capability update some-id',
      'gsd_run capability update --all'));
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
      'gsd_run query capability.update $ARGS'), []);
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
      'gsd_run query capability.update ${ARGS:+$ARGS}'), ['R3 missing_required_input 2']);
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
    const text = `Run \`gsd_run query nope\` when asked.\n\n${fence(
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
    assert.deepEqual(short(findings(t, fixture('regression-4483.md'))), ['R3 missing_required_input 4']);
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

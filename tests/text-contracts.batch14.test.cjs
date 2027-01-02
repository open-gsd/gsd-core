'use strict';

/**
 * #6814: the `plan-phase-coverage-gate` text contract. plan-phase step 13 must keep its null/TBD skip, read the live
 * plan set through phase.list-plans and each plan's `requirements` through frontmatter.get, strip the CR a Windows
 * jq.exe writes (without jq 1.7's -b), carry no doubled backslash, never grep or glob plan files, stop when a read
 * fails (#7876: the list is read first and the loop has no pipe), name a plan whose frontmatter.get answers with an error, and count a requirement as covered only on an exact
 * line match. The shipped tree passes; each mutation below, made to a copy of
 * plan-phase.md, fails it.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.join(__dirname, '..');
const CONTRACT = 'plan-phase-coverage-gate';
const HOST = path.join('gsd-core', 'workflows', 'plan-phase.md');
// #7290: the gate's text lives in a step file that plan-phase.md loads.
const PLAN = path.join('gsd-core', 'workflows', 'plan-phase', 'steps', 'requirements-coverage-gate.md');
const SHIPPED = fs.readFileSync(path.join(ROOT, PLAN), 'utf8');
const SHIPPED_HOST = fs.readFileSync(path.join(ROOT, HOST), 'utf8');
// #6814's base line, the one the contract must refuse.
const GREP_LINE = 'PLAN_REQS=$(grep -h "requirements_addressed\\|requirements:" ${PHASE_DIR}/*-PLAN.md 2>/dev/null | tr -d \'[]\' | tr \',\' \'\\n\' | sed \'s/^[[:space:]]*//\' | sort -u)';

/** A tree holding this contract, the step file and plan-phase.md, with `edit` applied to one of the two. */
function makeTree(t, edit, target = PLAN) {
  const root = createTempDir('gsd-coverage-gate-contract-');
  t.after(() => cleanup(root));
  const dir = path.join(root, 'contracts');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'static-checks', 'text-contracts', `${CONTRACT}.cjs`), path.join(dir, `${CONTRACT}.cjs`));
  fs.mkdirSync(path.dirname(path.join(root, PLAN)), { recursive: true });
  for (const [rel, shipped] of [[PLAN, SHIPPED], [HOST, SHIPPED_HOST]]) {
    const text = rel === target ? edit(shipped) : shipped;
    if (rel === target) assert.notEqual(text, shipped, `the mutation must change ${rel}`);
    fs.writeFileSync(path.join(root, rel), text);
  }
  return { root, dir };
}

/** The shipped text with exactly one occurrence of `from` replaced by `to`. */
const replaceOnce = (from, to) => (text) => {
  assert.equal(text.split(from).length, 2, `plan-phase.md must carry ${JSON.stringify(from)} once`);
  return text.replace(from, () => to);
};

// A temporary tree holds just this contract, so the engine's shipped-count minimum is lowered to that one.
const messages = (tree) => textContracts.run({ ...tree, minContracts: 1 }).map((f) => f.message);
const SHIPPED_LINES = splitLines(SHIPPED);
// The read of the step: from the line that reads the plan list to the line that sets PLAN_REQS.
const READ_BLOCK = SHIPPED_LINES.slice(
  SHIPPED_LINES.findIndex((l) => l.startsWith('PLANS_JSON=$(')),
  SHIPPED_LINES.findIndex((l) => l.startsWith('PLAN_REQS=$(')) + 1,
).join('\n');
const STOP = ' || { echo "Could not read the plans" >&2; exit 1; }';
/** The shipped text with the stop removed from the one line that starts with `start`. */
const unstopped = (start) => {
  const line = SHIPPED_LINES.find((l) => l.trimStart().startsWith(start));
  return replaceOnce(line, line.replace(STOP, ''));
};

describe('plan-phase-coverage-gate (#6814)', () => {
  test('theShippedTreePasses: step 13 reads the live plans\' requirements field and matches IDs exactly', () => {
    assert.deepEqual(textContracts.run({ root: ROOT, only: [CONTRACT], minContracts: 1 }), []);
  });

  const MUTATIONS = [
    ['droppingTheSkipRule', replaceOnce('**Skip if:** `phase_req_ids` is null or TBD', '**Skip if:** never'), /must still skip a phase with no mapped requirements/],
    ['droppingTheExactMatchRule', replaceOnce('only if it equals a `PLAN_REQS` line exactly', 'if it appears in `PLAN_REQS`'), /only on an exact line match/],
    ['aPathListWithCr', replaceOnce('"$PLAN_LIST" | tr -d \'\\r\')', '"$PLAN_LIST")'), /each plan path with/],
    ['anIdListWithCr', replaceOnce('"$CLAIMS" | tr -d \'\\r\' |', '"$CLAIMS" |'), /each ID with/],
    ['aJqBinaryFlag', replaceOnce("jq -r '(arrays", "jq -rb '(arrays"), /jq 1\.6 has no such option/],
    ['noStopOnThePlanList', unstopped('PLANS_JSON=$('), /could not read the plans/],
    ['noStopOnTheListParse', unstopped('PLAN_LIST=$(printf \'%s\\n\' "$PLANS_JSON"'), /the plan list does not parse/],
    ['noStopOnAField', unstopped('FM=$('), /a plan's field is not read/],
    ['noStopOnAnAnswerParse', unstopped('IDS=$('), /a plan's answer does not parse/],
    ['aLoopOverAnotherList', replaceOnce('done <<<"$PLAN_LIST"', 'done <<<"$PLANS_JSON"'), /the list that it read first/],
    ['aPipedLoop', replaceOnce('CLAIMS=""\n', 'CLAIMS=""\nprintf x | while read -r q; do :; done\n'), /must not loop in a pipe/],
    ['anUnnamedErrorAnswer', replaceOnce(`(*'"error":'*) echo "$p" >&2;`, `(*'"error":'*) :;`), /name on stderr a plan/],
    ['aDoubledBackslash', replaceOnce('splits("[,[:space:]]+")', 'splits("[,\\\\s]+")'), /must not carry a doubled backslash/],
    ['aPathReadWithoutIfs', replaceOnce('while IFS= read -r p;', 'while read -r p;'), /read each plan path verbatim/],
    ['anotherField', replaceOnce('--field requirements', '--field requirements_addressed'), /a field the plan format does not have/],
    ['aRootPlanGlob', replaceOnce('**Step 2: Compare.**', '**Step 2: Compare** each `*-PLAN.md`.'), /must not glob root plan files/],
    ['aMissingSectionEnd', replaceOnce('## 13a. Decision Coverage Gate', '## Decision Coverage Gate'), /closing marker/, HOST],
    ['skippingPastStep13a', replaceOnce('Proceed to step 13a.', 'Proceed to step 14.'), /must go on with step 13a/],
    ['droppingTheLoadLine',replaceOnce('steps/requirements-coverage-gate.md', 'steps/gone.md'), /must load the gate/, HOST],
  ];
  for (const [name, edit, expected, target] of MUTATIONS) {
    test(`${name} is exactly one finding`, (t) => {
      const found = messages(makeTree(t, edit, target));
      assert.equal(found.length, 1, found.join('\n'));
      assert.match(found[0], expected);
    });
  }

  test('restoringTheGrep is a finding for each rule the base line broke: no list-plans, no frontmatter.get, no whole-path read, no CR strip on paths or IDs, no stop on a failed read, no list read first, no named error answer, the unread field, the grep and the glob', (t) => {
    const found = messages(makeTree(t, replaceOnce(READ_BLOCK, GREP_LINE)));
    assert.equal(found.length, 14, found.join('\n'));
    for (const expected of [/phase\.list-plans/, /through frontmatter\.get/, /read each plan path verbatim/, /each plan path with/, /each ID with/, /could not read the plans/, /the plan list does not parse/, /a plan's field is not read/, /a plan's answer does not parse/, /the list that it read first/, /name on stderr a plan/, /a field the plan format does not have/, /must not grep/, /must not glob root plan files/]) {
      assert.ok(found.some((m) => expected.test(m)), `${expected}: ${found.join('\n')}`);
    }
  });
});

describe('complete-milestone-acknowledge-read (#7976)', () => {
  const ID = 'complete-milestone-acknowledge-read';
  const SPINE = path.join('gsd-core', 'workflows', 'complete-milestone.md');
  const DETAIL = path.join('gsd-core', 'workflows', 'complete-milestone', 'detail', 'elaboration.md');

  test('theShippedTreePasses: answer [A] reads the acknowledge block in each mode', () => {
    assert.deepEqual(textContracts.run({ root: ROOT, only: [ID], minContracts: 1 }), []);
  });

  for (const [name, from, to, expected] of [
    ['droppingTheRead', 'and run the block of its § 1.', 'if necessary.', /answer \[A\] must read the detail file/],
    ['aReadOnlyOutsideCompactMode', 'This Read is necessary in each mode, also when `COMPACT_CONTENT` is `"true"`. Never', 'This Read is necessary, also when `COMPACT_CONTENT` is `"true"`. Never', /compact content gate/],
    ['droppingTheMergeRead', 'and run the blocks of its § 2.', 'if necessary.', /merge or delete answer must read/],
    ['droppingTheFailedMergeReadRule', 'If the Read fails, merge nothing, delete nothing and report the failure.', '', /merge and delete nothing/],
    ['droppingTheTypingRule', 'Never type a value from the audit output into a command.', '', /no audit value may be typed/],
    ['droppingTheFailedReadRule', 'If the Read fails, acknowledge nothing and report the failure.', '', /failed Read must acknowledge nothing/],
  ]) {
    test(`${name} is exactly one finding`, (t) => {
      const root = createTempDir('gsd-acknowledge-read-contract-');
      t.after(() => cleanup(root));
      const dir = path.join(root, 'contracts');
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'scripts', 'static-checks', 'text-contracts', `${ID}.cjs`), path.join(dir, `${ID}.cjs`));
      fs.mkdirSync(path.dirname(path.join(root, DETAIL)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, DETAIL), path.join(root, DETAIL));
      const shipped = fs.readFileSync(path.join(ROOT, SPINE), 'utf8');
      assert.equal(shipped.split(from).length, 2, `complete-milestone.md must carry ${JSON.stringify(from)} once`);
      fs.writeFileSync(path.join(root, SPINE), shipped.replace(from, () => to));
      const found = messages({ root, dir });
      assert.equal(found.length, 1, found.join('\n'));
      assert.match(found[0], expected);
    });
  }
});

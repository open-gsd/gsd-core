'use strict';

// Issue #6627 — gsd-verifier returned a verdict while a process it started was
// still running, and ran a check that re-ran a job the orchestrator had running
// on shared state. Content contract for the shipped prompt surfaces (the agent
// and workflow .md files ARE the deployed product), parsed by section rather
// than by whole-file substring: the held-back-checks rules, Steps 7b, 7c, 8 and
// 9, and the Agent( prompt of each verifier spawn step.
// Rows 1-12 follow .gsd/bug/fix-6627-*/50-test-matrix.md. Rows 4, 6, 9 and 11
// are guard rows: they hold without the fix.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readFileNormalized } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const ROOT = path.join(__dirname, '..');
const read = (...segments) => readFileNormalized(path.join(ROOT, ...segments));

const AGENT = read('agents', 'gsd-verifier.md');
const MIRROR = read('pi', 'package-agents', 'gsd-verifier.md');
// Read inside the rows that use it, so a missing reference fails only those rows.
const reference = () => read('gsd-core', 'references', 'verifier-own-processes.md');
const STEP_FILES = {
  'verify-phase-goal.md': read('gsd-core', 'workflows', 'execute-phase', 'steps', 'verify-phase-goal.md'),
  'quick-verification.md': read('gsd-core', 'workflows', 'quick', 'steps', 'quick-verification.md'),
  'verification-wave.md': read('gsd-core', 'workflows', 'quick-batch', 'steps', 'verification-wave.md'),
};
const ORCHESTRATOR_MARKER = '**Jobs running on shared state (#6627).**';

// The text of the `## <heading>` section: from its heading line to the next `## ` line.
function section(text, headingPrefix) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## ${headingPrefix}`));
  assert.notEqual(start, -1, `section "${headingPrefix}" must exist`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

// The `- ` items under "**Spot-check constraints:**", continuation lines folded in.
function constraintItems(text) {
  const lines = section(text, 'Step 7b').split('\n');
  const start = lines.findIndex((line) => line.startsWith('**Spot-check constraints:**'));
  assert.notEqual(start, -1, 'Spot-check constraints list must exist');
  const items = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('- ')) items.push(lines[i]);
    else if (lines[i].trim() === '' && items.length > 0) break;
    else if (items.length > 0) items[items.length - 1] += `\n${lines[i]}`;
  }
  return items;
}

// Bullets of the Step 7b result-classification list (✓ PASS / ✗ FAIL / ? SKIP ...).
function classificationBullets(text) {
  return section(text, 'Step 7b').split('\n').filter((line) => /^\s+- [✓✗?] /u.test(line));
}

// Step 9 text before its numbered decision tree.
function step9Preamble(text) {
  const body = section(text, 'Step 9: Determine Overall Status');
  const idx = body.indexOf('Classify status');
  assert.notEqual(idx, -1, 'Step 9 must contain the "Classify status" decision-tree lead');
  return body.slice(0, idx);
}

// Step 9's decision-tree rules, in order, as the status each one assigns.
function step9RuleStatuses(text) {
  const body = section(text, 'Step 9: Determine Overall Status');
  const rules = [];
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const rule = /^(\d+)\. IF /.exec(lines[i]);
    if (!rule) continue;
    const status = /\*\*status: ([a-z_]+)\*\*/.exec(lines.slice(i + 1, i + 4).join('\n'));
    rules.push({ n: Number(rule[1]), status: status && status[1] });
  }
  return rules;
}

function templateStatusTokens(text) {
  const tokens = new Set();
  for (const line of text.split('\n')) {
    const m = /^status:\s+([a-z_]+(?:\s*\|\s*[a-z_]+)+)\s*$/.exec(line);
    if (m) for (const token of m[1].split('|')) tokens.add(token.trim());
  }
  return tokens;
}

// Each fenced block that holds a verifier Agent( call: its line span and the lines of its prompt
// string (from the `prompt="` line up to the line before `subagent_type=`).
function verifierSpawns(text) {
  const lines = text.split('\n');
  const spawns = [];
  for (const block of scanFencedBlocks(lines)) {
    if (block.closeLineIdx === -1) continue;
    const body = lines.slice(block.openLineIdx + 1, block.closeLineIdx);
    const isVerifierCall = body.some((line) => line.startsWith('Agent(')) && body.some((line) => line.includes('subagent_type="gsd-verifier"'));
    if (!isVerifierCall) continue;
    const promptStart = body.findIndex((line) => line.includes('prompt="'));
    const promptEnd = body.findIndex((line) => line.trimStart().startsWith('subagent_type='));
    assert.ok(promptStart !== -1 && promptEnd > promptStart, 'Agent( call must carry prompt= before subagent_type=');
    spawns.push({
      openLineIdx: block.openLineIdx,
      closeLineIdx: block.closeLineIdx,
      promptLines: body.slice(promptStart, promptEnd),
    });
  }
  return spawns;
}

// Count of well-formed `<running-jobs>` blocks (one non-empty value line) in a prompt.
function runningJobsBlocks(promptLines) {
  let count = 0;
  for (let i = 0; i + 2 < promptLines.length; i += 1) {
    if (promptLines[i] === '<running-jobs>' && promptLines[i + 1].trim() !== '' && promptLines[i + 2] === '</running-jobs>') count += 1;
  }
  return count;
}

function orchestratorParagraph(text) {
  const lines = text.split('\n');
  const lineIdx = lines.findIndex((line) => line.startsWith(ORCHESTRATOR_MARKER));
  return lineIdx === -1 ? null : { lineIdx, text: lines[lineIdx] };
}

// ─── Rows 1, 2, 5: the rules that hold back Step 7b and 7c checks ────────
// The agent states each rule in one line (size cap); the full text is in the
// lazily read reference. Both copies are pinned.

const RULES_HEADING = 'Held-Back Checks (Steps 7b, 7c)';
const heldBackItems = (text) => section(text, RULES_HEADING).split('\n').filter((line) => line.startsWith('- '));

// The one `- ` item with this title, in the agent's rules or in the reference.
function agentRule(title) {
  const rule = heldBackItems(AGENT).find((item) => title.test(item));
  assert.ok(rule, `the held-back-checks rules must carry ${title}`);
  return rule;
}
function referenceRule(title) {
  const rule = reference().split('\n').find((line) => line.startsWith('- ') && title.test(line));
  assert.ok(rule, `verifier-own-processes.md must carry ${title}`);
  return rule;
}
const PROCESS_TITLE = /Every process you start finishes before you write the verdict/;
const JOBS_TITLE = /A job named in `<running-jobs>` covers every command that runs it/;

test('the agent reads the reference before its first spot-check or probe, and the rules stand without it (#6627)', () => {
  const pointer = agentRule(/Before your first spot-check or probe, Read `~\/\.claude\/gsd-core\/references\/verifier-own-processes\.md`/);
  assert.match(pointer, /if unreadable, these rules stand/);
});

test('row 1: a process still running when its call returns is waited for or stopped by its own id (#6627)', () => {
  assert.match(agentRule(PROCESS_TITLE), /wait for it, or stop it by its own id/);
  const rule = referenceRule(PROCESS_TITLE);
  assert.match(rule, /wait for it to finish and read its result/);
  assert.match(rule, /stop it by its own id/);
  assert.match(rule, /never a pattern that can match another process/);
  assert.match(rule, /Never write VERIFICATION\.md's `status` while a process you started is still running/);
});

test('row 2: a stopped process is recorded as ? SKIP (not run) with a reason (#6627)', () => {
  assert.match(agentRule(PROCESS_TITLE), /record `\? SKIP \(not run\)`/);
  assert.match(referenceRule(PROCESS_TITLE), /record that check `\? SKIP \(not run\)` with the reason "stopped before it finished"/);
  const bullet = classificationBullets(AGENT).find((line) => /\? SKIP \(not run\)/.test(line));
  assert.ok(bullet, 'Step 7b result classification must define "? SKIP (not run)"');
  assert.match(bullet, /route it to human verification \(Step 8\)/);
});

test('row 5: a job named in <running-jobs> covers every command that runs it (#6627)', () => {
  assert.match(agentRule(JOBS_TITLE), /do not run one; record `\? SKIP \(not run\)`/);
  assert.match(agentRule(JOBS_TITLE), /A prohibition in ordinary prompt text counts too/);
  const rule = referenceRule(JOBS_TITLE);
  assert.match(rule, /a test suite, a single test, a script, a probe or any command/);
  assert.match(rule, /the same work over the same files or folders/);
  assert.match(rule, /a test that runs the pipeline counts as running the pipeline/);
  assert.match(rule, /do not run it: record that check `\? SKIP \(not run\)`/);
  assert.match(rule, /"runs <job>, which the orchestrator has running"/);
  assert.match(rule, /A prohibition stated anywhere else in the prompt/);
});

// ─── Rows 3, 4, 6: Step 9 ────────────────────────────────────────────────

test('row 3: Step 9 precondition forbids a status while a started process runs, ahead of rule 1 (#6627)', () => {
  const preamble = step9Preamble(AGENT);
  assert.match(preamble, /\*\*Precondition \(#6627\):\*\* no process you started is still running/);
  assert.match(preamble, /A `\? SKIP \(not run\)` is a human item \(Step 8\), so rule 2 applies/);
  assert.match(section(AGENT, 'Step 8'), /every `\? SKIP` \/ `\? SKIP \(not run\)` is a human item with its Result reason/);
  const body = section(AGENT, 'Step 9: Determine Overall Status');
  assert.ok(body.indexOf('**Precondition (#6627):**') < body.indexOf('\n1. IF '), 'precondition precedes decision-tree rule 1');
});

test('row 4: an exited process follows the unchanged decision tree, rule order 1 -> 2 -> 3 (#6627)', () => {
  const rules = step9RuleStatuses(AGENT);
  assert.deepEqual(rules, [
    { n: 1, status: 'gaps_found' },
    { n: 2, status: 'human_needed' },
    { n: 3, status: 'passed' },
  ]);
});

test('the reference feeds a finished process into the decision tree (#6627)', () => {
  assert.match(reference(), /a process that already finished feeds its result into the decision tree as usual/);
});

test('row 6: status vocabulary is exactly the writer subset of VERIFICATION_STATUS, adding no value (#6627)', () => {
  const { VERIFIER_STATUSES, VERIFICATION_STATUS } = require('../gsd-core/bin/lib/verification.cjs');
  const writer = [...VERIFIER_STATUSES].sort();
  assert.deepEqual(writer, [VERIFICATION_STATUS.GAPS_FOUND, VERIFICATION_STATUS.HUMAN_NEEDED, VERIFICATION_STATUS.PASSED].sort());
  assert.deepEqual([...templateStatusTokens(AGENT)].sort(), writer, 'agent <output> frontmatter template');
  assert.deepEqual(step9RuleStatuses(AGENT).map((r) => r.status).sort(), writer, 'Step 9 decision-tree statuses');
});

test('the Step 9 precondition says it adds no status (#6627)', () => {
  assert.match(step9Preamble(AGENT), /no new status\./);
});

// ─── Row 12: one copy of the rules serves Steps 7b and 7c ────────────────

test('row 12: the rules appear once, ahead of Steps 7b and 7c (#6627)', () => {
  for (const title of [PROCESS_TITLE, JOBS_TITLE]) {
    assert.equal(AGENT.split('\n').filter((line) => title.test(line)).length, 1);
  }
  const at = (heading) => AGENT.indexOf(`\n## ${heading}`);
  assert.ok(at(RULES_HEADING) !== -1 && at(RULES_HEADING) < at('Step 7b') && at('Step 7b') < at('Step 7c'));
});

test('row 12: a held-back probe has a not-run status that Step 8 covers (#6627)', () => {
  const probes = section(AGENT, 'Step 7c');
  assert.match(probes, /unless held back above \(`\? SKIP \(not run\)`\)/);
  assert.match(probes, /\| PASS \/ FAILED \/ MISSING_PROBE \/ \? SKIP \(not run\) \|/);
  assert.match(section(AGENT, 'Step 8'), /\*\*Skipped checks \(Steps 7b, 7c\):\*\*/);
});

// ─── Rows 7, 8: the three orchestrator spawn steps ───────────────────────

for (const [name, text] of Object.entries(STEP_FILES)) {
  test(`row 7: ${name} Agent( prompt carries a <running-jobs> block (#6627)`, () => {
    const spawns = verifierSpawns(text);
    assert.equal(spawns.length, 1, 'exactly one gsd-verifier spawn');
    assert.equal(runningJobsBlocks(spawns[0].promptLines), 1, 'exactly one well-formed <running-jobs> block inside the prompt');
  });

  test(`row 8: ${name} orchestrator paragraph precedes the Agent( fence (#6627)`, () => {
    const paragraph = orchestratorParagraph(text);
    assert.ok(paragraph, 'orchestrator "Jobs running on shared state" paragraph must exist');
    assert.match(paragraph.text, /finish or stop every long job you started that writes shared state/);
    assert.match(paragraph.text, /Name any that must keep running in `<running-jobs>`/);
    assert.match(paragraph.text, /otherwise write `none`/);
    assert.match(paragraph.text, /returns only after every process it started has finished/);
    const [spawn] = verifierSpawns(text);
    assert.ok(paragraph.lineIdx < spawn.openLineIdx, 'paragraph sits before the Agent( fence');
    const between = text.split('\n').slice(paragraph.lineIdx + 1, spawn.openLineIdx);
    assert.ok(between.every((line) => line.trim() === ''), 'nothing but blank lines between the paragraph and the fence');
  });
}

test('rows 7-8 parity: the three orchestrator paragraphs are identical (#6627)', () => {
  const paragraphs = Object.values(STEP_FILES).map((text) => orchestratorParagraph(text).text);
  assert.equal(new Set(paragraphs).size, 1);
});

// ─── Row 9: autonomous.md ────────────────────────────────────────────────

test('row 9: autonomous.md reaches the verifier only through execute-phase, no direct spawn (#6627)', () => {
  const autonomous = read('gsd-core', 'workflows', 'autonomous.md');
  assert.deepEqual(verifierSpawns(autonomous), [], 'a new direct gsd-verifier Agent( spawn must carry <running-jobs> and be added to this contract');
  assert.doesNotMatch(autonomous, /subagent_type="gsd-verifier"/);
});

// ─── Row 10: pi mirror ───────────────────────────────────────────────────

test('row 10: the pi mirror is generator-clean and carries the #6627 contract text (#6627)', () => {
  const result = runNode([path.join(ROOT, 'scripts', 'gen-pi-package-skills.cjs'), '--check'], { cwd: ROOT });
  assert.equal(result.exitCode, 0, `generator --check must pass: ${result.summary}`);
  const items = heldBackItems(MIRROR);
  assert.ok(items.some((item) => /A job named in `<running-jobs>` covers every command that runs it \(#6627\)/.test(item)));
  assert.ok(items.some((item) => /Every process you start finishes before you write the verdict \(#6627\)/.test(item)));
  assert.ok(classificationBullets(MIRROR).some((line) => /\? SKIP \(not run\)/.test(line)));
  assert.match(step9Preamble(MIRROR), /\*\*Precondition \(#6627\):\*\*/);
});

// ─── Row 11: existing constraints stay ───────────────────────────────────

test('row 11: the existing Step 7b constraints are kept (#6627)', () => {
  const items = constraintItems(AGENT);
  const has = (re) => items.some((item) => re.test(item));
  assert.ok(has(/^- Each check must complete in under 10 seconds/));
  assert.ok(has(/^- Do not start servers/));
  assert.ok(has(/^- Do not modify state/));
  assert.ok(has(/Run the full workspace test command at most once per verification/));
  assert.ok(has(/Step 7b: SKIPPED \(no runnable entry points\)/));
});

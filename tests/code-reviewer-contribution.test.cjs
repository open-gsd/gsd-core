'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

/**
 * Capability contributions to the built-in code reviewer (#4790).
 *
 * A capability could not deliver review guidance to the internal `gsd-code-reviewer`:
 * install rejected `into: "code-reviewer"` at `execute:post` because the execute host
 * published only `executor` and `verifier`, and even an admitted fragment had no
 * receiving boundary (the reviewer prompt rendered no hooks).
 *
 * Covered here, end to end through the shipped CLI and the shipped workflow text:
 *   1. admission   — the generated host contract publishes `code-reviewer` for the execute step,
 *                    in the execution family only
 *   2. install     — a reviewer-targeted contribution installs; wrong targets still fail
 *   3. rendering   — it appears in `loop render-hooks execute:post` activeHooks, and only while
 *                    its capability is active
 *   4. delivery    — `init.code-review --run` gives the fragments of the review's loop point
 *                    (tests/code-review-run.process.test.cjs, #7878)
 *
 * Assertions read typed fields (exit status, JSON envelopes, the delivered string), never prose.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runGsdToolsAsync, cleanup } = require('./helpers.cjs');
const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { LOOP_HOST_CONTRACT } = require('../gsd-core/bin/lib/loop-host-contract.cjs');
const { agentCalls } = require('../scripts/static-checks/text-contracts/model-routing-spawn-threading.cjs');

const ROOT = path.join(__dirname, '..');
// The step both reviewer-spawning workflows run to gather the rules (#6915).
const RULES_STEP = 'gsd-core/workflows/code-review/steps/reviewer-rules.md';

const tmps = [];
function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmps.push(d);
  return d;
}
test.after(() => { for (const d of tmps) cleanup(d); });

const FRAGMENT = 'Report a missing comment on exported functions as REVIEW-CONVENTION.';

function writeCap(id, contribution, config = {}) {
  const src = tmpDir(`rev-contrib-${id}-`);
  fs.writeFileSync(path.join(src, 'capability.json'), JSON.stringify({
    id,
    role: 'feature',
    version: '0.1.0',
    title: id,
    description: 'Reviewer contribution probe.',
    tier: 'standard',
    requires: [],
    engines: { gsd: '>=1.13.0' },
    runtimeCompat: { supported: ['*'], unsupported: [] },
    skills: [],
    agents: [],
    hooks: [],
    config,
    steps: [],
    contributions: [{ ...contribution, produces: [], consumes: [] }],
    gates: [],
  }, null, 2));
  return src;
}

function makeConsumer(config = { runtime: 'codex', workflow: { code_review: true } }) {
  const cwd = tmpDir('rev-contrib-consumer-');
  fs.mkdirSync(path.join(cwd, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.planning', 'config.json'), JSON.stringify(config));
  return cwd;
}

async function install(src, cwd, home) {
  return await runGsdToolsAsync(['capability', 'install', src, '--scope', 'project', '--yes', '--raw'], cwd, { GSD_HOME: home, GSD_WORKSTREAM: '', GSD_PROJECT: '' });
}

async function renderHooks(point, cwd, home, extraArgs = []) {
  const r = await runGsdToolsAsync(['loop', 'render-hooks', point, '--raw', ...extraArgs], cwd, { GSD_HOME: home, GSD_WORKSTREAM: '', GSD_PROJECT: '' });
  assert.equal(r.success, true, `render-hooks ${point} failed: ${r.error}`);
  return JSON.parse(r.output);
}

const reviewerFragments = (envelope) => envelope.activeHooks
  .filter((h) => h.kind === 'contribution' && h.into === 'code-reviewer')
  .map((h) => h.fragment.inline);

// ─── 1. admission ───────────────────────────────────────────────────────────

describe('the host contract admits the reviewer role (#4790)', () => {
  const byStep = (step) => LOOP_HOST_CONTRACT.find((e) => e.step === step);

  test('the execute step publishes code-reviewer beside executor and verifier', () => {
    assert.deepEqual(byStep('execute').agentRoles, ['executor', 'verifier', 'code-reviewer']);
  });

  test('no other step publishes it (role-family separation, #4740)', () => {
    for (const entry of LOOP_HOST_CONTRACT) {
      if (entry.step === 'execute') continue;
      assert.ok(!entry.agentRoles.includes('code-reviewer'), `${entry.step} must not admit code-reviewer`);
    }
  });
});

// ─── 2 + 3. install and render ──────────────────────────────────────────────

describe('install and render of a reviewer-targeted contribution (#4790)', () => {
  test('the reproduction from the issue installs and renders at execute:post', async () => {
    const cwd = makeConsumer();
    const home = tmpDir('rev-contrib-home-');
    const r = await install(writeCap('direct-reviewer-probe', { point: 'execute:post', into: 'code-reviewer', fragment: { inline: FRAGMENT } }), cwd, home);
    assert.equal(r.success, true, `install failed: ${r.error || r.output}`);
    assert.equal(JSON.parse(r.output).status, 'installed');
    assert.deepEqual(reviewerFragments(await renderHooks('execute:post', cwd, home)), [FRAGMENT]);
  });

  test('control: a planner contribution at plan:pre still installs', async () => {
    const cwd = makeConsumer();
    const home = tmpDir('rev-contrib-home-');
    const r = await install(writeCap('planner-control', { point: 'plan:pre', into: 'planner', fragment: { inline: FRAGMENT } }), cwd, home);
    assert.equal(r.success, true, `install failed: ${r.error || r.output}`);
  });

  test('a reviewer contribution at a plan point is still rejected', async () => {
    const cwd = makeConsumer();
    const home = tmpDir('rev-contrib-home-');
    const r = await install(writeCap('reviewer-at-plan', { point: 'plan:pre', into: 'code-reviewer', fragment: { inline: FRAGMENT } }), cwd, home);
    assert.equal(r.success, false);
    assert.match(`${r.error}\n${r.output}`, /agentRoles/);
  });

  test('an orchestrator contribution at execute:post is still rejected (family boundary)', async () => {
    const cwd = makeConsumer();
    const home = tmpDir('rev-contrib-home-');
    const r = await install(writeCap('orchestrator-at-execute', { point: 'execute:post', into: 'orchestrator', fragment: { inline: FRAGMENT } }), cwd, home);
    assert.equal(r.success, false);
  });

  test('an unknown reviewer-like role is still rejected', async () => {
    const cwd = makeConsumer();
    const home = tmpDir('rev-contrib-home-');
    const r = await install(writeCap('wrong-target', { point: 'execute:post', into: 'reviewer', fragment: { inline: FRAGMENT } }), cwd, home);
    assert.equal(r.success, false);
  });

  test('a contribution whose activation key is off contributes nothing, and appears once it is on', async () => {
    const KEY = 'workflow.reviewer_probe';
    const home = tmpDir('rev-contrib-home-');
    const cwd = makeConsumer();
    const src = writeCap(
      'reviewer-gated',
      { point: 'execute:post', into: 'code-reviewer', when: KEY, fragment: { inline: FRAGMENT } },
      { [KEY]: { type: 'boolean', default: false, description: 'Gate for the reviewer contribution probe.' } },
    );
    const r = await install(src, cwd, home);
    assert.equal(r.success, true, `install failed: ${r.error || r.output}`);
    assert.deepEqual(reviewerFragments(await renderHooks('execute:post', cwd, home)), [], 'off by default');

    fs.writeFileSync(path.join(cwd, '.planning', 'config.json'), JSON.stringify({ runtime: 'codex', workflow: { code_review: true, reviewer_probe: true } }));
    assert.deepEqual(reviewerFragments(await renderHooks('execute:post', cwd, home)), [FRAGMENT], 'on when its key is on');
  });
});

// ─── 5. every reviewer spawn (#6915) ────────────────────────────────────────

const FIX_WORKFLOW = 'gsd-core/workflows/code-review-fix.md';
const FIRST_PASS_WORKFLOW = 'gsd-core/workflows/code-review.md';
// Never had the feature, and is not given it by #6915.
const SPAWNS_WITHOUT_RULES = ['gsd-core/workflows/quick.md'];
const RULES_BLOCK = `<capability_review_rules>\n${FRAGMENT}\n</capability_review_rules>`;

const shippedText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const reviewerSpawns = (rel) => agentCalls(shippedText(rel)).filter((call) => call.includes('subagent_type="gsd-code-reviewer"'));

/** Every shipped markdown file that spawns the built-in reviewer, repo-relative with forward slashes. */
function reviewerSpawners() {
  return ['agents', 'capabilities', 'commands', 'gsd-core'].flatMap((dir) => fs
    .readdirSync(path.join(ROOT, dir), { recursive: true })
    .filter((rel) => rel.endsWith('.md'))
    .map((rel) => `${dir}/${rel.replace(/\\/g, '/')}`))
    .filter((rel) => reviewerSpawns(rel).length > 0)
    .sort();
}

/** The prompt a spawn hands over: its shipped template, expanded by bash with the given variables. */
function expandPrompt(call, vars) {
  const open = 'prompt="';
  // A quote or backslash inside the prompt is prompt text: it must not end or change the bash string.
  const template = call.slice(call.indexOf(open) + open.length, call.lastIndexOf('"')).replace(/[\\"]/g, '\\$&')
    // #7878: a value of `init.code-review --run` is a {name} placeholder; it is filled like the variable it replaces.
    .replace(/\{(reviewer_contributions|agent_skills_reviewer)\}/g, (_, name) => `\${${name.toUpperCase()}}`);
  const seeds = Object.entries(vars).map(([name, value]) => `${name}='${value}'`);
  const r = runHook('-c', [`${seeds.join('\n')}\nprintf '%s' "${template}"\n`], { interpreter: 'bash' });
  assertSeamExit(assert, r, 0);
  return r.stdout;
}

describe('every reviewer spawn carries the capability review rules (#6915)', { skip: skipUnless('bash') }, () => {
  const VARS = {
    REVIEW_DEPTH: 'standard',
    PHASE_DIR: 'phase',
    REVIEW_PATH: 'phase/01-REVIEW.md',
    FILES_CONFIG: 'files:\n  - a.js',
    AGENT_SKILLS_REVIEWER: 'PERSONA SKILLS',
  };

  test('the shipped files that spawn the reviewer are the known ones', () => {
    assert.deepEqual(
      reviewerSpawners(),
      [FIX_WORKFLOW, FIRST_PASS_WORKFLOW, ...SPAWNS_WITHOUT_RULES].sort(),
      'a new reviewer spawn must carry the capability review rules, or be named in SPAWNS_WITHOUT_RULES',
    );
  });

  for (const rel of [FIRST_PASS_WORKFLOW, FIX_WORKFLOW]) {
    test(`the reviewer prompt of ${rel} ends with the rules, once, after the persona skills`, () => {
      const spawns = reviewerSpawns(rel);
      assert.equal(spawns.length, 1);
      const text = shippedText(rel);
      // The rules come from the step file, or from `init.code-review --run` (#7878).
      const gathered = [RULES_STEP, 'init.code-review'].map((source) => text.indexOf(source));
      assert.ok(gathered.some((at) => at !== -1 && at < text.indexOf(spawns[0])), 'the workflow gathers the rules before it spawns the reviewer');
      const prompt = expandPrompt(spawns[0], { ...VARS, REVIEWER_CONTRIBUTIONS: RULES_BLOCK });
      assert.ok(prompt.endsWith(`PERSONA SKILLS\n\n${RULES_BLOCK}`), prompt);
      assert.equal(prompt.split(RULES_BLOCK).length - 1, 1, 'the block arrives exactly once');
    });
  }

  test('without an active contribution the re-review prompt is unchanged, byte for byte', () => {
    const [call] = reviewerSpawns(FIX_WORKFLOW);
    assert.equal(expandPrompt(call, { ...VARS, REVIEWER_CONTRIBUTIONS: '' }), [
      '',
      '<config>',
      'depth: standard',
      'phase_dir: phase',
      'review_path: phase/01-REVIEW.md',
      // #7878: {id_seed} and {files_note} are answers of review.fix-loop; the table above the prompt says to omit
      // each of their lines when the answer is empty.
      'id_seed: {id_seed}',
      'files:',
      '  - a.js',
      '</config>',
      '{files_note}',
      '<workstream>GSD_WS="{GSD_WS}"</workstream>',
      '',
      'Re-review the phase at standard depth. Write findings to phase/01-REVIEW.md.',
      'Do NOT commit the output — the orchestrator handles that.',
      'PERSONA SKILLS',
    ].join('\n'));
  });
});

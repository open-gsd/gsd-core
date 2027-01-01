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
 *   4. delivery    — the shipped code-review.md assembly reads the active fragments for the
 *                    review's loop point and hands them to the reviewer exactly once, alongside
 *                    (never replacing) `AGENT_SKILLS_REVIEWER`
 *
 * Assertions read typed fields (exit status, JSON envelopes, the delivered string), never prose.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runGsdToolsAsync, cleanup } = require('./helpers.cjs');
const { runHook, assertSeamExit, OUTCOME } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { span } = require('./helpers/doc-bash-span.cjs');
const { LOOP_HOST_CONTRACT } = require('../gsd-core/bin/lib/loop-host-contract.cjs');
const { agentCalls } = require('../scripts/static-checks/text-contracts/model-routing-spawn-threading.cjs');

const ROOT = path.join(__dirname, '..');
const REVIEW_WORKFLOW = path.join(ROOT, 'gsd-core', 'workflows', 'code-review.md');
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

// ─── 4. delivery ────────────────────────────────────────────────────────────

/**
 * The shipped bash fence in reviewer-rules.md that gathers reviewer contributions, run for real with
 * `gsd_run` stubbed. The stub serves the config and hook envelopes a test supplies, so the fence's
 * own logic (point resolution, filtering, wrapping, overflow handling) is what is under test.
 */
function reviewWorkflowText() {
  return fs.readFileSync(REVIEW_WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
}

function reviewerContributionFence() {
  // Pulled by its first words (so a reflow of the prose around it does not break the test) and run as one unit. It ends
  // with the fence's own print: the orchestrator can only hand over what it read from the output (#6915).
  const lines = span(RULES_STEP, 'if ! REVIEWER_POINT=$(', `printf '%s' "$REVIEWER_CONTRIBUTIONS"`);
  assert.ok(lines.length >= 5 && lines.length < 20, `the reviewer-contribution block should be a short contiguous span, got ${lines.length} lines`);
  return lines.join('\n');
}

function runFence({ configPoint = 'execute:post', configFails = false, envelopes, overflowDir }) {
  const dir = tmpDir('rev-contrib-fence-');
  const served = [];
  for (const [point, envelope] of Object.entries(envelopes)) {
    const file = path.join(dir, `${point.replace(/:/g, '_')}.json`);
    fs.writeFileSync(file, JSON.stringify(envelope));
    served.push([point, file]);
  }
  const stub = [
    'gsd_run() {',
    '  if [ "$1" = query ] && [ "$2" = config-get ]; then',
    configFails ? '    echo "config boom" >&2; return 1' : `    printf '%s' "${configPoint}"; return 0`,
    '  fi',
    '  if [ "$1" = loop ] && [ "$2" = render-hooks ]; then',
    '    case "$3" in',
    ...served.map(([point, file]) => (overflowDir
      ? `      ${point}) printf '@file:%s' "${file}";;`
      : `      ${point}) cat "${file}";;`)),
    '      *) echo "{\\"point\\":\\"$3\\",\\"activeHooks\\":[],\\"rendered\\":\\"\\"}";;',
    '    esac',
    '    return 0',
    '  fi',
    '  return 0',
    '}',
  ].join('\n');
  const script = `${stub}\n${reviewerContributionFence()}\n`;
  const r = runHook('-c', [script], { interpreter: 'bash' });
  // A timeout must not pass as an empty-output run: fail with the outcome named.
  assert.equal(r.outcome === OUTCOME.TIMED_OUT || r.outcome === OUTCOME.SPAWN_FAILED, false, `fence run did not complete: ${r.summary}`);
  return { stdout: r.stdout, stderr: r.stderr, status: r.exitCode };
}

const hook = (into, inline, kind = 'contribution') => ({ kind, into, capId: 'x', fragment: { inline } });

describe('delivery of reviewer contributions to the reviewer prompt (#4790)', { skip: skipUnless('bash', 'node') }, () => {
  test('an active reviewer fragment is delivered once, wrapped, and nothing else is', () => {
    const r = runFence({
      envelopes: {
        'execute:post': {
          point: 'execute:post',
          activeHooks: [
            hook('code-reviewer', FRAGMENT),
            hook('executor', 'EXECUTOR ONLY'),
            hook('planner', 'PLANNER ONLY'),
            { kind: 'step', ref: { skill: 'code-review' } },
          ],
          rendered: '',
        },
      },
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.split(FRAGMENT).length - 1, 1, 'the fragment arrives exactly once');
    assert.ok(!r.stdout.includes('EXECUTOR ONLY') && !r.stdout.includes('PLANNER ONLY'), 'other roles are not delivered');
    assert.match(r.stdout, /^<capability_review_rules>\n/);
    assert.match(r.stdout, /\n<\/capability_review_rules>$/);
  });

  test('several fragments keep the resolver order and are separated by a blank line', () => {
    const r = runFence({
      envelopes: { 'execute:post': { point: 'execute:post', activeHooks: [hook('code-reviewer', 'first'), hook('code-reviewer', 'second')], rendered: '' } },
    });
    assert.equal(r.stdout, '<capability_review_rules>\nfirst\n\nsecond\n</capability_review_rules>');
  });

  test('no reviewer contribution means nothing is added to the prompt', () => {
    const r = runFence({ envelopes: { 'execute:post': { point: 'execute:post', activeHooks: [hook('executor', 'x')], rendered: '' } } });
    assert.equal(r.stdout, '');
  });

  test('a wave-scoped review reads the contributions registered at its own loop point', () => {
    const r = runFence({
      configPoint: 'execute:wave:post',
      envelopes: {
        'execute:post': { point: 'execute:post', activeHooks: [hook('code-reviewer', 'PHASE POINT')], rendered: '' },
        'execute:wave:post': { point: 'execute:wave:post', activeHooks: [hook('code-reviewer', 'WAVE POINT')], rendered: '' },
      },
    });
    assert.ok(r.stdout.includes('WAVE POINT'));
    assert.ok(!r.stdout.includes('PHASE POINT'));
  });

  test('an unresolvable loop point falls back to execute:post', () => {
    const r = runFence({
      configFails: true,
      envelopes: { 'execute:post': { point: 'execute:post', activeHooks: [hook('code-reviewer', FRAGMENT)], rendered: '' } },
    });
    assert.ok(r.stdout.includes(FRAGMENT));
    // #7876: the rules are advisory, so the failed read shows and the review goes on.
    assert.equal(r.status, 0);
    assert.match(r.stderr, /config boom/);
    assert.match(r.stderr, /cannot read workflow\.code_review_point/);
  });

  test('a failed render warns, adds nothing to the prompt and never fails the review', () => {
    const script = `gsd_run() { if [ "$2" = config-get ]; then printf execute:post; else echo "render boom" >&2; return 7; fi; }\n${reviewerContributionFence()}\n`;
    const r = runHook('-c', [script], { interpreter: 'bash' });
    assertSeamExit(assert, r, 0);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /render boom/);
    assert.match(r.stderr, /cannot render the capability review rules/);
  });

  test('an envelope handed back as an @file: overflow path is read', () => {
    const r = runFence({
      overflowDir: true,
      envelopes: { 'execute:post': { point: 'execute:post', activeHooks: [hook('code-reviewer', FRAGMENT)], rendered: '' } },
    });
    assert.ok(r.stdout.includes(FRAGMENT));
  });

  test('a malformed envelope degrades to no contribution and never fails the review', () => {
    const dir = tmpDir('rev-contrib-bad-');
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{ not json');
    const script = `gsd_run() { if [ "$2" = config-get ]; then printf execute:post; else cat "${bad}"; fi; }\n${reviewerContributionFence()}\n`;
    const r = runHook('-c', [script], { interpreter: 'bash' });
    assertSeamExit(assert, r, 0);
    assert.equal(r.stdout, '');
  });

  test('the reviewer prompt carries the contributions once, after the agent skills, in one assembly', () => {
    const text = reviewWorkflowText();
    const spawn = text.slice(text.indexOf('Agent(subagent_type="gsd-code-reviewer"'));
    assert.equal(spawn.split('${REVIEWER_CONTRIBUTIONS}').length - 1, 1, 'placeholder appears exactly once in the spawn');
    assert.ok(
      spawn.indexOf('${AGENT_SKILLS_REVIEWER}') !== -1 && spawn.indexOf('${AGENT_SKILLS_REVIEWER}') < spawn.indexOf('${REVIEWER_CONTRIBUTIONS}'),
      'agent_skills guidance is preserved and comes first',
    );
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
  const template = call.slice(call.indexOf(open) + open.length, call.lastIndexOf('"')).replace(/[\\"]/g, '\\$&');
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
      assert.ok(text.includes(RULES_STEP) && text.indexOf(RULES_STEP) < text.indexOf(spawns[0]), 'the workflow gathers the rules before it spawns the reviewer');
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
      'id_seed: {the id_seed echoed above; omit this line when empty}',
      'files:',
      '  - a.js',
      '</config>',
      '<workstream>GSD_WS="{GSD_WS}"</workstream>',
      '',
      'Re-review the phase at standard depth. Write findings to phase/01-REVIEW.md.',
      'Do NOT commit the output — the orchestrator handles that.',
      'PERSONA SKILLS',
    ].join('\n'));
  });
});

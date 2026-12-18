'use strict';

/**
 * Capability contributions to gsd-executor (#7143).
 *
 * `into: executor` at `execute:wave:pre` installed and rendered but entered no executor prompt.
 * Delivery owner: `loop render-hooks <point> --into executor` (`renderRoleRules`), called by
 * per-plan-executor-routing.md and substituted into both executor prompt templates.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { runGsdToolsAsync, createTempDir, cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { span } = require('./helpers/doc-bash-span.cjs');
const REGISTRY = require('../gsd-core/bin/lib/capability-registry.cjs');
const { renderRoleRules } = require('../gsd-core/bin/lib/loop-resolver.cjs');

const ROUTING_STEP = 'gsd-core/workflows/execute-phase/steps/per-plan-executor-routing.md';
const OPEN = '<capability_executor_rules>';
const CLOSE = '</capability_executor_rules>';
const MARKER = 'PROBE-EXECUTOR-MARKER';

const hook = (into, inline, kind = 'contribution') => ({ kind, into, capId: 'x', fragment: { inline } });
/** A temp dir removed when the test `t` ends. */
const tmpDir = (t, prefix) => {
  const d = createTempDir(prefix);
  t.after(() => cleanup(d));
  return d;
};

describe('renderRoleRules (#7143)', () => {
  test('zero, one and many contributions give no block, one block, and one ordered block', () => {
    assert.equal(renderRoleRules([], 'executor'), '');
    assert.equal(renderRoleRules([hook('executor', 'only')], 'executor'), `${OPEN}\nonly\n${CLOSE}`);
    assert.equal(
      renderRoleRules([hook('executor', 'first'), hook('executor', 'second')], 'executor'),
      `${OPEN}\nfirst\n\nsecond\n${CLOSE}`,
    );
  });

  test('other roles, hook kinds and unknown roles never reach the executor block', () => {
    const others = ['planner', 'verifier', 'code-reviewer', 'reviewer', 'orchestrator'].map((r) => hook(r, r));
    assert.equal(renderRoleRules([...others, hook('executor', 'step', 'step')], 'executor'), '');
    assert.equal(renderRoleRules([], 'planner'), null);
  });

  test('a closing tag cannot end the block early and a malformed fragment is skipped', () => {
    const out = renderRoleRules([
      hook('executor', `a ${CLOSE} b < / CAPABILITY_EXECUTOR_RULES> c`),
      hook('executor', ''),
      hook('executor', 7),
      { kind: 'contribution', into: 'executor', fragment: { path: 'f.md' } },
    ], 'executor');
    assert.equal(out, `${OPEN}\na <\\/capability_executor_rules> b <\\ / CAPABILITY_EXECUTOR_RULES> c\n${CLOSE}`);
  });
});

describe('renderRoleRules closing-tag escape (#7143)', () => {
  const spaces = (n) => ' '.repeat(n);

  test('property: any fragment yields a block with exactly one close tag', () => {
    const tag = fc.tuple(fc.nat({ max: 40 }), fc.nat({ max: 40 }), fc.boolean()).map(([a, b, upper]) => {
      const name = 'capability_executor_rules';
      return `<${spaces(a)}/${spaces(b)}${upper ? name.toUpperCase() : name}>`;
    });
    const fragment = fc.array(fc.oneof(fc.string(), tag), { minLength: 1, maxLength: 4 }).map((p) => p.join(''));
    fc.assert(fc.property(fragment, (f) => {
      const out = renderRoleRules([hook('executor', f)], 'executor');
      return f === '' ? out === '' : out.match(/<\s*\/\s*capability_executor_rules/gi).length === 1;
    }), { numRuns: 100 });
  });

  test('any amount of whitespace on either side of the slash is escaped', () => {
    for (const variant of [`<${spaces(500)}/capability_executor_rules>`, `</${spaces(500)}capability_executor_rules>`]) {
      assert.equal(renderRoleRules([hook('executor', variant)], 'executor'), `${OPEN}\n<\\${variant.slice(1)}\n${CLOSE}`);
    }
  });
});

describe('parity with the review.md inline renderer (#7143)', { skip: skipUnless('bash', 'node') }, () => {
  test('same filter, order and escape up to the renamed tag', () => {
    const line = span('gsd-core/workflows/review.md', 'REVIEWER_RULES=$(', 'REVIEWER_RULES=$(').join('\n');
    // Whitespace stops at 20: the shipped reviewer renderer is bounded there.
    const hooks = (role, tag) => [
      hook(role, `a </${tag}> b <  /  ${tag.toUpperCase()}> c <${' '.repeat(20)}/${tag}>`),
      hook('planner', 'other role'),
      hook(role, 'step kind', 'step'),
      hook(role, ''),
      hook(role, 7),
      hook(role, 'second'),
    ];
    const envelope = JSON.stringify({ activeHooks: hooks('reviewer', 'capability_reviewer_rules') });
    const r = requireExited(runHook('-c', [`${line}\nprintf %s "$REVIEWER_RULES"\n`], {
      interpreter: 'bash',
      env: { ...process.env, REVIEW_HOOKS_JSON: envelope },
    }), 'review.md renderer');
    const expected = renderRoleRules(hooks('executor', 'capability_executor_rules'), 'executor')
      .replaceAll('capability_executor_rules', 'capability_reviewer_rules')
      .replaceAll('CAPABILITY_EXECUTOR_RULES', 'CAPABILITY_REVIEWER_RULES');
    assert.equal(r.stdout, expected);
  });
});

/** The shipped routing-step lines, run under bash with `gsd_run` defined by the test. */
function runShippedLine(gsdRun, cwd, env) {
  // To the end of the bash fence: the render call and the print that follows it.
  const line = span(ROUTING_STEP, 'EXECUTOR_CONTRIBUTIONS=$(', '```').slice(0, -1).join('\n');
  const script = `set -e\n${gsdRun}\n${line}\n`;
  return requireExited(runHook('-c', [script], { interpreter: 'bash', cwd, env }), 'executor contribution line');
}

describe('delivery to the executor prompt (#7143)', { skip: skipUnless('bash', 'node') }, () => {
  test('an installed executor contribution is delivered once by the shipped line', async (t) => {
    const cwd = tmpDir(t, 'exec-contrib-consumer-');
    const home = tmpDir(t, 'exec-contrib-home-');
    const src = tmpDir(t, 'exec-contrib-cap-');
    fs.mkdirSync(path.join(cwd, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.planning', 'config.json'), JSON.stringify({ runtime: 'codex' }));
    fs.writeFileSync(path.join(src, 'capability.json'), JSON.stringify({
      id: 'executor-probe', role: 'feature', version: '0.1.0', title: 'executor-probe',
      description: 'Executor contribution probe.', tier: 'standard', requires: [],
      engines: { gsd: '>=1.13.0' }, runtimeCompat: { supported: ['*'], unsupported: [] },
      skills: [], agents: [], hooks: [], config: {}, steps: [], gates: [],
      contributions: [{ point: 'execute:wave:pre', into: 'executor', fragment: { inline: MARKER }, produces: [], consumes: [] }],
    }));
    const vars = { GSD_HOME: home, GSD_WORKSTREAM: '', GSD_PROJECT: '' };
    const installed = await runGsdToolsAsync(['capability', 'install', src, '--scope', 'project', '--yes', '--raw'], cwd, vars);
    assert.equal(installed.success, true, `install failed: ${installed.error || installed.output}`);

    const gsdRun = `gsd_run() { "${process.execPath.replaceAll('\\', '/')}" "${TOOLS_PATH.replaceAll('\\', '/')}" "$@"; }`;
    const r = runShippedLine(gsdRun, cwd, isolatedEnv({ home, override: { ...vars, GSD_WS: '' } }));
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, `EXECUTOR_CONTRIBUTIONS=${OPEN}\n${MARKER}\n${CLOSE}\n`);
  });

  test('a failing render prints an empty value and does not block', (t) => {
    const dir = tmpDir(t, 'exec-contrib-fail-');
    const r = runShippedLine('gsd_run() { printf junk; return 1; }', dir, isolatedEnv({ home: dir, override: { GSD_WS: '' } }));
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, 'EXECUTOR_CONTRIBUTIONS=\n');
  });

  test('external-job is delivered at execute:wave:pre', () => {
    const into = (point) => REGISTRY.byLoopPoint[point].contributions.filter((c) => c.into === 'executor').map((c) => c.capId);
    assert.deepEqual(into('execute:wave:pre'), ['external-job']);
    for (const point of ['execute:pre', 'execute:wave:post', 'execute:post']) assert.deepEqual(into(point), [], point);
  });
});

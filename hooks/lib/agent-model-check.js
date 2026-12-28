'use strict';
// hooks/lib/agent-model-check.js — #5328: does the model a model-authored
// Agent()/Task() call passes match the one GSD resolved for that agent?
// The baseline is resolveModelInternal, recomputed at dispatch (docs/adr/5328-agent-model-guard.md, Decision 2).
// It covers each workstream an `init --ws` of this session recorded (that ADR's workstream carry amendment) and
// the one GSD_WORKSTREAM or the stored pointer selects. A carry with no readable entry, or with an expired or
// future-dated one, cannot establish the workstream: allow.
// A fresh `resolve-execution --attempt N` record (gsd-core/bin/lib/model-escalation.cjs; the same session when
// both sides know one) legitimises the escalated model.
// Never fails closed: any inability to verify is an allow.

const { resolveSentinelRoot } = require('./isolation-sentinel.js');

const ALLOW = { action: 'allow' };

// Literal copy of model-escalation's GUARDED_AGENT_TYPES so every other subagent dispatch is
// allowed before the runtime build seam and the built artifact load; a test pins the two equal.
const GUARDED_TYPES = new Set(['gsd-executor', 'gsd-verifier', 'gsd-plan-checker', 'gsd-planner']);

// `rawExpected` is every baseline's model (the recorded workstreams' and the unflagged one's): the text names each, so a
// dispatch on the root workstream is not told to use another workstream's model.
function verdict(esc, mode, type, rawPassed, rawExpected) {
  const sanitise = esc.sanitizeModelForMessage;
  const passed = typeof rawPassed === 'string' ? sanitise(rawPassed) : '';
  const passedKind = passed ? 'model' : typeof rawPassed === 'string' || rawPassed === undefined ? 'none' : 'non-string';
  const said = { model: `model="${passed}"`, none: 'no model', 'non-string': 'a non-string model' }[passedKind];
  const models = [...new Set(rawExpected.map(sanitise))];
  const named = models.map((m) => `model="${m}"`).join(' or ');
  return {
    action: mode === 'deny' ? 'block' : 'warn',
    passed,
    passedKind,
    expected: models,
    reason: `Agent model guard: subagent_type="${type}" was passed ${said}, ` +
      `but GSD resolved ${named}. Pass ${models.length > 1 ? 'one of them' : 'it'} (or, when dynamic_routing escalates ` +
      `tiers or a quota --failure-class applies, run \`resolve-execution ${type} --attempt N [--failure-class <class>]\` first to escalate deliberately).`,
  };
}

// The TDD gate split (#4696, tdd-gate-split-dispatch.md) dispatches the executor on a gate key's model on purpose.
const TDD_GATES = ['tdd-red', 'tdd-green-refactor'];

// The expected models for `type` under the workstream `args` select (['--ws', name], or [] for
// GSD_WORKSTREAM > the stored pointer): its own model first, then for gsd-executor the model of each gate
// key that has one (`inherit`: that gate passes no model). `undefined` where the guard does not apply under that candidate's
// runtime (no native tier aliases there; the candidate contributes no baseline), `null` where the model is
// unresolved or `inherit` (cannot verify). The pointer is keyed as `init` keys it
// (WORKSTREAM_SESSION_ENV_KEYS): the payload's session_id stands in for CLAUDE_CODE_SESSION_ID, which
// the host exports to `init`, and a higher-ranked session variable still wins. The caller's variable is
// restored in `finally`, so every candidate starts from it; the workstream travels as an argument, never through GSD_WORKSTREAM.
function baselineFor(store, ctx, type, session, args, seen) {
  const saved = process.env.CLAUDE_CODE_SESSION_ID;
  try {
    if (session !== undefined) process.env.CLAUDE_CODE_SESSION_ID = session;
    const { ws } = store.resolveActiveWorkstream(ctx, args, process.env, { getStored: store.peekActiveWorkstream });
    if (seen.has(ws)) return undefined; // an earlier candidate already contributed this workstream
    seen.add(ws);
    const resolver = require('../../gsd-core/bin/lib/model-resolver.cjs');
    // Only where the guard applies under this candidate's workstream (model-escalation guardApplies, shared with `init --ws`).
    const options = { persist: false, workstream: ws };
    const config = require('../../gsd-core/bin/lib/config-loader.cjs').loadConfig(ctx, options);
    if (!require('../../gsd-core/bin/lib/model-escalation.cjs').guardApplies(ctx.projectRoot, ws, config)) return undefined;
    const expected = resolver.resolveModelInternal(ctx, type, options, config);
    if (!expected || expected === 'inherit') return null;
    if (type !== 'gsd-executor') return [expected];
    return [expected, ...TDD_GATES.map((gate) => resolver.resolveModelOverride(config, `${type}:${gate}`))
      // As the workflow's resolve step: a blank or non-string entry is no entry.
      .filter((m) => typeof m === 'string' && m.trim() !== '')];
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = saved;
  }
}

/**
 * @returns {{action:'allow'}|{action:'warn'|'block', passed:string, passedKind:'model'|'none'|'non-string', expected:string[], reason:string}}
 * `passed` and `expected` are the sanitised values `reason` renders (`passed` is '' for no model and for a non-string one).
 */
function checkAgentModel(data, { clock } = {}) {
  try {
    if (!data || (data.tool_name !== 'Agent' && data.tool_name !== 'Task')) return ALLOW;
    const toolInput = data.tool_input;
    const raw = toolInput && toolInput.subagent_type;
    // The plugin install names the agent `gsd-core:<name>` (the plugin name of .claude-plugin/marketplace.json); config,
    // baseline and escalation record use the bare name. Another plugin's `<plugin>:gsd-planner` is not a GSD agent.
    const type = typeof raw === 'string' ? raw.replace(/^gsd-core:/, '') : '';
    if (!GUARDED_TYPES.has(type)) return ALLOW;

    // #3582 seam (lint-hooks-runtime-build-seam), but never compile here: on a cold tree
    // tscScript null throws (caught below: allow) instead of running tsc inside the hook.
    require('../../gsd-core/bin/ensure-runtime-build.cjs').ensureRuntimeBuild({ tscScript: null });
    const esc = require('../../gsd-core/bin/lib/model-escalation.cjs');

    const root = resolveSentinelRoot(data.cwd || process.cwd());
    const { mode, skip } = esc.readGuardMode(root);
    if (skip || mode === false) return ALLOW;

    const store = require('../../gsd-core/bin/lib/active-workstream-store.cjs');
    const session = typeof data.session_id === 'string' && data.session_id ? data.session_id : undefined;
    // Where workstreams exist, a dispatch without a session id cannot establish the workstream `init` used: allow.
    if (session === undefined && require('../../gsd-core/bin/lib/planning-workspace.cjs').listAvailableWorkstreamsFrom(root).length > 0) {
      // Under deny this allow is invisible otherwise; under warn nobody expects a verdict here. (An unusable carry reports through warnUnusableInput.)
      if (mode === 'deny') process.stderr.write('gsd: Agent model guard allowed a dispatch: no session id, so the workstream `init` used cannot be established\n');
      return ALLOW;
    }
    // realClock honours the GSD_TEST_MODE + GSD_NOW_MS pin in a hook subprocess (RULESET.TESTS.clock-seam).
    const now = (clock || require('../../gsd-core/bin/lib/clock.cjs').realClock).now();
    const ctx = require('../../gsd-core/bin/lib/project-context.cjs').resolveProjectContext(root, { explicit: root });
    const carried = store.peekInitWorkstream(ctx, session, now);
    // A carry that cannot be trusted (unreadable, with an expired or future-dated entry, or with
    // no parseable entry): the run it stands for may still dispatch, so the workstream `init`
    // used cannot be established, as with no session id.
    if (carried && carried.length === 0) return ALLOW;
    const expected = [];
    const seen = new Set();
    for (const args of [...(carried || []).map((ws) => ['--ws', ws]), []]) {
      const models = baselineFor(store, ctx, type, session, args, seen);
      if (models === undefined) continue;
      if (models === null) return ALLOW;
      expected.push(...models);
    }
    if (expected.length === 0) return ALLOW;

    // An omitted model is denied too: no stock agent pins a model in its frontmatter, so the subagent
    // would inherit the orchestrator's model, which is the drift #5328 reports.
    // tool_input.model (model-authored) and the expected model (repo config) pass through verdict()'s sanitizeModelForMessage before additionalContext.
    // No product name here: this file installs to every runtime, and tests/install.test.cjs scans it.
    const passed = typeof toolInput.model === 'string' ? toolInput.model : '';
    if (passed && expected.some((m) => esc.modelFamily(m) === esc.modelFamily(passed))) return ALLOW;
    if ((toolInput.model === undefined || toolInput.model === '') && expected.includes('inherit')) return ALLOW;
    if (passed) {
      if (esc.escalationAllows(esc.readEscalation(root, type), passed, { now, session })) return ALLOW;
    }
    return verdict(esc, mode, type, toolInput.model, expected.filter((m) => m !== 'inherit'));
  } catch {
    return ALLOW;
  }
}

module.exports = { checkAgentModel, GUARDED_TYPES, TDD_GATES };

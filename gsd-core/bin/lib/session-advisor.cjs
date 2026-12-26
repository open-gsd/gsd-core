"use strict";
/**
 * Session Advisor Module (#6208, #4796).
 *
 * Reads Claude Code's `advisorModel` from the settings files in precedence order
 * (managed > projectLocal > project > user), honors the
 * `CLAUDE_CODE_DISABLE_ADVISOR_TOOL` kill switch, and owns the one-line preamble
 * notice text printed by plan-phase, execute-phase and debug.
 *
 * Claude Code only. `--advisor`, `--settings` and non-file managed sources are not
 * observable, and Claude Code's advisor/executor pairing check is not evaluated.
 * Anything this module cannot determine reads as `unknown` and prints nothing.
 * Pure resolvers never throw; the IO seam (`detectSessionAdvisor`) never throws.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ADVISOR_MODEL_ID_MAX_LENGTH = exports.ADVISOR_MODEL_ID_CHARSET_BODY = void 0;
exports.resolveSessionAdvisor = resolveSessionAdvisor;
exports.advisorNotice = advisorNotice;
exports.detectSessionAdvisor = detectSessionAdvisor;
exports.advisorNoticeFor = advisorNoticeFor;
exports.advisorHostModifiers = advisorHostModifiers;
const host_runtime_detection_cjs_1 = require("./host-runtime-detection.cjs");
const claude_settings_sources_cjs_1 = require("./claude-settings-sources.cjs");
/** Shared with gsd-tools' MODEL_ID_CHARSET_BODY (parity-tested). */
exports.ADVISOR_MODEL_ID_CHARSET_BODY = 'A-Za-z0-9._:/@-';
/** Parity with gsd-tools' MODEL_ID_MAX_LENGTH (parity-tested). */
exports.ADVISOR_MODEL_ID_MAX_LENGTH = 200;
const ADVISOR_MODEL_ID_RE = new RegExp('^[A-Za-z0-9][' + exports.ADVISOR_MODEL_ID_CHARSET_BODY + ']*$');
/** Precedence rank per scope: the index in `CLAUDE_SETTINGS_SCOPES` (lower wins). */
const SCOPE_RANK = Object.fromEntries(claude_settings_sources_cjs_1.CLAUDE_SETTINGS_SCOPES.map((s, i) => [s, i]));
const STATUSES = new Set(['absent', 'ok', 'unreadable']);
function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}
/** Trimmed advisor model id when it is a valid, bounded, charset-clean string; otherwise null. */
function validAdvisorModel(v) {
    if (typeof v !== 'string')
        return null;
    const t = v.trim();
    if (t.length < 1 || t.length > exports.ADVISOR_MODEL_ID_MAX_LENGTH)
        return null;
    return ADVISOR_MODEL_ID_RE.test(t) ? t : null;
}
const MALFORMED = { state: 'unknown', reason: 'malformed_input' };
/**
 * Resolve the session advisor from `{ env, sources }`. `sources` are the four
 * entries `readClaudeSettingsSources` returns. The first source, in precedence
 * order, that is unreadable or carries the `advisorModel` key decides.
 */
function resolveSessionAdvisor(input) {
    try {
        if (!isPlainObject(input))
            return { ...MALFORMED };
        const env = isPlainObject(input['env']) ? input['env'] : {};
        if ((0, claude_settings_sources_cjs_1.isClaudeEnvFlagSet)(env['CLAUDE_CODE_DISABLE_ADVISOR_TOOL']))
            return { state: 'disabled' };
        const sources = input['sources'];
        if (!Array.isArray(sources))
            return { ...MALFORMED };
        for (const s of sources) {
            if (!isPlainObject(s)
                || typeof s['scope'] !== 'string' || !Object.prototype.hasOwnProperty.call(SCOPE_RANK, s['scope'])
                || typeof s['status'] !== 'string' || !STATUSES.has(s['status'])
                || (s['status'] === 'ok' && !isPlainObject(s['settings']))) {
                return { ...MALFORMED };
            }
        }
        const ordered = sources
            .map((s, i) => ({ s, i }))
            .sort((a, b) => (SCOPE_RANK[a.s['scope']]) - (SCOPE_RANK[b.s['scope']]) || a.i - b.i)
            .map((x) => x.s);
        for (const s of ordered) {
            if (s['status'] === 'unreadable')
                return { state: 'unknown', reason: 'settings_unreadable' };
            if (s['status'] !== 'ok')
                continue;
            const settings = s['settings'];
            if (!Object.prototype.hasOwnProperty.call(settings, 'advisorModel'))
                continue;
            const model = validAdvisorModel(settings['advisorModel']);
            return model === null
                ? { state: 'unknown', reason: 'invalid_value' }
                : { state: 'active', model, scope: s['scope'] };
        }
        return { state: 'none' };
    }
    catch {
        return { ...MALFORMED };
    }
}
const NOTICE_WORKFLOW_LIST = ['plan-phase', 'execute-phase', 'debug'];
const NOTICE_WORKFLOWS = new Set(NOTICE_WORKFLOW_LIST);
/**
 * The one-line preamble notice for `{ workflow, advisor, profile }`, or null.
 * ON line (#6208): an advisor is active. OFF line (#4796): no advisor, an
 * execute-phase / debug run, and a `budget` / `balanced` profile.
 */
function advisorNotice(input) {
    try {
        if (!isPlainObject(input))
            return null;
        const workflow = input['workflow'];
        const advisor = input['advisor'];
        if (typeof workflow !== 'string' || !NOTICE_WORKFLOWS.has(workflow) || !isPlainObject(advisor))
            return null;
        if (advisor['state'] === 'active') {
            const model = validAdvisorModel(advisor['model']);
            if (model === null)
                return null;
            return `Session advisor: ${model} (Claude Code). Every agent this ${workflow} run spawns inherits it, subject to the pairing check, and each advisor call re-sends that agent's full transcript, uncached. To turn it off: /advisor off, or CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1.`;
        }
        if (advisor['state'] === 'none' && (workflow === 'execute-phase' || workflow === 'debug')) {
            const profile = input['profile'];
            if (typeof profile !== 'string')
                return null;
            const p = profile.trim().toLowerCase();
            if (p !== 'budget' && p !== 'balanced')
                return null;
            return `No session advisor set. For the "${p}" profile, references/model-profiles.md ("When it's worth enabling") lists ${workflow} as a long loop where an advisor is worth considering. Each advisor call re-sends the calling agent's full transcript, uncached, and every spawned agent inherits it. Set one with /advisor <model>.`;
        }
        return null;
    }
    catch {
        return null;
    }
}
/**
 * Detect the session advisor for a project. Reads settings only on a Claude Code
 * runtime; any other runtime reads as `not_claude`. Never throws.
 */
function detectSessionAdvisor(ctx, opts = {}) {
    try {
        const env = opts.env ?? process.env;
        if ((0, host_runtime_detection_cjs_1.resolveReportedRuntime)(ctx.projectRoot, { env }) !== 'claude')
            return { state: 'not_claude' };
        return resolveSessionAdvisor({ env, sources: (0, claude_settings_sources_cjs_1.resolveClaudeSettingsSources)(ctx, env) });
    }
    catch {
        return { ...MALFORMED };
    }
}
/**
 * The preamble notice for `workflow` under `ctx`, or null. Never throws.
 * `balanced` is the default profile, as `computeProfileTier` in
 * `src/model-resolver.cts` uses.
 */
function advisorNoticeFor(ctx, workflow, config) {
    const profile = typeof config.model_profile === 'string' && config.model_profile.length > 0
        ? config.model_profile
        : 'balanced';
    return advisorNotice({ workflow, advisor: detectSessionAdvisor(ctx), profile });
}
/** `{ advisor: <model> }` when an advisor is active, else null. Never throws. */
function advisorHostModifiers(ctx) {
    const s = detectSessionAdvisor(ctx);
    return s.state === 'active' ? { advisor: s.model } : null;
}

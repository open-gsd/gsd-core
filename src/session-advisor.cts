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

import { resolveReportedRuntime } from './host-runtime-detection.cjs';
import { CLAUDE_SETTINGS_SCOPES, isClaudeEnvFlagSet, resolveClaudeSettingsSources } from './claude-settings-sources.cjs';
import type { ProjectContext } from './project-context.cjs';

/** Shared with gsd-tools' MODEL_ID_CHARSET_BODY (parity-tested). */
export const ADVISOR_MODEL_ID_CHARSET_BODY = 'A-Za-z0-9._:/@-';
/** Parity with gsd-tools' MODEL_ID_MAX_LENGTH (parity-tested). */
export const ADVISOR_MODEL_ID_MAX_LENGTH = 200;

const ADVISOR_MODEL_ID_RE = new RegExp('^[A-Za-z0-9][' + ADVISOR_MODEL_ID_CHARSET_BODY + ']*$');

type Scope = 'managed' | 'projectLocal' | 'project' | 'user';

export type AdvisorState =
  | { state: 'disabled' }
  | { state: 'active'; model: string; scope: Scope }
  | { state: 'none' }
  | { state: 'unknown'; reason: 'settings_unreadable' | 'invalid_value' | 'malformed_input' };

/** Precedence rank per scope: the index in `CLAUDE_SETTINGS_SCOPES` (lower wins). */
const SCOPE_RANK: Record<string, number> = Object.fromEntries(CLAUDE_SETTINGS_SCOPES.map((s, i) => [s, i]));
const STATUSES = new Set<string>(['absent', 'ok', 'unreadable']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Trimmed advisor model id when it is a valid, bounded, charset-clean string; otherwise null. */
function validAdvisorModel(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t.length < 1 || t.length > ADVISOR_MODEL_ID_MAX_LENGTH) return null;
  return ADVISOR_MODEL_ID_RE.test(t) ? t : null;
}

const MALFORMED: AdvisorState = { state: 'unknown', reason: 'malformed_input' };

/**
 * Resolve the session advisor from `{ env, sources }`. `sources` are the four
 * entries `readClaudeSettingsSources` returns. The first source, in precedence
 * order, that is unreadable or carries the `advisorModel` key decides.
 */
export function resolveSessionAdvisor(input: unknown): AdvisorState {
  try {
    if (!isPlainObject(input)) return { ...MALFORMED };
    const env = isPlainObject(input['env']) ? input['env'] : {};
    if (isClaudeEnvFlagSet(env['CLAUDE_CODE_DISABLE_ADVISOR_TOOL'])) return { state: 'disabled' };
    const sources = input['sources'];
    if (!Array.isArray(sources)) return { ...MALFORMED };
    for (const s of sources) {
      if (!isPlainObject(s)
        || typeof s['scope'] !== 'string' || !Object.prototype.hasOwnProperty.call(SCOPE_RANK, s['scope'])
        || typeof s['status'] !== 'string' || !STATUSES.has(s['status'])
        || (s['status'] === 'ok' && !isPlainObject(s['settings']))) {
        return { ...MALFORMED };
      }
    }
    const ordered = (sources as Array<Record<string, unknown>>)
      .map((s, i) => ({ s, i }))
      .sort((a, b) => (SCOPE_RANK[a.s['scope'] as string]) - (SCOPE_RANK[b.s['scope'] as string]) || a.i - b.i)
      .map((x) => x.s);
    for (const s of ordered) {
      if (s['status'] === 'unreadable') return { state: 'unknown', reason: 'settings_unreadable' };
      if (s['status'] !== 'ok') continue;
      const settings = s['settings'] as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(settings, 'advisorModel')) continue;
      const model = validAdvisorModel(settings['advisorModel']);
      return model === null
        ? { state: 'unknown', reason: 'invalid_value' }
        : { state: 'active', model, scope: s['scope'] as Scope };
    }
    return { state: 'none' };
  } catch {
    return { ...MALFORMED };
  }
}

const NOTICE_WORKFLOW_LIST = ['plan-phase', 'execute-phase', 'debug'] as const;
export type NoticeWorkflow = (typeof NOTICE_WORKFLOW_LIST)[number];
const NOTICE_WORKFLOWS = new Set<string>(NOTICE_WORKFLOW_LIST);

/**
 * The one-line preamble notice for `{ workflow, advisor, profile }`, or null.
 * ON line (#6208): an advisor is active. OFF line (#4796): no advisor, an
 * execute-phase / debug run, and a `budget` / `balanced` profile.
 */
export function advisorNotice(input: unknown): string | null {
  try {
    if (!isPlainObject(input)) return null;
    const workflow = input['workflow'];
    const advisor = input['advisor'];
    if (typeof workflow !== 'string' || !NOTICE_WORKFLOWS.has(workflow) || !isPlainObject(advisor)) return null;
    if (advisor['state'] === 'active') {
      const model = validAdvisorModel(advisor['model']);
      if (model === null) return null;
      return `Session advisor: ${model} (Claude Code). Every agent this ${workflow} run spawns inherits it, subject to the pairing check, and each advisor call re-sends that agent's full transcript, uncached. To turn it off: /advisor off, or CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1.`;
    }
    if (advisor['state'] === 'none' && (workflow === 'execute-phase' || workflow === 'debug')) {
      const profile = input['profile'];
      if (typeof profile !== 'string') return null;
      const p = profile.trim().toLowerCase();
      if (p !== 'budget' && p !== 'balanced') return null;
      return `No session advisor set. For the "${p}" profile, references/model-profiles.md ("When it's worth enabling") lists ${workflow} as a long loop where an advisor is worth considering. Each advisor call re-sends the calling agent's full transcript, uncached, and every spawned agent inherits it. Set one with /advisor <model>.`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Detect the session advisor for a project. Reads settings only on a Claude Code
 * runtime; any other runtime reads as `not_claude`. Never throws.
 */
export function detectSessionAdvisor(
  ctx: ProjectContext,
  opts: { env?: Record<string, string | undefined> } = {},
): AdvisorState | { state: 'not_claude' } {
  try {
    const env = opts.env ?? process.env;
    if (resolveReportedRuntime(ctx.projectRoot, { env }) !== 'claude') return { state: 'not_claude' };
    return resolveSessionAdvisor({ env, sources: resolveClaudeSettingsSources(ctx, env) });
  } catch {
    return { ...MALFORMED };
  }
}

/**
 * The preamble notice for `workflow` under `ctx`, or null. Never throws.
 * `balanced` is the default profile, as `computeProfileTier` in
 * `src/model-resolver.cts` uses.
 */
export function advisorNoticeFor(
  ctx: ProjectContext,
  workflow: NoticeWorkflow,
  config: { model_profile?: unknown },
): string | null {
  const profile = typeof config.model_profile === 'string' && config.model_profile.length > 0
    ? config.model_profile
    : 'balanced';
  return advisorNotice({ workflow, advisor: detectSessionAdvisor(ctx), profile });
}

/** `{ advisor: <model> }` when an advisor is active, else null. Never throws. */
export function advisorHostModifiers(ctx: ProjectContext): { advisor: string } | null {
  const s = detectSessionAdvisor(ctx);
  return s.state === 'active' ? { advisor: s.model } : null;
}

/**
 * Gate Predicate Evaluator — issue #2008 / ADR-2008
 *
 * Pure, deps-injected evaluator for capability gate `check.predicate` blocks.
 *
 * Background: the loop-resolver renders active gate hooks (carrying their
 * `check.predicate` declarations) but, prior to #2008, nothing EVALUATED a
 * declared predicate for non-built-in capabilities — `check.query` was the only
 * enforced shape (dispatched via `gsd_run check <query>`), and `check.predicate`
 * was declaration-only. This module is the generic evaluation path.
 *
 * The workflow gate-dispatch calls this evaluator (via the `gsd_exec check predicate`
 * subcommand, implemented by gate-predicate.cts) for any gate whose `check` carries a
 * `predicate` instead of a `query`. The evaluator dispatches by `predicate.kind`
 * and returns the existing `{ block, message }` gate contract. A THROWN error
 * (malformed predicate / unknown kind) is mapped by the CLI wrapper to a
 * non-zero check-command exit, which the workflow's two-step gate contract treats
 * as a step-1 command failure (routed per the gate's `onError`).
 *
 * Built-in kinds: `command-exit-zero` runs a declared command in a bounded
 * `sh -c` subprocess; `artifact-frontmatter-equals` compares a declared value
 * with frontmatter read through injected artifact dependencies. See ADR-2008
 * for the full contracts.
 *
 * This is a leaf pure module: no fs, no child_process, no config — the subprocess
 * seam is injected so the evaluator is trivially testable without spawning.
 */

import path from 'node:path';
import { capCodeUnits } from './code-unit-cap.cjs';
import { firstUnprovenMarker } from './token-scanner.cjs';
import { escapeRegex } from './pattern.cjs';

// ─── Public constants ─────────────────────────────────────────────────────────

/** Default command timeout for `command-exit-zero` (30s). Matches execTool default. */
const COMMAND_EXIT_ZERO_DEFAULT_TIMEOUT_MS = 30_000;

/** Hard cap on the whole gate `message` (prefix + output tail, or prefix + command head on timeout). */
const COMMAND_MAX_OUTPUT_CHARS = 2000;

/** Hard cap on the declared command length (defense-in-depth against ARGV overflow / abuse). */
const COMMAND_MAX_LENGTH = 4096;

/** Predicate kinds this evaluator recognises (extensible — add to KIND_TABLE). */
const EVALUATOR_KINDS = Object.freeze(['command-exit-zero', 'artifact-frontmatter-equals']);

/** The names of the three phase-context environment values: the placeholders a gate command may expand. */
const PHASE_ENV_KEYS = Object.freeze({ GSD_GATE_PHASE_NUMBER: 'phaseNumber', GSD_GATE_PHASE_DIR: 'phaseDir', GSD_GATE_PHASE_REQ_IDS: 'phaseReqIds' } as const);
const PHASE_ENV_NAMES = Object.freeze(Object.keys(PHASE_ENV_KEYS));

/** `reason` of a thrown phase-value refusal. */
const PHASE_REFUSAL_REASON = Object.freeze({ UNPROVABLE_PLACEHOLDER: 'unprovable-placeholder', OPTION_LIKE_VALUE: 'option-like-phase-value' });

/**
 * The kinds that run a manifest-declared command (#7971). The capability trust gate discloses each
 * gate of these kinds and asks for consent. A new kind that starts a program must be listed here.
 */
const COMMAND_KINDS: ReadonlyArray<string> = Object.freeze(['command-exit-zero']);

// ─── Types (internal; runtime API is the `export =` block) ────────────────────

interface PredicateContext {
  /** Project root — also the cwd of the bounded subprocess. */
  cwd: string;
  phaseNumber?: string;
  phaseDir?: string;
  phaseReqIds?: string;
}

interface BoundedShellResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

interface PredicateDeps {
  runBoundedShell(opts: { command: string; cwd: string; timeoutMs: number; env: Record<string, string> }): BoundedShellResult;
  /** All distinct matches for the artifact, in any order; `[]` when absent. Entries must be realpaths: the evaluator dedupes by string, so a symlink to one file counts once only if both names resolve to the same path. */
  findPhaseArtifact(phaseDir: string, artifactSuffix: string): string[];
  readFrontmatter(filePath: string): Record<string, unknown>;
}

interface PredicateResult {
  block: boolean;
  message: string;
  details?: Record<string, unknown>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Retired GSD spellings collide with shell expansion and must never reach the shell. */
const LEGACY_CONTEXT_PLACEHOLDER_RE = /\$(?:\{[#!]?)?PHASE_(NUMBER|DIR|REQ_IDS)\b/;

/** Refusal of a retired spelling: names the variable it found and the one to use instead. */
class LegacyContextPlaceholderError extends Error {
  readonly retired: string;
  readonly replacement: string;
  constructor(suffix: string) {
    super(`command-exit-zero predicate no longer accepts $PHASE_${suffix} (including braced and parameter-expansion forms); use "$GSD_GATE_PHASE_${suffix}" (phase context is passed as environment data)`);
    this.name = 'LegacyContextPlaceholderError';
    this.retired = `PHASE_${suffix}`;
    this.replacement = `GSD_GATE_PHASE_${suffix}`;
  }
}

/**
 * Throw unless every phase placeholder is provably in plain double quotes in a position the allow rule of
 * token-scanner.cts (`allowedPosition`) accepts: unquoted, the value splits into words; as an assignment to
 * `PS4` or a prefix of a command, it can run as code. The check is a conservative refusal (`firstUnprovenMarker`),
 * so it also refuses some correct commands: pass the placeholder to a script as its argument (`sh check.sh "$GSD_GATE_PHASE_DIR"`).
 * The throw is the gate's existing "unevaluable" path (a `usage` failure).
 */
function assertEveryPlaceholderDoubleQuoted(command: string): void {
  const name = firstUnprovenMarker(command, PHASE_ENV_NAMES);
  if (name !== undefined) {
    const message = `gate command uses $${name} in a position this check does not allow: write "$${name}" in plain double quotes as an assignment value, a redirection target or an argument of an allowed command; or pass it to a script as an argument: sh check.sh "$${name}" (docs/reference/gate-predicates.md, "Allowed positions")`;
    throw Object.assign(new Error(message), { reason: PHASE_REFUSAL_REASON.UNPROVABLE_PLACEHOLDER, placeholder: name });
  }
}

/**
 * `prefix` + `text` capped at COMMAND_MAX_OUTPUT_CHARS in total, keeping the TAIL (errors land last;
 * ADR-2008) or the HEAD (a command's program name). `capCodeUnits` owns the surrogate-safe cut: the
 * cap counts UTF-16 units, so a plain cut can orphan half a surrogate pair (U+FFFD in JSON).
 * A prefix that alone fills the cap leaves no room for text: the prefix is cut to the cap.
 */
function prefixedCap(prefix: string, text: string, keep: 'head' | 'tail'): string {
  const budget = COMMAND_MAX_OUTPUT_CHARS - prefix.length;
  // Guard for a malformed `exitCode` (a long non-numeric string); a real prefix is under 45 characters.
  if (budget <= 0) return capCodeUnits(prefix, COMMAND_MAX_OUTPUT_CHARS, 'head');
  return prefix + capCodeUnits(text, budget, keep);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

// ─── Kind: command-exit-zero ──────────────────────────────────────────────────

function evaluateCommandExitZero(
  predicate: Record<string, unknown>,
  ctx: PredicateContext,
  deps: PredicateDeps,
): PredicateResult {
  const command = predicate['command'];
  if (!isNonEmptyString(command)) {
    throw new Error('command-exit-zero predicate requires a non-empty string "command"');
  }
  if (command.length > COMMAND_MAX_LENGTH) {
    throw new Error(`command-exit-zero predicate "command" exceeds max length ${COMMAND_MAX_LENGTH}`);
  }

  let timeoutMs = COMMAND_EXIT_ZERO_DEFAULT_TIMEOUT_MS;
  const rawTimeout = predicate['timeout'];
  if (rawTimeout !== undefined) {
    if (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
      throw new Error('command-exit-zero predicate "timeout" must be a positive finite number (seconds)');
    }
    // The shell seam reads 0 as no limit.
    timeoutMs = Math.max(1, Math.floor(rawTimeout * 1000));
  }

  const legacyPlaceholder = LEGACY_CONTEXT_PLACEHOLDER_RE.exec(command);
  if (legacyPlaceholder) {
    throw new LegacyContextPlaceholderError(legacyPlaceholder[1]);
  }

  // Only the capability-authored command is shell code. Context reaches the child
  // as environment data; even shell metacharacters in a value cannot rewrite it.
  assertEveryPlaceholderDoubleQuoted(command);
  const env = Object.fromEntries(Object.entries(PHASE_ENV_KEYS).map(([name, key]) => [name, ctx[key] ?? '']));
  // Quoted, a value is one word, but a leading "-" makes the command read it as an option (`find "-delete"`).
  for (const [name, value] of Object.entries(env)) {
    if (value.startsWith('-') && new RegExp(`\\$\\{?${escapeRegex(name)}\\b`).test(command)) {
      throw Object.assign(new Error(`$${name} starts with "-", so the gate command would read it as an option`), { reason: PHASE_REFUSAL_REASON.OPTION_LIKE_VALUE, placeholder: name });
    }
  }
  const res = deps.runBoundedShell({ command, cwd: ctx.cwd, timeoutMs, env });
  const hasStderr = isNonEmptyString(res.stderr);

  if (res.timedOut) {
    const prefix = `command timed out after ${Math.round(timeoutMs / 1000)}s: `;
    return {
      block: true,
      // The command's head (program name, leading args) identifies it; only stderr is tail-capped.
      message: hasStderr
        ? prefixedCap(prefix, res.stderr, 'tail')
        : prefixedCap(prefix, command, 'head'),
      details: { kind: 'command-exit-zero', timedOut: true, signal: res.signal },
    };
  }

  if (res.exitCode === 0) {
    return {
      block: false,
      message: 'command exited 0',
      details: { kind: 'command-exit-zero', exitCode: 0 },
    };
  }

  // Non-zero (incl. null exit from a signal kill) => block. Surface code + stderr/stdout tail.
  const code = res.exitCode === null ? '<none>' : String(res.exitCode);
  const output = hasStderr ? res.stderr : isNonEmptyString(res.stdout) ? res.stdout : '';
  return {
    block: true,
    message: output ? prefixedCap(`command exited ${code}: `, output, 'tail') : `command exited ${code}`,
    details: { kind: 'command-exit-zero', exitCode: res.exitCode, signal: res.signal },
  };
}

// ─── Kind: artifact-frontmatter-equals ──────────────────────────────────────────

function evaluateArtifactFrontmatterEquals(
  predicate: Record<string, unknown>,
  ctx: PredicateContext,
  deps: PredicateDeps,
): PredicateResult {
  const artifactSuffix = predicate['artifact'];
  if (!isNonEmptyString(artifactSuffix)) {
    throw new Error('artifact-frontmatter-equals predicate requires a non-empty string "artifact"');
  }
  const field = predicate['field'];
  if (!isNonEmptyString(field)) {
    throw new Error('artifact-frontmatter-equals predicate requires a non-empty string "field"');
  }
  const expectedValue = predicate['equals'];
  if (expectedValue === undefined) {
    throw new Error('artifact-frontmatter-equals predicate requires an "equals" key');
  }
  const targetDir = isNonEmptyString(ctx.phaseDir) ? ctx.phaseDir : ctx.cwd;
  // Plain `.sort()` (no locale) so the outcome never depends on directory listing order (#5313).
  // Set: finders return realpaths, so a symlink to the same file is one artifact, not two.
  const found: unknown = deps.findPhaseArtifact(targetDir, artifactSuffix);
  // A pre-#5313 dep returned `string | null`; a silent null -> "not found" block or per-character spread would mislead.
  if (!Array.isArray(found)) {
    throw new Error('predicate deps "findPhaseArtifact" must return an array of paths');
  }
  const candidates = [...new Set(found as string[])].sort();
  if (candidates.length === 0) {
    return {
      block: true,
      message: `Artifact matching ${artifactSuffix} not found in ${targetDir}`,
      details: { kind: 'artifact-frontmatter-equals', artifactNotFound: true },
    };
  }

  // #5313: never pick one of several matches (listing order is OS-dependent); a throw would fail open via onError.
  if (candidates.length > 1) {
    const names = candidates.map((c) => path.relative(targetDir, c).split(path.sep).join('/')).join(', ');
    return {
      block: true,
      message: `Multiple artifacts match ${artifactSuffix} in ${targetDir}: ${names}; remove or rename all but one`,
      details: { kind: 'artifact-frontmatter-equals', ambiguous: true, candidates },
    };
  }

  const fm = deps.readFrontmatter(candidates[0]);

  const actualValue = fm[field];
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  const expectedStr = typeof expectedValue === 'object' ? JSON.stringify(expectedValue) : String(expectedValue);
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  const actualStr = typeof actualValue === 'object' ? JSON.stringify(actualValue) : String(actualValue);

  const matches = actualValue === expectedValue || (actualValue !== undefined && actualValue !== null && actualStr === expectedStr);
  if (matches) {
    return {
      block: false,
      message: `Frontmatter field "${field}" matches expected value (${expectedStr})`,
      details: { kind: 'artifact-frontmatter-equals', match: true },
    };
  }

  return {
    block: true,
    message: `Frontmatter field "${field}" in ${artifactSuffix} is ${actualStr}, expected ${expectedStr}`,
    details: { kind: 'artifact-frontmatter-equals', match: false, actual: actualValue, expected: expectedValue },
  };
}

// ─── Kind dispatch table ──────────────────────────────────────────────────────

const KIND_TABLE: Record<string, (p: Record<string, unknown>, ctx: PredicateContext, deps: PredicateDeps) => PredicateResult> = {
  'command-exit-zero': evaluateCommandExitZero,
  'artifact-frontmatter-equals': evaluateArtifactFrontmatterEquals,
};

// Cut a command-exit-zero predicate's timeout (default or declared, seconds) to the time left; other kinds pass through.
function capCommandTimeout(predicate: unknown, leftMs: number): unknown {
  const p = predicate as { kind?: unknown; timeout?: unknown } | null;
  if (p === null || typeof p !== 'object' || p.kind !== 'command-exit-zero') return predicate;
  // A non-number timeout goes on to the evaluator, which refuses it.
  if (p.timeout !== undefined && typeof p.timeout !== 'number') return predicate;
  const own = p.timeout ?? COMMAND_EXIT_ZERO_DEFAULT_TIMEOUT_MS / 1000;
  return { ...p, timeout: Math.min(own, Math.max(leftMs, 1) / 1000) };
}

// ─── Public entry point ───────────────────────────────────────────────────────

/**
 * Evaluate a capability gate `check.predicate`.
 *
 * Returns `{ block, message }` for any successfully-recognised predicate.
 * THROWS for a malformed predicate, missing context/deps, or unknown `kind` —
 * the CLI wrapper converts a throw into a non-zero check-command exit so the
 * workflow's `onError` (step-1) contract applies. This keeps the gate fail-closed
 * without conflating an evaluator bug with a legitimate gate-block decision.
 */
function evaluatePredicate(predicate: unknown, context: unknown, deps: unknown): PredicateResult {
  if (!predicate || typeof predicate !== 'object' || Array.isArray(predicate)) {
    throw new Error('predicate must be an object');
  }
  const ctx = context as PredicateContext;
  if (!ctx || typeof ctx.cwd !== 'string' || ctx.cwd.length === 0) {
    throw new Error('predicate context requires a non-empty "cwd"');
  }
  const d = deps as PredicateDeps;
  if (!d || typeof d.runBoundedShell !== 'function') {
    throw new Error('predicate deps require a "runBoundedShell" function');
  }

  const pred = predicate as Record<string, unknown>;
  const kind = pred['kind'];
  if (typeof kind !== 'string' || kind.length === 0) {
    throw new Error('predicate.kind must be a non-empty string');
  }
  if (kind === 'artifact-frontmatter-equals') {
    if (typeof d.findPhaseArtifact !== 'function') {
      throw new Error('predicate deps require a "findPhaseArtifact" function');
    }
    if (typeof d.readFrontmatter !== 'function') {
      throw new Error('predicate deps require a "readFrontmatter" function');
    }
  }

  // Own keys only: a kind such as "constructor" names no handler.
  const handler = Object.prototype.hasOwnProperty.call(KIND_TABLE, kind) ? KIND_TABLE[kind] : undefined;
  if (!handler) {
    throw new Error(`Unknown predicate kind: "${kind}". Known kinds: ${EVALUATOR_KINDS.join(', ')}`);
  }
  return handler(pred, ctx, d);
}

export = {
  LEGACY_CONTEXT_PLACEHOLDER_RE,
  LegacyContextPlaceholderError,
  evaluatePredicate,
  evaluateCommandExitZero,
  capCommandTimeout,
  COMMAND_EXIT_ZERO_DEFAULT_TIMEOUT_MS,
  COMMAND_MAX_OUTPUT_CHARS,
  COMMAND_MAX_LENGTH,
  EVALUATOR_KINDS,
  PHASE_ENV_NAMES,
  PHASE_REFUSAL_REASON,
  COMMAND_KINDS,
};

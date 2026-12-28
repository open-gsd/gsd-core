/**
 * Command Argument Projection Module (ADR-457 build-at-publish: the
 * hand-written bin/lib/command-arg-projection.cjs collapsed to a TypeScript
 * source of truth).
 *
 * ADR-3473 §8.4 ("failure is a value"): `parseNamedArgs` is now strict and
 * returns a `Result` instead of silently accepting unrecognized or stray
 * positional tokens. See .gsd/phase/feat-3884-failure-is-a-value/40-design.md
 * for the full behavior table (A1-A18) and negative-space section (N1-N8).
 *
 * Shared helpers for command-family adapters to project argv tokens into
 * typed named values and multi-word segments.
 * `requiredFlags` (ADR-4909 D1, #6087) turns a missing value-flag into InvalidArgs.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
const { ERROR_REASON, formatDiagnosticToken, printableArg } = io;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6088: phase-id.cjs is an export= CommonJS module
import phaseId = require('./phase-id.cjs');
const { isCustomPhaseId, normalizePhaseName } = phaseId;

// Structurally identical to io.cts's own (unexported) ErrorReasonValue type —
// both are computed from the SAME ERROR_REASON object, so the two never
// drift. Needed here (rather than a plain `string`) so `parseNamedArgsOrExit`
// can accept a real ERROR_REASON-typed callback (e.g. io.cts's `error`)
// directly: a `fail` parameter typed with a bare `string` second argument
// fails TypeScript's contravariant function-parameter check against a
// callback whose real signature narrows that argument to ErrorReasonValue.
export type ErrorReasonValue = (typeof ERROR_REASON)[keyof typeof ERROR_REASON];

// ─── Types ────────────────────────────────────────────────────────────────────

export interface NamedArgSpec {
  valueFlags?: string[];
  /**
   * A required value flag (ADR-4909 D1, #6087). Members must be a subset of
   * `valueFlags`; a missing, empty, or flag-shaped value is an InvalidArgs
   * result. Declare a flag required only when its handler already fails
   * without it (Hyrum's Law).
   */
  requiredFlags?: string[];
  booleanFlags?: string[];
  /**
   * Accepted without a value and then dropped: no `data` entry, and not listed as
   * accepted in the unknown-flag text. For a flag callers already pass that
   * changes nothing (`--json` on a verb that prints JSON anyway, #6088).
   */
  ignoredFlags?: string[];
  /**
   * Optional-value flags (added for `--wave`, ADR-3473 Bucket-A correction —
   * `--wave` was misclassified as Bucket C and is in fact a documented,
   * shipped, user-facing form: commands/gsd/execute-phase.md:4,48 and
   * gsd-core/workflows/execute-phase.md:84 extract the value from
   * `$ARGUMENTS` and forward it to the workflow, not to this CLI seam).
   * #2932 (commands/gsd/execute-phase.md:53) records the flag's semantics as
   * token-PRESENCE: `--wave N` is active only if the literal `--wave` token
   * is present. This CLI layer therefore only needs to know the flag was
   * *seen* — the value belongs to the workflow, not to `data`.
   *
   * EXTRACTION: resolves to `true`/`false` exactly like a `booleanFlags`
   * entry — presence only. The #2932 guarantee that `parseNamedArgs`
   * materializes `false` and never leaks `undefined` for an absent flag
   * holds for this kind too.
   * VALIDATION: when the token is `--<name>` for an optional-value flag, the
   * cursor advances by 2 if a next token exists and is NOT flag-shaped
   * (consuming the value so it isn't reported as a stray positional),
   * otherwise by 1.
   * The value is intentionally NOT surfaced in `data` — callers that need it
   * read raw argv themselves (see `execute-phase`'s `args[2]` positional and
   * the shell-side `WAVE_PARAM` reconstruction cited above). This is a
   * single-purpose escape hatch for `--wave`-shaped flags only; it is not a
   * general "value flags are actually optional" mode.
   */
  optionalValueFlags?: string[];
  /**
   * `--name=value` is also accepted (ADR-4909 D1 seam-kinds table). Subset of
   * `valueFlags`. `--name=` counts as present without a value (`null`). Reader:
   * resolve-execution, loop render-hooks, effort sync, update-context,
   * context-predicates, project-instruction-file, record-dispatch-isolation.
   */
  eqFlags?: string[];
  /**
   * Present without a value is InvalidArgs `Missing value for --name`; an absent
   * flag stays `null`. Subset of `valueFlags`. "Without a value" means no next
   * token, a flag-shaped next token, an empty next token (`--name ''`), or an
   * empty / whitespace-only `--name=` value; `emptyValueFlags` and
   * `emptyEqFlags` relax the two empty forms. A whitespace-only NEXT token is a
   * value. For a `repeatableFlags` member the LAST occurrence is the one
   * checked (the one a last-wins reader takes). Reader: loop render-hooks,
   * context-predicates, resolve-execution, update-context, effort sync.
   */
  nonEmptyFlags?: string[];
  /**
   * A literal empty next token (`--name ''`) is a value, not a missing one; it
   * surfaces as `''`. Subset of `nonEmptyFlags`. Reader: resolve-execution,
   * update-context.
   */
  emptyValueFlags?: string[];
  /**
   * The `emptyEqFlags` members that are deliberately neither `nonEmptyFlags` nor `repeatableFlags`, so a
   * bare flag is never refused. Subset of `emptyEqFlags`. Reader: loop render-hooks.
   */
  loneEmptyEqFlags?: string[];
  /**
   * `--name=` (and a whitespace-only `--name= `) is a value, not a missing one;
   * it surfaces as typed (`''`). Subset of `eqFlags`, and of `nonEmptyFlags`,
   * `repeatableFlags` or `loneEmptyEqFlags`. Without `nonEmptyFlags` the flag is never refused: `--name=` reads as `''` and a bare `--name` as
   * `null`. Reader: resolve-execution, update-context, effort sync, loop
   * render-hooks.
   */
  emptyEqFlags?: string[];
  /**
   * The `--name=value` form surfaces its value with surrounding whitespace
   * trimmed; the space form (`--name value`) is passed through untouched. A
   * whitespace-only `--name=` value is missing for `nonEmptyFlags`. Subset of
   * `eqFlags`. Reader: loop render-hooks.
   */
  trimEqFlags?: string[];
  /**
   * Flag -> prefix: a `--name=value` whose value starts with the prefix counts
   * as present without a value for `nonEmptyFlags` (the `--class==A` typo shape);
   * the space form is unaffected. Keys must be a subset of `eqFlags` and
   * `nonEmptyFlags`. Reader: context-predicates.
   */
  eqRejectPrefix?: Record<string, string>;
  /**
   * A whitespace-only value counts as missing in both forms (`--name '  '`,
   * `--name '\t'`, `--name=  `), overriding `emptyValueFlags` / `emptyEqFlags`.
   * Subset of `nonEmptyFlags`. Reader: context-predicates.
   */
  blankIsMissingFlags?: string[];
  /**
   * Template for the missing-value InvalidArgs `reason` of a `nonEmptyFlags`
   * member; `{flag}` is replaced by `--name`. Default `Missing value for --name`.
   * Keeps a verb's shipped wording inside the seam.
   */
  missingValueMessage?: string;
  /**
   * A bare `--name` yields `''` instead of `null`, so presence is read from
   * `data`. Subset of `valueFlags`. Reader: stamp-codebase-map `--files`,
   * milestone complete `--release-map`.
   */
  bareEmptyFlags?: string[];
  /**
   * `data[name]` is a `string[]` of every occurrence's value, in order; an
   * occurrence with no value (absent, empty or flag-shaped next token, or
   * `--name=`) contributes nothing, so a required repeatable flag needs at least
   * one non-empty value. Subset of `valueFlags`. Reader: prompt-budget
   * `--plan-file`, restore-custom-files `--config-dir` (last wins, with
   * `nonEmptyFlags`).
   */
  repeatableFlags?: string[];
  /**
   * May occur once: a second occurrence, in either form and with or without a
   * value, is InvalidArgs `--name given more than once`, also under positionals
   * 'rest'. Subset of `valueFlags`, disjoint from `repeatableFlags`. For a flag
   * where taking the first of two values would silently drop a choice. Reader:
   * find-phase `--milestone` (#6978).
   */
  singleFlags?: string[];
  /**
   * Each occurrence starts a run collecting non-`--` tokens up to the next
   * list flag of this spec. A token consumed as the value of a value,
   * optional-value or eq flag is not collected; any other flag token inside a
   * run is skipped by extraction but still validated (a bare `--` is skipped
   * and accepted). Repeated runs merge. `data[name]` is a `string[]`.
   * Independent kind: disjoint from every other kind. This is gsd-tools.cjs
   * `collectListFlagValues`. Reader: commit `--files`/`--files-removed`,
   * commit-to-subrepo `--files`.
   */
  listFlags?: string[];
  /**
   * Collects tokens after the first `--name` up to the next `--`-prefixed
   * token, joined with spaces, or `null` (the `parseMultiwordArg` semantics).
   * Independent kind: disjoint from every other kind. Reader: milestone
   * complete `--name`, scaffold `--name`.
   */
  multiwordFlags?: string[];
  /**
   * Tokens after the first literal `--` are not validated and are returned in
   * `data['--']` (always `[]` when no `--` is present). Reader: review-lane
   * explicit-from-argv. Flag extraction ignores those tokens.
   */
  passthroughAfter?: '--';
  /**
   * Count of leading argv slots the CALLER owns and reads itself (args[0] =
   * family, args[1] = subcommand, plus any documented positional).
   * Validation begins at this index. 'rest' means the caller consumes all
   * remaining tokens as free text; undeclared-flag rejection is disabled
   * entirely for that call (documented exemption, e.g. `init quick`).
   */
  positionals: number | 'rest';
  /**
   * Order-free or variadic positional words past the boundary (commit message
   * words, package names) are accepted instead of reported as stray
   * positionals; flag-shaped tokens are still validated, so an undeclared flag
   * is still rejected. Requires a numeric `positionals`. Extraction is
   * unchanged: the words are not added to `data`. Reader: resolve-execution,
   * pr-subrepo.
   */
  freePositionals?: true;
  /**
   * `positionals` is then the most words (verb tokens included) that may stand
   * anywhere among the flags, and every flag-shaped token is checked, the word
   * slots included. Read the words with `positionalWords`. Not combinable with
   * `positionals` 'rest' or `freePositionals`. Reader: the core command families.
   */
  interleavedPositionals?: true;
  /**
   * Every occurrence must carry a value, not only the one `nonEmptyFlags`
   * checks (the first, or the last of a repeatable flag). Subset of
   * `nonEmptyFlags`. Reader: init `--phase`, verification `--files`.
   */
  everyValueFlags?: string[];
  /**
   * A token matching `/^-[A-Za-z]/` past the positional boundary is a flag
   * token; short flags are never declared, so it is an unknown flag. `-1` and
   * `-` stay ordinary tokens. For verbs where an accepted-but-ignored short
   * flag would turn a preview into a mutation (todo complete, config-new-project).
   */
  rejectShortFlags?: true;
  /**
   * Template for the unknown-flag InvalidArgs `reason`; `{flag}` is replaced by
   * the raw token and the "accepted:" list is omitted. Keeps a verb's shipped
   * wording (`Unknown flag for todo complete: {flag}`) inside the seam.
   */
  unknownFlagMessage?: string;
  /**
   * The next token is the value, whatever it starts with, so a free text such as
   * a plan that opens with `---` is data; only a missing token is no value
   * (`null`). That token is never read as a flag, a word, a list member or the
   * `--` of a passthrough. Subset of `valueFlags`, disjoint from `eqFlags`,
   * `optionalValueFlags`, `singleFlags` and `repeatableFlags` (`--name=value` is
   * not the flag). Reader: quick-batch (#6089).
   */
  verbatimFlags?: string[];
}

export type ParsedNamedArgs = Record<string, string | boolean | null | string[]>;

/** Parsed shape when the spec declares no array-valued kind (listFlags, repeatableFlags, passthroughAfter). */
export type ScalarNamedArgs = Record<string, string | boolean | null>;

/** A NamedArgSpec that cannot yield array values; selects the `ScalarNamedArgs` overload. */
export type ScalarNamedArgSpec = Omit<NamedArgSpec, 'repeatableFlags' | 'listFlags' | 'passthroughAfter'> & {
  repeatableFlags?: undefined;
  listFlags?: undefined;
  passthroughAfter?: undefined;
};

export type NamedArgsResult<D = ParsedNamedArgs> =
  | { ok: true; data: D }
  | { ok: false; kind: 'InvalidArgs'; arg: string; reason: string; exitReason: ErrorReasonValue };

// ─── Internal helpers ─────────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * ADR-3473 Decision 2: both ends of this seam are gsd-core's own source, so a
 * malformed spec (a stale call site still using the legacy
 * `parseNamedArgs(args, valueFlags, booleanFlags)` shape, or a missing spec
 * entirely) is an internal invariant violation, not user input — it throws
 * loudly instead of destructuring `undefined` off a Result.
 */
function assertValidSpec(spec: unknown): asserts spec is NamedArgSpec {
  if (!isPlainObject(spec)) {
    throw new TypeError(
      'parseNamedArgs: spec must be an object of shape ' +
        '{ valueFlags?: string[], booleanFlags?: string[], positionals: number | "rest" }. ' +
        'Received a missing, array, or non-object value — this is the legacy ' +
        'parseNamedArgs(args, valueFlags, booleanFlags) call shape, retired by ADR-3473 §8.4.',
    );
  }
  const positionals = spec.positionals;
  const positionalsValid =
    positionals === 'rest' ||
    (typeof positionals === 'number' && Number.isInteger(positionals) && positionals >= 0);
  if (!positionalsValid) {
    throw new TypeError(
      'parseNamedArgs: spec.positionals must be a non-negative integer or the literal "rest" ' +
        `— received ${JSON.stringify(positionals)}.`,
    );
  }
  if (spec.freePositionals !== undefined && (spec.freePositionals !== true || positionals === 'rest')) {
    throw new TypeError(
      'parseNamedArgs: spec.freePositionals must be true and cannot be combined with positionals "rest" ' +
        `— received freePositionals ${JSON.stringify(spec.freePositionals)} with positionals ${JSON.stringify(positionals)}.`,
    );
  }
  if (
    spec.interleavedPositionals !== undefined &&
    (spec.interleavedPositionals !== true || positionals === 'rest' || spec.freePositionals !== undefined)
  ) {
    throw new TypeError(
      'parseNamedArgs: spec.interleavedPositionals must be true and cannot be combined with positionals "rest" or freePositionals ' +
        `— received ${JSON.stringify(spec.interleavedPositionals)} with positionals ${JSON.stringify(positionals)}.`,
    );
  }
  if (spec.rejectShortFlags !== undefined && spec.rejectShortFlags !== true) {
    throw new TypeError(
      `parseNamedArgs: spec.rejectShortFlags must be true — received ${JSON.stringify(spec.rejectShortFlags)}.`,
    );
  }
  if (
    spec.unknownFlagMessage !== undefined &&
    (typeof spec.unknownFlagMessage !== 'string' || !spec.unknownFlagMessage.includes('{flag}'))
  ) {
    throw new TypeError(
      `parseNamedArgs: spec.unknownFlagMessage must be a string containing the {flag} placeholder — received ${JSON.stringify(spec.unknownFlagMessage)}.`,
    );
  }
  for (const kind of VALUE_SUBSET_KINDS) assertSubsetOf(spec, kind, 'valueFlags');
  assertSubsetOf(spec, 'emptyValueFlags', 'nonEmptyFlags', 'repeatableFlags');
  assertSubsetOf(spec, 'emptyEqFlags', 'eqFlags');
  assertSubsetOf(spec, 'emptyEqFlags', 'nonEmptyFlags', 'repeatableFlags', 'loneEmptyEqFlags');
  assertSubsetOf(spec, 'loneEmptyEqFlags', 'emptyEqFlags');
  assertSubsetOf(spec, 'trimEqFlags', 'eqFlags');
  assertSubsetOf(spec, 'blankIsMissingFlags', 'nonEmptyFlags');
  assertSubsetOf(spec, 'everyValueFlags', 'nonEmptyFlags');
  assertEqRejectPrefix(spec);
  assertVerbatim(spec);
  if (
    spec.missingValueMessage !== undefined &&
    (typeof spec.missingValueMessage !== 'string' || !spec.missingValueMessage.includes('{flag}'))
  ) {
    throw new TypeError(
      `parseNamedArgs: spec.missingValueMessage must be a string containing the {flag} placeholder — received ${JSON.stringify(spec.missingValueMessage)}.`,
    );
  }
  for (const kind of INDEPENDENT_KINDS) assertIndependentKind(spec, kind);
  const repeatedSingle = (spec.singleFlags as string[] | undefined ?? []).filter((f) => (spec.repeatableFlags as string[] | undefined ?? []).includes(f));
  if (repeatedSingle.length > 0) {
    throw new TypeError(
      `parseNamedArgs: spec.singleFlags must be disjoint from spec.repeatableFlags — declared in both: ${repeatedSingle.join(', ')}`,
    );
  }
  if (spec.passthroughAfter !== undefined && spec.passthroughAfter !== '--') {
    throw new TypeError(
      `parseNamedArgs: spec.passthroughAfter must be the literal "--" — received ${JSON.stringify(spec.passthroughAfter)}.`,
    );
  }
}

const VALUE_SUBSET_KINDS = [
  'requiredFlags',
  'eqFlags',
  'nonEmptyFlags',
  'bareEmptyFlags',
  'repeatableFlags',
  'singleFlags',
] as const;

// Kinds that own their tokens: a flag may not also be a plain value, boolean or
// optional flag, nor belong to the other independent kind.
const INDEPENDENT_KINDS = ['listFlags', 'multiwordFlags'] as const;

function assertStringArray(spec: Record<string, unknown>, kind: string): string[] | null {
  const list = spec[kind];
  if (list === undefined) return null;
  if (!Array.isArray(list) || !list.every((f) => typeof f === 'string')) {
    throw new TypeError(`parseNamedArgs: spec.${kind} must be an array of strings.`);
  }
  return list;
}

function assertSubsetOf(spec: Record<string, unknown>, kind: string, ...parents: string[]): void {
  const list = assertStringArray(spec, kind);
  if (list === null) return;
  const declared = parents.flatMap((parent) => (Array.isArray(spec[parent]) ? (spec[parent] as unknown[]) : []));
  const stray = list.filter((f) => !declared.includes(f));
  if (stray.length > 0) {
    const names = parents.join(' or spec.');
    throw new TypeError(
      `parseNamedArgs: spec.${kind} must be a subset of spec.${names} — ` +
        `not declared in ${parents.join(' or ')}: ${stray.join(', ')}`,
    );
  }
}

function assertVerbatim(spec: Record<string, unknown>): void {
  assertSubsetOf(spec, 'verbatimFlags', 'valueFlags');
  const list = (spec.verbatimFlags as string[] | undefined) ?? [];
  for (const other of ['eqFlags', 'optionalValueFlags', 'singleFlags', 'repeatableFlags']) {
    const clash = list.filter((f) => Array.isArray(spec[other]) && (spec[other] as unknown[]).includes(f));
    if (clash.length > 0) {
      throw new TypeError(
        `parseNamedArgs: spec.verbatimFlags must be disjoint from spec.${other} — declared in both: ${clash.join(', ')}`,
      );
    }
  }
}

/**
 * The argv positions that hold the value of a `verbatimFlags` member. Marked once,
 * before any reader runs: a marked token is text, never a flag. Empty for a spec
 * without the kind.
 */
function verbatimValues(args: string[], spec: Partial<NamedArgSpec>): ReadonlySet<number> {
  const flags = new Set((spec.verbatimFlags ?? []).map((f) => `--${f}`));
  const marked = new Set<number>();
  if (flags.size === 0) return marked;
  for (let i = 0; i + 1 < args.length; i++) {
    if (flags.has(args[i])) marked.add(++i);
  }
  return marked;
}

function assertEqRejectPrefix(spec: Record<string, unknown>): void {
  const map = spec.eqRejectPrefix;
  if (map === undefined) return;
  if (!isPlainObject(map) || !Object.values(map).every((p) => typeof p === 'string' && p !== '')) {
    throw new TypeError('parseNamedArgs: spec.eqRejectPrefix must map flag names to non-empty prefix strings.');
  }
  const flags = Object.keys(map);
  for (const parent of ['eqFlags', 'nonEmptyFlags']) {
    const declared = Array.isArray(spec[parent]) ? (spec[parent] as unknown[]) : [];
    const stray = flags.filter((f) => !declared.includes(f));
    if (stray.length > 0) {
      throw new TypeError(
        `parseNamedArgs: spec.eqRejectPrefix must be a subset of spec.${parent} — ` +
          `not declared in ${parent}: ${stray.join(', ')}`,
      );
    }
  }
}

function assertIndependentKind(spec: Record<string, unknown>, kind: string): void {
  const list = assertStringArray(spec, kind);
  if (list === null) return;
  const others = ['valueFlags', 'booleanFlags', 'optionalValueFlags', ...INDEPENDENT_KINDS.filter((k) => k !== kind)];
  for (const other of others) {
    const clash = list.filter((f) => Array.isArray(spec[other]) && (spec[other] as unknown[]).includes(f));
    if (clash.length > 0) {
      throw new TypeError(
        `parseNamedArgs: spec.${kind} must be disjoint from spec.${other} — ` +
          `declared in both: ${clash.join(', ')}`,
      );
    }
  }
}

/**
 * First required flag (declaration order) whose extracted value is `null`
 * (absent or flag-shaped) or `''`, as an InvalidArgs result; else null.
 */
function missingRequired(spec: NamedArgSpec, data: ParsedNamedArgs): NamedArgsResult | null {
  for (const flag of spec.requiredFlags ?? []) {
    const value = data[flag];
    if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
      return {
        ok: false,
        kind: 'InvalidArgs',
        arg: `--${flag}`,
        reason: `missing required flag --${flag} <value>`,
        exitReason: ERROR_REASON.USAGE,
      };
    }
  }
  return null;
}

/** #6978: the first `singleFlags` member (declaration order) that occurs more than once, as an InvalidArgs result. */
function repeatedSingle(spec: NamedArgSpec, occurrences: Map<string, Occurrence[]>): NamedArgsResult | null {
  for (const flag of spec.singleFlags ?? []) {
    if ((occurrences.get(flag) ?? []).length > 1) {
      return {
        ok: false,
        kind: 'InvalidArgs',
        arg: `--${flag}`,
        reason: `--${flag} given more than once`,
        exitReason: ERROR_REASON.USAGE,
      };
    }
  }
  return null;
}

/**
 * Whether the occurrence of a `nonEmptyFlags` member carries no value, per the
 * `emptyValueFlags` / `emptyEqFlags` relaxations: no next token or a flag-shaped
 * one always counts as missing; an empty next token and an empty or
 * whitespace-only `--f=` value count unless relaxed.
 */
function lacksValue(args: string[], spec: NamedArgSpec, flag: string, occ: Occurrence): boolean {
  const blankMissing = (spec.blankIsMissingFlags ?? []).includes(flag);
  if (occ.inline !== null) {
    const prefix = spec.eqRejectPrefix?.[flag];
    if (prefix !== undefined && occ.inline.startsWith(prefix)) return true;
    return occ.inline.trim() === '' && (blankMissing || !(spec.emptyEqFlags ?? []).includes(flag));
  }
  const next = args[occ.index + 1];
  if (next === undefined || (isFlagToken(next) && !(spec.verbatimFlags ?? []).includes(flag))) return true;
  if (blankMissing && next.trim() === '') return true;
  return next === '' && !(spec.emptyValueFlags ?? []).includes(flag);
}

/**
 * First `nonEmptyFlags` member (declaration order) that is present (`--f` or
 * `--f=` occurs) without a value, as an InvalidArgs result with today's wording
 * (`Missing value for --f`); else null. The first occurrence is checked, except
 * for a repeatable flag, whose last occurrence is.
 */
function missingValue(
  args: string[],
  spec: NamedArgSpec,
  occurrences: Map<string, Occurrence[]>,
): NamedArgsResult | null {
  for (const flag of spec.nonEmptyFlags ?? []) {
    const occs = occurrences.get(flag);
    if (occs === undefined) continue;
    const one = (spec.repeatableFlags ?? []).includes(flag) ? occs[occs.length - 1] : occs[0];
    const checked = (spec.everyValueFlags ?? []).includes(flag) ? occs : [one];
    if (checked.some((occ) => lacksValue(args, spec, flag, occ))) {
      return {
        ok: false,
        kind: 'InvalidArgs',
        arg: `--${flag}`,
        reason:
          spec.missingValueMessage !== undefined
            ? spec.missingValueMessage.split('{flag}').join(`--${flag}`)
            : `Missing value for --${flag}`,
        exitReason: ERROR_REASON.USAGE,
      };
    }
  }
  return null;
}

// One `--name` / `--name=value` token. `inline` is the text after `=` for an
// eq-form token (eqFlags only), null for a bare `--name`.
interface Occurrence {
  index: number;
  inline: string | null;
}

/** Single pass over argv: flag name -> its occurrences in argv order. */
function indexOccurrences(args: string[], eq: Set<string>, verbatim: ReadonlySet<number>): Map<string, Occurrence[]> {
  const map = new Map<string, Occurrence[]>();
  args.forEach((tok, index) => {
    if (!isFlagToken(tok) || verbatim.has(index)) return;
    const eqAt = tok.indexOf('=');
    const eqName = eqAt > 2 ? tok.slice(2, eqAt) : null;
    const isEq = eqName !== null && eq.has(eqName);
    const name = isEq ? eqName : tok.slice(2);
    const list = map.get(name) ?? [];
    list.push({ index, inline: isEq ? tok.slice(eqAt + 1) : null });
    map.set(name, list);
  });
  return map;
}

/**
 * The value an occurrence carries: `null` when absent or flag-shaped, or when
 * `--f=` is empty (unless `emptyEqFlags` makes it a value).
 */
function occurrenceValue(args: string[], spec: NamedArgSpec, flag: string, occ: Occurrence): string | null {
  if (occ.inline !== null) {
    const inline = (spec.trimEqFlags ?? []).includes(flag) ? occ.inline.trim() : occ.inline;
    return inline === '' && !(spec.emptyEqFlags ?? []).includes(flag) ? null : inline;
  }
  const next = args[occ.index + 1];
  if (next === undefined) return null;
  return !isFlagToken(next) || (spec.verbatimFlags ?? []).includes(flag) ? next : null;
}

function extractValueFlag(
  args: string[],
  spec: NamedArgSpec,
  flag: string,
  occs: Occurrence[],
): string | string[] | null {
  if ((spec.repeatableFlags ?? []).includes(flag)) {
    // An empty or flag-shaped value contributes nothing to a repeatable flag, unless the spec makes empty a
    // value; with bareEmptyFlags an occurrence without a value contributes ''.
    const keepsEmpty = (spec.emptyValueFlags ?? []).includes(flag) || (spec.emptyEqFlags ?? []).includes(flag);
    const keepsBare = (spec.bareEmptyFlags ?? []).includes(flag);
    return occs.flatMap((o) => {
      const v = occurrenceValue(args, spec, flag, o);
      if (v === null) return keepsBare && o.inline === null ? [''] : [];
      return v !== '' || keepsEmpty ? [v] : [];
    });
  }
  if (occs.length === 0) return null;
  const value = occurrenceValue(args, spec, flag, occs[0]);
  const bareEmpty = (spec.bareEmptyFlags ?? []).includes(flag) && occs[0].inline === null;
  return value === null && bareEmpty ? '' : value;
}

/**
 * Every occurrence of `--flag` starts a run of non-`--` tokens that ends at
 * the next list flag of the spec (gsd-tools.cjs `collectListFlagValues`).
 */
function collectListValues(
  args: string[],
  flag: string,
  stops: Set<string>,
  sets: FlagSets,
  verbatim: ReadonlySet<number>,
): string[] {
  const values: string[] = [];
  args.forEach((a, i) => {
    if (a !== `--${flag}` || verbatim.has(i)) return;
    let j = i + 1;
    while (j < args.length) {
      const b = args[j];
      if (stops.has(b)) break;
      if (isFlagToken(b)) {
        // Step over exactly what the walk steps over, so a word the walk reads
        // as a flag's value is never also collected; a bare `--` advances by 1.
        j += advanceOverFlag(args, j, sets) ?? 1;
        continue;
      }
      values.push(b);
      j += 1;
    }
  });
  return values;
}

function extractData(
  args: string[],
  spec: NamedArgSpec,
  occurrences: Map<string, Occurrence[]>,
  verbatim: ReadonlySet<number>,
): ParsedNamedArgs {
  const data: ParsedNamedArgs = {};
  for (const flag of spec.valueFlags ?? []) {
    data[flag] = extractValueFlag(args, spec, flag, occurrences.get(flag) ?? []);
  }
  // Boolean and optional-value flags (#2932: `--wave`-shaped) are presence
  // tests; the optional value is deliberately not surfaced here.
  for (const flag of [...(spec.booleanFlags ?? []), ...(spec.optionalValueFlags ?? [])]) {
    data[flag] = occurrences.has(flag);
  }
  const listFlags = spec.listFlags ?? [];
  const stops = new Set(listFlags.map((f) => `--${f}`));
  const sets = buildFlagSets(spec);
  for (const flag of listFlags) data[flag] = collectListValues(args, flag, stops, sets, verbatim);
  for (const flag of spec.multiwordFlags ?? []) data[flag] = parseMultiwordArg(args, flag, verbatim);
  return data;
}

interface FlagSets {
  value: Set<string>;
  boolean: Set<string>;
  optional: Set<string>;
  eq: Set<string>;
  list: Set<string>;
  multiword: Set<string>;
  verbatim: Set<string>;
  accepted: string[];
}

function buildFlagSets(spec: NamedArgSpec): FlagSets {
  const value = spec.valueFlags ?? [];
  const bool = spec.booleanFlags ?? [];
  const optional = spec.optionalValueFlags ?? [];
  const list = spec.listFlags ?? [];
  const multiword = spec.multiwordFlags ?? [];
  return {
    value: new Set(value),
    boolean: new Set([...bool, ...(spec.ignoredFlags ?? [])]),
    optional: new Set(optional),
    eq: new Set(spec.eqFlags ?? []),
    list: new Set(list),
    multiword: new Set(multiword),
    verbatim: new Set(spec.verbatimFlags ?? []),
    accepted: [
      ...value.map((f) => `--${f} <value>`),
      ...bool.map((f) => `--${f}`),
      ...optional.map((f) => `--${f} [value]`),
      ...list.map((f) => `--${f} <values...>`),
      ...multiword.map((f) => `--${f} <words...>`),
    ],
  };
}

// A short flag is a dash followed by a letter; `-1` (negative number) and `-` are not flags.
const SHORT_FLAG_RE = /^-[A-Za-z]/;

/** Tokens consumed by the flag at `args[i]`, or null when the flag is not declared. */
function advanceOverFlag(args: string[], i: number, sets: FlagSets): number | null {
  const tok = args[i];
  const eqAt = tok.indexOf('=');
  if (eqAt > 2 && sets.eq.has(tok.slice(2, eqAt))) return 1;
  const name = tok.slice(2);
  const next = args[i + 1];
  const hasValue = next !== undefined && !isFlagToken(next);
  // A value flag whose next token is absent or flag-shaped resolves to `null`
  // in `data` — NOT an error (#3180/behavior-lock). Advance by 1 so the
  // following flag token is validated on its own merits.
  if (sets.verbatim.has(name)) return next === undefined ? 1 : 2;
  if (sets.value.has(name) || sets.optional.has(name)) return hasValue ? 2 : 1;
  if (sets.boolean.has(name) || sets.list.has(name)) return 1;
  if (sets.multiword.has(name)) {
    let n = 1;
    while (args[i + n] !== undefined && !isFlagToken(args[i + n])) n++;
    return n;
  }
  return null;
}

function unknownFlag(tok: string, sets: FlagSets, spec: NamedArgSpec): NamedArgsResult {
  const template = spec.unknownFlagMessage;
  const reason =
    template !== undefined
      ? template.split('{flag}').join(printableArg(tok))
      : sets.accepted.length > 0
      ? `unknown flag ${formatDiagnosticToken(tok)}; accepted: ${sets.accepted.join(', ')}`
      : `unknown flag ${formatDiagnosticToken(tok)}; this command accepts no flags`;
  return { ok: false, kind: 'InvalidArgs', arg: tok, reason, exitReason: ERROR_REASON.USAGE };
}

/**
 * Left-to-right cursor walk from `spec.positionals`. Once a list flag has
 * been seen, non-flag tokens belong to its run (collectListFlagValues
 * semantics: a run is only ended by another list flag, which restarts it) and
 * are not stray positionals; `--` tokens inside a run are still validated.
 */
function walkTokens(args: string[], spec: NamedArgSpec): NamedArgsResult | null {
  const sets = buildFlagSets(spec);
  let inListRun = false;
  // interleavedPositionals: walk from the start and count the words instead of skipping the slots.
  const wordCap = spec.interleavedPositionals === true && spec.positionals !== 'rest' ? spec.positionals : null;
  let words = 0;
  let i = spec.positionals === 'rest' ? args.length : wordCap !== null ? 0 : spec.positionals;
  while (i < args.length) {
    const tok = args[i];
    if (spec.rejectShortFlags === true && SHORT_FLAG_RE.test(tok)) return unknownFlag(tok, sets, spec);
    if (inListRun && tok === '--') {
      // collectListFlagValues skipped every `--`-prefixed token inside a run, so a bare `--` is accepted there.
      i += 1;
      continue;
    }
    if (isFlagToken(tok)) {
      const advance = advanceOverFlag(args, i, sets);
      if (advance === null) return unknownFlag(tok, sets, spec);
      if (sets.list.has(tok.slice(2))) inListRun = true;
      i += advance;
      continue;
    }
    const stray = wordCap === null ? spec.freePositionals !== true : ++words > wordCap;
    if (!inListRun && stray) {
      return {
        ok: false,
        kind: 'InvalidArgs',
        arg: tok,
        reason: `unexpected positional argument ${formatDiagnosticToken(tok)}`,
        exitReason: ERROR_REASON.USAGE,
      };
    }
    i += 1;
  }
  return null;
}

/** What a shipped workflow writes where the model puts `--ws <name>`, or nothing (#6053). */
const WORKSTREAM_PLACEHOLDER = '{GSD_WS}';

/**
 * An argument that is exactly the placeholder, as an InvalidArgs result; else null.
 * The value of a flag is the caller's own text and is left alone, as is a longer
 * argument that only contains the placeholder. An optional value is no such text:
 * a leftover there is refused. Where `--name` is the caller's own (`state patch`),
 * only the value of a pair is text; a name, or a word the pairs drop, is refused.
 */
function unfilledPlaceholder(args: string[], spec: NamedArgSpec): NamedArgsResult | null {
  const taking = new Set([...(spec.valueFlags ?? []), ...(spec.verbatimFlags ?? []), ...(spec.multiwordFlags ?? [])]);
  const openFields = (spec as { openFields?: boolean }).openFields === true;
  const isValue = (i: number) => {
    // The pairs of `state patch` start after the two words of the verb; its JSON
    // form takes no further argument, so nothing after it is a value.
    if (openFields) return !args[2]?.startsWith('{') && (i - 2) % 2 === 1;
    const before = args[i - 1];
    return before !== undefined && isFlagToken(before) && taking.has(before.slice(2));
  };
  if (!args.some((token, i) => token === WORKSTREAM_PLACEHOLDER && !isValue(i))) return null;
  return {
    ok: false,
    kind: 'InvalidArgs',
    arg: WORKSTREAM_PLACEHOLDER,
    reason: `the ${WORKSTREAM_PLACEHOLDER} placeholder was not filled in: replace it with --ws <name>, or remove it`,
    exitReason: ERROR_REASON.USAGE,
  };
}

/** Split argv at the first literal `--` (passthroughAfter) at/after the positional boundary. */
function splitPassthrough(args: string[], spec: NamedArgSpec): { head: string[]; tail: string[] } {
  if (spec.passthroughAfter === undefined) return { head: args, tail: [] };
  const from = typeof spec.positionals === 'number' ? spec.positionals : 0;
  const verbatim = verbatimValues(args, spec);
  const at = args.findIndex((tok, i) => i >= from && tok === spec.passthroughAfter && !verbatim.has(i));
  return at === -1 ? { head: args, tail: [] } : { head: args.slice(0, at), tail: args.slice(at + 1) };
}

// Single predicate for both extraction (a value beginning with a single `-` is
// a value, not a flag) and validation (negative space N5). Exported so code that
// asks whether an argv slot holds a word or a flag answers as the seam does.
export function isFlagToken(tok: string): boolean {
  return tok.startsWith('--');
}

/**
 * The `--name value` or `name value` pairs from `args[from..]`, for a verb whose field names are the
 * caller's own (`state patch`). The token after a name is its value whatever it starts with; a name
 * without a value, or an empty one, is dropped.
 */
export function fieldPairs(args: string[], from: number): Record<string, string> {
  // No prototype, so a field named `__proto__` reaches the name validation.
  const pairs = Object.create(null) as Record<string, string>;
  for (let i = from; i < args.length; i += 2) {
    const key = args[i].replace(/^--/, '');
    const value = args[i + 1];
    if (key && value !== undefined) pairs[key] = value;
  }
  return pairs;
}

// ─── Words ────────────────────────────────────────────────────────────────────

/**
 * Positional words from `args[from..]`: every non-flag token that no declared
 * flag takes. The walk mirrors the seam's own advance (a value flag takes the
 * next token unless that is flag-shaped; an eq-form token takes none; a
 * multiword flag takes every word up to the next flag; after a list flag the
 * words belong to its list), so a word is never mistaken for a flag value or
 * the reverse.
 */
export function positionalWords(args: string[], spec: Partial<NamedArgSpec>, from = 1): string[] {
  const valued = new Set([...(spec.valueFlags ?? []), ...(spec.optionalValueFlags ?? [])]);
  const eq = new Set(spec.eqFlags ?? []);
  const multiword = new Set(spec.multiwordFlags ?? []);
  const list = new Set(spec.listFlags ?? []);
  const verbatim = new Set(spec.verbatimFlags ?? []);
  const words: string[] = [];
  let inList = false;
  for (let i = from; i < args.length; i++) {
    const tok = args[i];
    if (!isFlagToken(tok)) {
      if (!inList) words.push(tok);
      continue;
    }
    const eqAt = tok.indexOf('=');
    if (eqAt > 2 && eq.has(tok.slice(2, eqAt))) continue;
    const name = tok.slice(2);
    if (list.has(name)) inList = true;
    if (multiword.has(name)) {
      while (args[i + 1] !== undefined && !isFlagToken(args[i + 1])) i += 1;
      continue;
    }
    const next = args[i + 1];
    if (valued.has(name) && next !== undefined && (verbatim.has(name) || !isFlagToken(next))) i += 1;
  }
  return words;
}

export type PhaseArgResult =
  | { ok: true; phase: string | null }
  | { ok: false; kind: 'InvalidArgs'; arg: string; reason: string; exitReason: ErrorReasonValue };

/**
 * A numeric id with nothing else to it: `N`, an optional letter, optional `.N`
 * parts. No project code and no `-`, which custom naming can use to tell two
 * phases apart by their zeros.
 */
function isPlainNumericPhaseId(id: string): boolean {
  return !id.startsWith('[') && !id.includes('-') && !isCustomPhaseId(id);
}

/**
 * Whether two ids name one phase: the same text, or two plain numeric ids that
 * differ only in the padding phase-id gives them and in letter case (`3` and
 * `03`). Anything else is two ids: a refusal costs a retry, a wrong match writes
 * the wrong phase.
 */
export function samePhaseId(a: string, b: string): boolean {
  if (a === b) return true;
  if (!isPlainNumericPhaseId(a) || !isPlainNumericPhaseId(b)) return false;
  return normalizePhaseName(a).toUpperCase() === normalizePhaseName(b).toUpperCase();
}

/** How the word-or-`--phase` values of one call are compared, and what a refusal calls them. */
export interface ArgComparison {
  noun: string;
  same(a: string, b: string): boolean;
}

const PHASE_IDS: ArgComparison = { noun: 'phases', same: samePhaseId };

/**
 * The phase of a verb that takes it as `--phase`, and, for some, as a word: the
 * words from `from`, and every `--phase` value, whether or not the spec makes
 * the flag repeatable. The last value of the flag, else the first word, is
 * returned as typed. Any two that differ are InvalidArgs, so none is ever
 * silently dropped. `init todos` takes an area this way, and passes its own
 * comparison.
 */
export function phaseArg(args: string[], spec: NamedArgSpec, from = 2, compare: ArgComparison = PHASE_IDS): PhaseArgResult {
  return onePhase(args, spec, 'phase', positionalWords(args, spec, from), compare);
}

/**
 * The same rule for a flag that names a phase and has no word form beside it
 * (`--after`, and `--phase` of a verb whose words are something else).
 */
export function phaseFlagArg(args: string[], spec: NamedArgSpec, flag: string): PhaseArgResult {
  return onePhase(args, spec, flag, [], PHASE_IDS);
}

/** The one phase named by `words` and every `--<flag>` value, or a refusal. */
function onePhase(args: string[], spec: NamedArgSpec, flag: string, words: string[], compare: ArgComparison): PhaseArgResult {
  const occurrences = indexOccurrences(args, new Set(spec.eqFlags ?? []), verbatimValues(args, spec)).get(flag) ?? [];
  const values = occurrences.map((occ) => occurrenceValue(args, spec, flag, occ));
  // A flag with no value (`--phase=` included) beside a phase word, or among
  // several, is a flag left unfilled, not a second phase.
  const unfilled = (words.length > 0 || values.length > 1) && values.some((value) => value === null || value === '');
  if (unfilled) {
    return { ok: false, kind: 'InvalidArgs', arg: `--${flag}`, reason: `--${flag} requires a value`, exitReason: ERROR_REASON.USAGE };
  }
  const given = values.filter((value): value is string => value !== null);
  const flagged = given[given.length - 1] ?? null;
  const named = [...words, ...given];
  for (let i = 0; i < named.length; i++) {
    const other = named.slice(i + 1).find((value) => !compare.same(named[i], value));
    if (other !== undefined) {
      return {
        ok: false,
        kind: 'InvalidArgs',
        arg: `--${flag}`,
        reason: `two different ${compare.noun} given: ${formatDiagnosticToken(named[i])} and ${formatDiagnosticToken(other)}`,
        exitReason: ERROR_REASON.USAGE,
      };
    }
  }
  return { ok: true, phase: flagged ?? named[0] ?? null };
}

// ─── parseNamedArgs ───────────────────────────────────────────────────────────

/**
 * Project argv tokens into typed named values, then strictly validate every
 * token past the caller's declared positional boundary.
 *
 * Extraction (unchanged semantics, #312): first occurrence wins; a value
 * flag whose next token is absent or starts with `--` yields `null` (this is
 * NOT a validation error — see the value-flag branch below); boolean flags
 * and optional-value flags (`optionalValueFlags`, #2932's `--wave` shape) are
 * presence tests. Kept as a single first-index Map so the flag loops don't
 * each re-scan argv — O(argv + flags) instead of O(flags * argv).
 *
 * Validation (skipped entirely when `positionals === 'rest'`): a single
 * left-to-right cursor walk from `spec.positionals`, per the design doc's
 * Kernighan's Law note — debuggable over clever, never a set-difference.
 */
export function parseNamedArgs(args: string[], spec: ScalarNamedArgSpec): NamedArgsResult<ScalarNamedArgs>;
export function parseNamedArgs(args: string[], spec: NamedArgSpec): NamedArgsResult;
export function parseNamedArgs(args: string[], spec: NamedArgSpec): NamedArgsResult {
  assertValidSpec(spec);
  const { head, tail } = splitPassthrough(args, spec);
  const verbatim = verbatimValues(head, spec);
  const occurrences = indexOccurrences(head, new Set(spec.eqFlags ?? []), verbatim);
  const data = extractData(head, spec, occurrences, verbatim);
  if (spec.passthroughAfter !== undefined) data['--'] = tail;

  const invalid =
    unfilledPlaceholder(head, spec) ??
    (spec.positionals === 'rest' ? null : walkTokens(head, spec)) ??
    repeatedSingle(spec, occurrences) ??
    missingValue(head, spec, occurrences) ??
    missingRequired(spec, data);
  return invalid ?? { ok: true, data };
}

/**
 * Thin projection over `parseNamedArgs`: on `ok:false` it calls
 * `fail(result.reason, result.exitReason)` and then throws.
 *
 * The trailing throw exists for two reasons: (1) TypeScript's control-flow
 * analysis needs a `never`-returning path so callers can destructure the
 * return value without a null check; (2) it is a fail-closed backstop — the
 * `fail` callbacks in this repo are `never`-returning at runtime (`io.error`
 * calls `process.exit(1)`) but are typed `void`, so if a caller ever passes a
 * `fail` that actually returns, this still halts instead of falling through
 * with a half-built `ParsedNamedArgs`.
 */
export function parseNamedArgsOrExit(
  args: string[],
  spec: ScalarNamedArgSpec,
  fail: (message: string, exitReason?: ErrorReasonValue) => void,
): ScalarNamedArgs;
export function parseNamedArgsOrExit(
  args: string[],
  spec: NamedArgSpec,
  fail: (message: string, exitReason?: ErrorReasonValue) => void,
): ParsedNamedArgs;
export function parseNamedArgsOrExit(
  args: string[],
  spec: NamedArgSpec,
  fail: (message: string, exitReason?: ErrorReasonValue) => void,
): ParsedNamedArgs {
  // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the seam itself: the spec is its caller's
  const result = parseNamedArgs(args, spec);
  if (!result.ok) {
    fail(result.reason, result.exitReason);
    throw new Error(`parseNamedArgsOrExit: fail() returned instead of exiting (arg: ${result.arg})`);
  }
  return result.data;
}

/**
 * Collect all tokens after --flag until the next --flag or end of args.
 */
export function parseMultiwordArg(args: string[], flag: string, verbatim?: ReadonlySet<number>): string | null {
  const idx = args.findIndex((tok, i) => tok === `--${flag}` && !verbatim?.has(i));
  if (idx === -1) return null;
  const tokens: string[] = [];
  for (let i = idx + 1; i < args.length; i++) {
    if (args[i].startsWith('--')) break;
    tokens.push(args[i]);
  }
  return tokens.length > 0 ? tokens.join(' ') : null;
}

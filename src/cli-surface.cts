/**
 * CLI surface registry (ADR-4909 D1, #6087, P1a of #6051).
 *
 * One declaration of every flag a `gsd-tools` verb accepts. Routers read their
 * spec through `specFor(verb)`; `scripts/gen-cli-surface-manifest.cjs` emits
 * `docs/CLI-SURFACE-MANIFEST.json` from this module (ADR-4909 D2).
 *
 * Hyrum's Law: each spec states the flags the router reads TODAY (the declared
 * surface equals the observed surface) and `requiredFlags` only where the
 * handler already fails without the flag. Conditional requirements (one-of,
 * required-when-another-is-present) stay in the handler.
 *
 * Keys are the canonical verb: the `command-aliases` canonical where one
 * exists, else the `HOST_COMMAND_ROUTERS` key, else `<host>.<sub>` for a router
 * that switches on a subcommand. `positionals` counts the leading argv slots
 * the router owns, INCLUDING the verb tokens (`frontmatter get <file>` is 3).
 * Global flags (`GLOBAL_FLAGS`) are stripped by `main()` before dispatch and are
 * never redeclared by a verb (`--raw` is therefore absent from every spec).
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
import projection = require('./command-arg-projection.cjs');
import { NON_FAMILY_COMMAND_ALIASES } from './command-aliases.cjs';

type NamedArgSpec = projection.NamedArgSpec;

import type { WriteBase, WriteKind, WriteTargetSpec } from './write-target.cjs';

/**
 * The launcher that runs a verb (ADR-7874 D7). `gsd_exec` owns a verb that runs a command of the caller, or that
 * installs, updates or trusts executable code.
 */
export type Launcher = 'gsd_run' | 'gsd_exec';

export interface VerbSpec extends NamedArgSpec {
  /** Required, so that a new verb states who runs it (ADR-7874 D7 point 7). */
  launcher: Launcher;
  /** The verb's result depends on the active workstream (#4772). */
  workstreamScoped?: boolean;
  /**
   * The inputs a call must pass beyond `requiredFlags`, as groups that one member each satisfies: `<n>` is at
   * least n positional words after the verb tokens, any other member is a flag name (#6053). For the manifest
   * and lint-shipped-contract R3; the parser ignores it, and the handler's own check is what refuses.
   */
  needs?: readonly (readonly string[])[];
  /** Flags a shipped call must pass although the CLI accepts their absence (#4483). For the manifest; the parser ignores it. */
  callSiteFlags?: readonly string[];
  /** Global value flags this mutation must reject before main consumes them. */
  rejectedGlobalFlags?: readonly string[];
  /** Flags belong to a third party the owner does not control (overlay path). */
  thirdParty?: boolean;
  /** Repeatable flags whose handler reads the last value. For the manifest; the parser ignores it. */
  lastWinsFlags?: readonly string[];
  /** Repeatable flags whose handler refuses a second occurrence. For the manifest; the parser ignores it. */
  refusedIfRepeatedFlags?: readonly string[];
  /** Any `--name` is a field of the caller's own. For the manifest; the parser ignores it. */
  openFields?: boolean;
  /**
   * The places the verb writes that the caller names (#7875). `main()` checks each one before a `gsd_run`
   * call runs the handler, and `gsd_exec` also runs a verb that declares one.
   */
  writeTargets?: readonly WriteTargetSpec[];
  /** Path inputs that the handler itself holds in their folder: a flag name, or `#<n>` for the word `args[n]`. */
  handlerPaths?: readonly string[];
  /** Path inputs that the verb only reads or records, in the same notation. */
  readPaths?: readonly string[];
  /** The MCP command tool starts this verb only when this is `true` (#7948). */
  mcp?: boolean;
  /**
   * For the MCP command tool: the values that are text and not a path, as flag names, and `<1>`, `<2>`, `<1+>` or
   * `<2+>` for the words after the verb tokens. Each other value must resolve inside the project.
   */
  mcpText?: readonly string[];
}

export interface GlobalFlags {
  readonly valueFlags: readonly string[];
  readonly booleanFlags: readonly string[];
  readonly eqFlags: readonly string[];
  readonly helpTokens: readonly string[];
  readonly rejectedTokens: readonly string[];
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/**
 * What `main()` consumes before dispatch (gsd-tools.cjs 5459-5680): `--cwd`,
 * `--project-dir`, `--ws`, `--run` (the four also in `=`-form), `--pick`, `--default`, `--raw`,
 * `--json-errors`, and the `=`-form-only `--exit-contract`. Help tokens are
 * honored at any position; `--version`/`-v` are always rejected.
 */
export const GLOBAL_FLAGS: GlobalFlags = deepFreeze({
  valueFlags: ['cwd', 'default', 'pick', 'project-dir', 'run', 'ws'],
  booleanFlags: ['json-errors', 'raw'],
  eqFlags: ['cwd', 'exit-contract', 'project-dir', 'run', 'ws'],
  helpTokens: ['-h', '--help', '-?', '--h', '--usage'],
  rejectedTokens: ['--version', '-v'],
});

const DRY_RUN = ['dry-run'];
const JSON_FLAG = ['json'];
const RUN_LANE_COMMON = ['run-dir', 'repo-root', 'selected'];
/** The two launchers, spread into an entry or handed to a builder. */
const RUN = { launcher: 'gsd_run' } as const;
const EXEC = { launcher: 'gsd_exec' } as const;

/** What a builder takes: the launcher, and whatever else differs from its shape. */
type Stated = Partial<VerbSpec> & Pick<VerbSpec, 'launcher'>;

// One word after the verb tokens (`roadmap get-phase <n>`).
const WORD_SLOT: VerbSpec = { ...RUN, positionals: 3, interleavedPositionals: true };
// `state begin-phase` / `planned-phase` refuse a repeated or valueless --plans (#7011).
const STATE_PHASE_START: VerbSpec = {
  ...RUN,
  positionals: 2,
  valueFlags: ['phase', 'name', 'plans'],
  singleFlags: ['plans'],
  nonEmptyFlags: ['plans'],
  missingValueMessage: 'Invalid {flag} value. Expected a non-negative integer.',
};

/** An `init` verb that takes its phase as a word or as `--phase` (#3865). */
function initPhaseVerb(more: Stated): VerbSpec {
  return {
    positionals: 3,
    interleavedPositionals: true,
    ...more,
    valueFlags: ['phase', ...(more.valueFlags ?? [])],
    eqFlags: ['phase'],
    repeatableFlags: ['phase'],
    // `phaseArg` refuses a second value that names a different phase.
    refusedIfRepeatedFlags: ['phase'],
    nonEmptyFlags: ['phase'],
    everyValueFlags: ['phase'],
    emptyValueFlags: ['phase'],
    missingValueMessage: '{flag} requires a value: use --phase <N> (or the positional form <N>)',
  };
}

/** `phase complete` / `list-plans` (#2201). Two words are allowed so two phases are named as such. */
function phaseNumberVerb(sub: string, stated: Stated): VerbSpec {
  return {
    ...stated,
    positionals: 4,
    interleavedPositionals: true,
    valueFlags: ['phase'],
    eqFlags: ['phase'],
    repeatableFlags: ['phase'],
    refusedIfRepeatedFlags: ['phase'],
    nonEmptyFlags: ['phase'],
    everyValueFlags: ['phase'],
    emptyEqFlags: ['phase'],
    missingValueMessage: '{flag} requires a value',
    unknownFlagMessage: `phase ${sub} does not support {flag}`,
  };
}

/** A verb of two tokens that takes no word of its own (#6089). */
function noWord(more: Stated): VerbSpec {
  return { positionals: 2, interleavedPositionals: true, ...more };
}

/** A verb of one token that takes no word of its own (#6090). */
function oneWord(more: Stated): VerbSpec {
  return { positionals: 1, interleavedPositionals: true, ...more };
}

/** A `capability` verb of three tokens: its id or spec, or (`trust list`) its second verb word (#6090). */
function capabilityIdVerb(more: Stated): VerbSpec {
  return { positionals: 3, interleavedPositionals: true, ...more };
}

/** A `check` gate: up to two words, for the generic gate dispatch (#6089). */
function gateVerb(more: Stated): VerbSpec {
  return { positionals: 4, interleavedPositionals: true, ...more };
}

/** Value flags read as "the last one wins": a bare occurrence is dropped, an empty value is kept. */
function lastWins(flags: string[]): Partial<VerbSpec> {
  return { valueFlags: flags, repeatableFlags: flags, emptyValueFlags: flags, lastWinsFlags: flags };
}

/** Optional value flags: one given without a value is refused, an empty one (`"$UNSET"`) is a value (#6089). */
function valueIfGiven(flags: string[]): Partial<VerbSpec> {
  return { nonEmptyFlags: flags, emptyValueFlags: flags };
}

/** Optional flags that take the next token whatever it looks like; bare at the end reads as not given (#2596). */
function takesNextToken(flags: string[]): Partial<VerbSpec> {
  return { verbatimFlags: flags, bareEmptyFlags: flags };
}

/** A `refactor` sub-verb: every occurrence of each flag surfaces, in both forms. */
function refactorVerb(flags: string[], stated: Stated): VerbSpec {
  return noWord({
    ...stated,
    lastWinsFlags: flags.filter((f) => f !== 'phase'),
    refusedIfRepeatedFlags: ['phase'],
    valueFlags: flags,
    eqFlags: flags,
    repeatableFlags: flags,
    bareEmptyFlags: flags,
    emptyValueFlags: flags,
    emptyEqFlags: flags,
  });
}

const EMIT_OPTIONAL_FLAGS = ['phase-dir', 'budget', 'executor-model'];
const EMIT_FLAGS = ['waves', 'run-id', ...EMIT_OPTIONAL_FLAGS];
// Of several flags without a value, the first in this order is named; `--since` leads `--plan`
// so that `--since --plan` is refused for --since.
const SCOPE_VALUE_FLAGS = [
  'phase', 'phase-dir', 'since', 'ref', 'plan', 'quick', 'pathspec', 'committed-since', 'max-commits',
];

const DECLARED_VERBS: Record<string, VerbSpec> = {
  // ─── resolve / config ──────────────────────────────────────────────────────
  // #6213: `--fallback-agent` resolves a hinted agent with no model_overrides entry and no catalog tier as that agent.
  // A flag without a value (last token, flag-shaped next token, or an empty value) is `Missing value`, never ignored.
  // #7879: `--plan` (with `--phase`) takes the agent type from the plan, so a caller pastes no agent name.
  'resolve-model': { ...RUN, positionals: 1, freePositionals: true, valueFlags: ['fallback-agent', 'phase', 'plan'], nonEmptyFlags: ['fallback-agent', 'phase', 'plan'] },
  // The phase-type positional may sit before or after --granularity, so words past the boundary are free.
  'resolve-granularity': { ...RUN, positionals: 1, freePositionals: true, valueFlags: ['granularity'] },
  // Positional agent type may interleave with the hand-parsed flags. A flag without a next token (or with a
  // flag-shaped one) is `Missing value`; a literal empty value (`--effort ''`, `--effort=`) was always a value,
  // and the handler judges it (`--attempt ''` is "requires a non-negative integer").
  'resolve-execution': {
    ...RUN,
    positionals: 1,
    freePositionals: true,
    valueFlags: ['attempt', 'effort', 'failure-class', 'fast-mode', 'host'],
    eqFlags: ['attempt', 'effort', 'failure-class', 'fast-mode'],
    nonEmptyFlags: ['attempt', 'effort', 'failure-class', 'fast-mode', 'host'],
    emptyValueFlags: ['attempt', 'effort', 'failure-class', 'fast-mode', 'host'],
    emptyEqFlags: ['attempt', 'effort', 'failure-class', 'fast-mode'],
    // Any dash-led token that is not a declared flag was `Unknown flag for resolve-execution`.
    rejectShortFlags: true,
    unknownFlagMessage: 'Unknown flag for resolve-execution: {flag}',
  },
  'config-set': { ...RUN, positionals: 3, booleanFlags: DRY_RUN },
  // The choices JSON is the one positional, wherever --dry-run sits; the handler refuses a second one.
  // A dash+letter token is a flag, not choices JSON (`-1` and `-` stay choices); the shipped wording is kept (#5268).
  'config-new-project': {
    ...RUN,
    positionals: 1,
    freePositionals: true,
    booleanFlags: DRY_RUN,
    rejectShortFlags: true,
    unknownFlagMessage: 'Unknown flag for config-new-project: {flag}',
  },
  // The settings JSON is the one positional (#5681); a second one is refused.
  'config-save-defaults': { ...RUN, positionals: 2 },
  // #7417: only `--all` is read here; the key and any other token stay as config-get always took them.
  'config-get': { ...RUN, positionals: 'rest', booleanFlags: ['all'] },
  'config-path': { ...RUN, positionals: 1 },
  'config-ensure-section': { ...RUN, positionals: 1, rejectShortFlags: true, unknownFlagMessage: 'Unknown flag for config-ensure-section: {flag}', rejectedGlobalFlags: ['pick', 'default'] },
  'config-set-model-profile': { ...RUN, positionals: 2, rejectShortFlags: true, unknownFlagMessage: 'Unknown flag for config-set-model-profile: {flag}', rejectedGlobalFlags: ['pick', 'default'] },
  'migrate-config': { ...RUN, positionals: 1, rejectShortFlags: true, unknownFlagMessage: 'Unknown flag for migrate-config: {flag}', rejectedGlobalFlags: ['pick', 'default'] },

  // ─── research ──────────────────────────────────────────────────────────────
  // The usage line names `[--kind <k>]` for get; the handler never reads it but callers pass it (research-cli tests).
  'research-store.get': { ...RUN, positionals: 3, valueFlags: ['kind'] },
  'research-store.put': {
    ...RUN,
    positionals: 3,
    valueFlags: ['confidence', 'content', 'kind', 'provider', 'source'],
    requiredFlags: ['confidence', 'content', 'kind', 'provider', 'source'],
  },
  'research-plan': { ...RUN, positionals: 1, valueFlags: ['input'], requiredFlags: ['input'] },

  // ─── codebase map / revert / commit ────────────────────────────────────────
  'stamp-codebase-map': { ...RUN, positionals: 1, valueFlags: ['files'], bareEmptyFlags: ['files'] },
  // phase xor plan is conditional and stays in the handler.
  'select-revert-commits': {
    ...RUN,
    positionals: 1,
    valueFlags: ['phase', 'plan', 'range'],
    requiredFlags: ['range'],
  },
  // Message tokens are variadic and precede the first list flag, so words past the verb are free.
  commit: {
    ...RUN,
    positionals: 1,
    freePositionals: true,
    booleanFlags: ['amend', 'no-verify'],
    listFlags: ['files', 'files-removed'],
  },
  'check-commit': { ...RUN, positionals: 1 },
  // #6043: prints the ProjectContext main() resolved; it reads no flags of its own.
  'project-context': { ...RUN, positionals: 1 },
  'commit-docs-guard.disable': { ...RUN, positionals: 2 },
  'commit-docs-guard.enable': { ...RUN, positionals: 2 },
  'commit-to-subrepo': { ...RUN, positionals: 2, listFlags: ['files'] },
  // The message slot is optional, so the boundary moves (routePrSubrepo: messagePresent ? 2 : 1).
  'pr-subrepo': { ...RUN, positionals: 1, freePositionals: true, valueFlags: ['branch', 'repo'] },
  'verify-summary': { ...RUN, positionals: 2, valueFlags: ['check-count'] },

  // ─── template / frontmatter ────────────────────────────────────────────────
  'template.select': { ...RUN, positionals: 3 },
  'template.fill': {
    ...RUN,
    positionals: 3,
    valueFlags: ['fields', 'name', 'phase', 'plan', 'type', 'wave'],
  },
  // The field is `--field <k>` or one free word after the file (`frontmatter.get <file> <field>` is the shipped form).
  'frontmatter.get': { ...RUN, positionals: 3, freePositionals: true, valueFlags: ['field'] },
  'frontmatter.set': { ...RUN, positionals: 3, valueFlags: ['field', 'value'] },
  'frontmatter.merge': { ...RUN, positionals: 3, valueFlags: ['data'] },
  'frontmatter.validate': { ...RUN, positionals: 3, valueFlags: ['schema'] },

  // ─── small readers ─────────────────────────────────────────────────────────
  'current-timestamp': { ...RUN, positionals: 2 },
  'runtime-identity': { ...RUN, positionals: 1 },
  // #5019: lane evidence verbs; the router reads --keep-auto here, not the module.
  'lane-evidence-persist': { ...RUN, positionals: 4 },
  'lane-evidence-read': { ...RUN, positionals: 2 },
  'lane-evidence-clear': { ...RUN, positionals: 2, booleanFlags: ['keep-auto'] },
  // The runtime is a bare token OR a flag, in either order, so the bare token is a free word.
  'project-instruction-file': { ...RUN, positionals: 1, freePositionals: true, valueFlags: ['runtime'], eqFlags: ['runtime'] },
  'list-todos': { ...RUN, positionals: 2 },
  'list-seeds': { ...RUN, positionals: 2 },
  'verify-path-exists': { ...RUN, positionals: 2 },
  // `--task` falls back to a bare positional, so it is not unconditionally required.
  'quick-tasks-append': {
    ...RUN,
    positionals: 1,
    freePositionals: true,
    valueFlags: ['directory', 'quick-id', 'slug', 'status', 'task'],
  },
  // #6533 (ADR-6178 D3): the description arrives on stdin, never on argv.
  'quick-tasks-task-json': {
    ...RUN,
    positionals: 1,
    valueFlags: ['quick-id', 'quick-modes'],
    requiredFlags: ['quick-id', 'quick-modes'],
  },
  'quick-tasks-migrate': { ...RUN, positionals: 1 },
  'normalize-test-command': { ...RUN, positionals: 2 },
  'resolve-package-manager': { ...RUN, positionals: 2 },

  // ─── dispatch ──────────────────────────────────────────────────────────────
  'dispatch-should-flatten': { ...RUN, positionals: 1, booleanFlags: JSON_FLAG },
  // `--renew-held <ms>` carries a held answer's `decidedAt` (#4904). `plan` reads '' when bare,
  // because the #4222 base check treats any `--plan`, empty or not, as a plan-scoped write.
  'dispatch-isolation': {
    ...RUN,
    positionals: 1,
    valueFlags: ['cwd-target', 'force-isolation', 'phase', 'plan', 'prompt', 'prompt-file', 'renew-held'],
    bareEmptyFlags: ['plan', 'prompt-file'],
    booleanFlags: JSON_FLAG,
  },
  'dispatch-capacity': { ...RUN, positionals: 1, booleanFlags: JSON_FLAG },
  // --force-isolation, --phase and --plan are read by the router only to refuse them with the
  // "recording-only" message, so they are declared to reach it; bareEmptyFlags makes a bare flag read as '' (present).
  'inspect-dispatch-isolation': {
    ...RUN,
    positionals: 1,
    valueFlags: ['cwd-target', 'force-isolation', 'phase', 'plan', 'prompt', 'prompt-file'],
    bareEmptyFlags: ['force-isolation', 'phase', 'plan', 'prompt-file'],
    booleanFlags: JSON_FLAG,
  },
  // A missing or invalid --isolation prints the verb's usage line, so it is not a requiredFlag.
  // `--json` is accepted and ignored. `--worktree` is Cursor's bare harness flag: the legacy space
  // form `--harness-flag --worktree` reads no value and the stray `--worktree` is tolerated.
  'record-dispatch-isolation': {
    ...RUN,
    positionals: 1,
    valueFlags: ['executor-type', 'harness-flag', 'isolation', 'phase', 'plan'],
    eqFlags: ['harness-flag'],
    booleanFlags: ['json', 'worktree'],
  },
  'resolve-dispatch-type': { ...RUN, positionals: 1, valueFlags: ['requested'], booleanFlags: JSON_FLAG },
  // #6213: `--plan` (with an optional `--phase`) resolves the plan's own agent_hint, the resolution the dispatch-isolation record uses.
  'resolve-agent': { ...RUN, positionals: 1, valueFlags: ['name', 'phase', 'plan'], booleanFlags: JSON_FLAG },
  // The agent type is a free word: `agent-skills --json <type>` and `agent-skills <type> --json` both work.
  'agent-skills': {
    ...RUN,
    positionals: 1,
    freePositionals: true,
    booleanFlags: ['json', 'skills-only'],
  },
  'history-digest': { ...RUN, positionals: 1 },

  // ─── milestone / progress / uat / todo ─────────────────────────────────────
  // `scan --terms a,b <phase>` exits sdk_unknown_command from the handler's phase check today; free words keep that reason.
  // `--json` is passed by the shipped plan-pre probe (capabilities/assumption-delta/fragments/plan-pre.md); the output is JSON either way.
  'assumption-delta.scan': { ...RUN, positionals: 2, freePositionals: true, valueFlags: ['terms'], booleanFlags: JSON_FLAG },
  // `interleavedPositionals`: a flag is checked in the version's slot too, so `complete --zz` is an unknown flag (#6088).
  'milestone.archive-quick': { ...RUN, positionals: 3, interleavedPositionals: true, booleanFlags: DRY_RUN },
  // #6724: `milestone next-step <version>` routes the milestone-end step (audit | gap-closure | close); `--ws` is a global flag.
  'milestone.next-step': { ...RUN, positionals: 3, interleavedPositionals: true },
  'milestone.complete': {
    ...RUN,
    positionals: 3,
    interleavedPositionals: true,
    // `--archive-phases` is the documented default spelled out; nothing reads it, callers pass it (milestone tests).
    booleanFlags: ['archive-phases', 'archive-quick', 'confirm', 'dry-run', 'force', 'no-archive-phases'],
    // A bare --release-map reads as '' (not null) so the handler can refuse it with today's exit reason.
    valueFlags: ['release-map'],
    bareEmptyFlags: ['release-map'],
    multiwordFlags: ['name'],
  },
  'progress.bar': { ...RUN, positionals: 2 },
  // #6693: the classifications directory is read as given (--dir); the project root for root-relative entries is resolveCycleRoot's, taken from --dir with the dispatcher's resolved root as the fallback.
  'ingest-docs.cycle-check': { ...RUN, positionals: 2, valueFlags: ['dir'], requiredFlags: ['dir'] },
  'stats.json': { ...RUN, positionals: 2 },
  'uat.classify-coverage': { ...RUN, positionals: 2, valueFlags: ['file', 'summary'] },
  'uat.complete-session': { ...RUN, positionals: 3, valueFlags: ['message'] },
  'uat.render-checkpoint': { ...RUN, positionals: 2, valueFlags: ['file'] },
  // The router refuses any dash-led token other than --dry-run itself (#4096); extra bare words were always ignored.
  // #4096: an accepted-but-ignored short flag (`-n`) would turn a preview into the mutation, so short flags are refused too.
  'todo.complete': {
    ...RUN,
    positionals: 3,
    freePositionals: true,
    booleanFlags: DRY_RUN,
    rejectShortFlags: true,
    unknownFlagMessage: 'Unknown flag for todo complete: {flag}',
  },
  'todo.match-phase': { ...RUN, positionals: 3 },
  'todos.close-phase': { ...RUN, positionals: 2, valueFlags: ['phase'], requiredFlags: ['phase'], nonEmptyFlags: ['phase'] },
  // `--phase` is value; `--name` swallows the words up to the next flag.
  scaffold: { ...RUN, positionals: 2, booleanFlags: ['gitkeep'], valueFlags: ['phase'], multiwordFlags: ['name'] },
  // #6533 (ADR-6178 D1, D3): `context`, `quick` and `quick-modes` get the same treatment as the other value flags.
  'loop.render-hooks': {
    ...RUN,
    positionals: 3,
    valueFlags: ['active-cap', 'after-fingerprint', 'config-dir', 'context', 'quick', 'quick-modes', 'runtime'],
    eqFlags: ['active-cap', 'after-fingerprint', 'config-dir', 'context', 'quick', 'quick-modes', 'runtime'],
    nonEmptyFlags: ['active-cap', 'after-fingerprint', 'config-dir', 'context', 'quick', 'quick-modes', 'runtime'],
    // Only the `=` form was ever trimmed; a space-form value reaches the handler as typed.
    trimEqFlags: ['active-cap', 'after-fingerprint', 'config-dir', 'context', 'quick', 'quick-modes', 'runtime'],
  },
  // `--json` is accepted and ignored: the index is JSON either way and callers pass it.
  'phase-plan-index': { ...RUN, positionals: 2, booleanFlags: [...JSON_FLAG, 'incomplete'] },
  // #6978: `--milestone` (or `--milestone=`) scopes the lookup to one milestone; a second one is refused. Tokens past
  // the phase were always ignored, so `rest` keeps that (Hyrum's Law); only `--milestone` is read from them.
  'find-phase': {
    ...RUN,
    positionals: 'rest',
    valueFlags: ['milestone'],
    eqFlags: ['milestone'],
    nonEmptyFlags: ['milestone'],
    singleFlags: ['milestone'],
  },
  'state-snapshot': { ...RUN, positionals: 1 },
  'summary-extract': { ...RUN, positionals: 2, valueFlags: ['fields'] },
  websearch: { ...RUN, positionals: 2, valueFlags: ['freshness', 'limit'] },

  // ─── workstream / learnings ────────────────────────────────────────────────
  'workstream.complete': { ...RUN, positionals: 3 },
  'workstream.create': { ...RUN, positionals: 3, valueFlags: ['migrate-name'], booleanFlags: ['no-migrate'] },
  'workstream.get': { ...RUN, positionals: 2 },
  'workstream.list': { ...RUN, positionals: 2 },
  'workstream.progress': { ...RUN, positionals: 2 },
  'workstream.set': { ...RUN, positionals: 3, booleanFlags: ['clear'] },
  'workstream.status': { ...RUN, positionals: 3 },
  'learnings.copy': { ...RUN, positionals: 2 },
  'learnings.delete': { ...RUN, positionals: 3 },
  'learnings.list': { ...RUN, positionals: 2 },
  'learnings.prune': { ...RUN, positionals: 2, valueFlags: ['older-than'], requiredFlags: ['older-than'] },
  'learnings.query': { ...RUN, positionals: 2, valueFlags: ['tag'], requiredFlags: ['tag'] },
  'teams-status': { ...RUN, positionals: 1, booleanFlags: ['active'] },

  // ─── custom files / prompt budget ──────────────────────────────────────────
  'detect-custom-files': {
    ...RUN,
    positionals: 1,
    valueFlags: ['config-dir'],
    requiredFlags: ['config-dir'],
  },
  // Last --config-dir wins today; repeatable keeps every occurrence so the handler takes the last, and
  // nonEmptyFlags checks that last occurrence (a trailing `--config-dir` with no value is a usage error).
  'restore-custom-files': {
    ...RUN,
    positionals: 1,
    valueFlags: ['config-dir'],
    repeatableFlags: ['config-dir'],
    lastWinsFlags: ['config-dir'],
    nonEmptyFlags: ['config-dir'],
    requiredFlags: ['config-dir'],
    booleanFlags: ['apply'],
  },
  'prompt-budget': {
    ...RUN,
    positionals: 1,
    valueFlags: [
      'budget',
      'context-file',
      'instructions-file',
      'output-metadata',
      'output-prompt',
      'plan-file',
      'project-file',
      'project-md-head-lines',
      'requirements-file',
      'research-file',
      'roadmap-file',
      'safety-margin-pct',
    ],
    repeatableFlags: ['plan-file'],
    // An empty --plan-file list counts as missing; --budget's value validation stays in the handler.
    // Declaration order is the order a run missing several reports them; it mirrors the handler's old checks.
    requiredFlags: [
      'budget',
      'instructions-file',
      'roadmap-file',
      'plan-file',
      'output-prompt',
      'output-metadata',
    ],
  },

  // ─── context / confidence / legitimacy / effort / stories / drift ──────────
  // "At least one of class/prefix/contains" is conditional and stays in the handler.
  'context-predicates': {
    ...RUN,
    positionals: 1,
    valueFlags: ['class', 'contains', 'prefix'],
    eqFlags: ['class', 'contains', 'prefix'],
    nonEmptyFlags: ['class', 'contains', 'prefix'],
    // A whitespace-only value (`--class '  '`) is as missing as `--class=`.
    blankIsMissingFlags: ['class', 'contains', 'prefix'],
    // `--class==A` is a typo shape, never the literal `=A`; the space form `--class =A` is a value.
    eqRejectPrefix: { class: '=', contains: '=', prefix: '=' },
    missingValueMessage: 'context-predicates: {flag} requires a non-empty value',
  },
  'update-context': {
    ...RUN,
    positionals: 1,
    valueFlags: ['config-dir', 'runtime'],
    eqFlags: ['config-dir', 'runtime'],
    // The workflow passes empty hints (`--runtime ""`, `--config-dir=`) when it has none; only a flag with
    // no value token at all is refused.
    nonEmptyFlags: ['config-dir', 'runtime'],
    emptyValueFlags: ['config-dir', 'runtime'],
    emptyEqFlags: ['config-dir', 'runtime'],
    booleanFlags: JSON_FLAG,
  },
  // `--ecosystem` is required only when `--package` is given and stays in the handler.
  'classify-confidence': {
    ...RUN,
    positionals: 1,
    valueFlags: ['ecosystem', 'package', 'provider'],
    requiredFlags: ['provider'],
    booleanFlags: ['verified'],
  },
  // Package names are the variadic positionals.
  'package-legitimacy.check': {
    ...RUN,
    positionals: 2,
    freePositionals: true,
    valueFlags: ['ecosystem'],
    requiredFlags: ['ecosystem'],
  },
  'effort.sync': {
    ...RUN,
    positionals: 2,
    booleanFlags: ['apply', 'dry-run'],
    valueFlags: ['config-dir', 'runtime'],
    eqFlags: ['config-dir', 'runtime'],
    // `--config-dir ''` is refused but `--config-dir=` was accepted (and means "no override").
    nonEmptyFlags: ['config-dir', 'runtime'],
    emptyEqFlags: ['config-dir', 'runtime'],
  },
  'user-story.validate': { ...RUN, positionals: 2, valueFlags: ['story'] },
  'drift-guard.authority': { ...RUN, positionals: 2 },
  'drift-guard.phase-status': { ...RUN, positionals: 2, valueFlags: ['phase'] },
  'drift-guard.severity': {
    ...RUN,
    positionals: 2,
    valueFlags: ['authority', 'status'],
    requiredFlags: ['status'],
  },
  'skills-root': { ...RUN, positionals: 2 },
  // #7878: `--from` and `--to` come from the record of the run (the global `--run`).
  'skills-sync': { ...RUN, positionals: 1 },

  // ─── review-lane ───────────────────────────────────────────────────────────
  // Every sub reads --run-dir, --repo-root and --selected before branching (gsd-tools.cjs 1673-1799).
  'review-lane.availability': { ...RUN, positionals: 2, valueFlags: RUN_LANE_COMMON },
  'review-lane.dispatch-step': {
    ...RUN,
    positionals: 2,
    valueFlags: [...RUN_LANE_COMMON, 'base-sha', 'cap-id', 'context', 'depth', 'explicit', 'point'],
    eqFlags: ['context'],
    // An empty context is a caller bug, never the phase loop's default.
    nonEmptyFlags: ['context'],
  },
  // Tokens after a literal `--` are candidate flags, matched against lane descriptors.
  'review-lane.explicit-from-argv': {
    ...RUN,
    positionals: 2,
    valueFlags: RUN_LANE_COMMON,
    passthroughAfter: '--',
  },
  'review-lane.flags': { ...RUN, positionals: 2, valueFlags: RUN_LANE_COMMON },
  'review-lane.invoke': {
    ...RUN,
    positionals: 2,
    valueFlags: [...RUN_LANE_COMMON, 'agent', 'as', 'model', 'prompt-file', 'slug'],
    // `--json` is documented for this verb (docs/how-to/fix-a-refused-reviewer-lane.md) and always passed by callers; the result is JSON either way.
    booleanFlags: ['explicit', 'json'],
    requiredFlags: ['slug'],
  },
  'review-lane.plan': { ...RUN, positionals: 2, valueFlags: RUN_LANE_COMMON },
  'review-lane.sections': { ...RUN, positionals: 2, valueFlags: RUN_LANE_COMMON },

  // ─── review-scope (#4863) ──────────────────────────────────────────────────
  // Tokens after `--` are the raw /gsd-review argv; review-scope reads only its scope flags from them.
  'review-scope.select': { ...RUN, positionals: 2, valueFlags: ['phase-dir'], requiredFlags: ['phase-dir'], nonEmptyFlags: ['phase-dir'], passthroughAfter: '--' },
  'review-scope.carry': { ...RUN, positionals: 2, valueFlags: ['reviews-file', 'phase-dir'], requiredFlags: ['reviews-file', 'phase-dir'], nonEmptyFlags: ['reviews-file', 'phase-dir'] },
  'review-scope.append': { ...RUN, positionals: 2, valueFlags: ['reviews-file', 'block-file', 'phase-dir'], requiredFlags: ['reviews-file', 'block-file', 'phase-dir'], nonEmptyFlags: ['reviews-file', 'block-file', 'phase-dir'] },

  // ─── review pass history (#6699) ───────────────────────────────────────────
  // `--phase <N>` resolves the phase like every phase verb; `--phase-dir <dir>` names the directory outright.
  'review.id-seed': { ...RUN, positionals: 2, valueFlags: ['phase', 'phase-dir'] },
  'review.check-ids': { ...RUN, positionals: 2, valueFlags: ['phase', 'phase-dir'] },
  'review.open-findings': { ...RUN, positionals: 2, valueFlags: ['phase', 'phase-dir', 'scope', 'format', 'fix-report', 'carried-out'] },
  'review.archive-pass': { ...RUN, positionals: 2, valueFlags: ['phase', 'phase-dir'] },
  // #7879: an unusable or unset value is reported by the step itself, so an empty one is a value.
  'review.disposition': { ...RUN, positionals: 2, ...lastWins(['phase-dir', 'phase-number', 'phase']) },

  // ─── the verbs of a code-review run (#7878) ────────────────────────────────
  // Each reads its arguments from the record of the run (the global `--run`).
  'review.scope': { ...RUN, positionals: 2 },
  'review.start': { ...RUN, positionals: 2 },
  // Runs fallow.
  'review.structural-findings': { ...EXEC, positionals: 2 },
  'review.accept': { ...RUN, positionals: 2 },
  'review.fix-start': { ...RUN, positionals: 2 },
  'review.fix-loop': { ...RUN, positionals: 2, valueFlags: ['after'] },
  'review.fix-finish': { ...RUN, positionals: 2, booleanFlags: ['agent-failed'] },

  // ─── per-session pause (#6796, ADR-4962) ───────────────────────────
  // The session id comes from --session or a runtime key, never a terminal token; with neither, both verbs write and delete nothing.
  'state.session-resume': {
    ...RUN,
    positionals: 2,
    valueFlags: ['session', 'role', 'role-id', 'handoff', 'action'],
    booleanFlags: ['keep-handoff'],
  },
  'state.sessions': { ...RUN, positionals: 2, valueFlags: ['session', 'role', 'role-id'] },

  // ─── core command families (#6088) ─────────────────────────────────
  // A verb that owns word slots sets interleavedPositionals, so a flag is checked wherever it stands.

  // init: the phase verbs take the phase as a word or as --phase (`phaseArg`).
  'init.execute-phase': initPhaseVerb({ ...RUN, booleanFlags: ['validate', 'tdd'], optionalValueFlags: ['wave'] }),
  'init.plan-phase': initPhaseVerb({
    ...RUN,
    valueFlags: ['granularity', 'prd', 'ingest', 'research-phase'],
    booleanFlags: ['validate', 'tdd', 'reviews', 'chunked', 'skip-prior-verify-commands'],
  }),
  'init.verify-work': initPhaseVerb(RUN),
  'init.phase-op': initPhaseVerb(RUN),
  'init.code-review': initPhaseVerb({ ...RUN, booleanFlags: ['fix'] }),
  'init.review': initPhaseVerb(RUN),
  'init.discuss-phase-assumptions': initPhaseVerb({ ...RUN, booleanFlags: ['auto'] }),
  'init.todos': initPhaseVerb(RUN),
  'init.new-project': { ...RUN, positionals: 2, booleanFlags: ['auto'] },
  'init.new-milestone': { ...RUN, positionals: 2, booleanFlags: ['reset-phase-numbers'] },
  'init.onboard': { ...RUN, positionals: 2, booleanFlags: ['fast', 'text'] },
  // Everything after `init quick` is a free-text description (#3180), so no token there is an unknown flag.
  'init.quick': {
    ...RUN,
    positionals: 'rest',
    valueFlags: ['resume'],
    eqFlags: ['resume'],
    nonEmptyFlags: ['resume'],
    blankIsMissingFlags: ['resume'],
    booleanFlags: ['discuss', 'research', 'validate', 'full'],
  },
  'init.quick-batch': { ...RUN, positionals: 2, booleanFlags: ['research', 'validate'] },
  'init.ingest-docs': { ...RUN, positionals: 2 },
  'init.resume': { ...RUN, positionals: 2 },
  'init.milestone-op': { ...RUN, positionals: 2 },
  'init.map-codebase': { ...RUN, positionals: 2 },
  'init.progress': { ...RUN, positionals: 2, booleanFlags: ['forensic'] },
  'init.manager': { ...RUN, positionals: 2 },
  'init.complete-milestone': { ...RUN, positionals: 2 },
  'init.autonomous': { ...RUN, positionals: 2, booleanFlags: ['converge', 'cross-ai'] },
  'init.docs-update': { ...RUN, positionals: 2 },
  'init.update': { ...RUN, positionals: 2, booleanFlags: ['next', 'rc'] },
  'init.transition': { ...RUN, positionals: 2 },
  'init.debug': { ...RUN, positionals: 2, booleanFlags: ['diagnose'] },
  'init.new-workspace': { ...RUN, positionals: 2 },
  'init.list-workspaces': { ...RUN, positionals: 2 },
  'init.remove-workspace': WORD_SLOT,

  // state
  'state.load': { ...RUN, positionals: 2 },
  'state.json': { ...RUN, positionals: 2 },
  'state.get': WORD_SLOT,
  // Not interleaved: the value slot may look like a flag.
  'state.update': { ...RUN, positionals: 4 },
  // Any field name is a flag here.
  'state.patch': { ...RUN, positionals: 'rest', openFields: true },
  'state.advance-plan': { ...RUN, positionals: 2 },
  'state.record-metric': { ...RUN, positionals: 2, valueFlags: ['phase', 'plan', 'duration', 'tasks', 'files'] },
  'state.update-progress': { ...RUN, positionals: 2 },
  'state.add-decision': { ...RUN, positionals: 2, valueFlags: ['phase', 'summary', 'summary-file', 'rationale', 'rationale-file'] },
  'state.add-blocker': { ...RUN, positionals: 2, valueFlags: ['text', 'text-file'] },
  'state.add-roadmap-evolution': {
    ...RUN,
    positionals: 2,
    valueFlags: ['phase', 'action', 'after', 'note', 'note-file'],
    booleanFlags: ['urgent'],
  },
  'state.resolve-blocker': { ...RUN, positionals: 2, valueFlags: ['text'] },
  'state.record-session': { ...RUN, positionals: 2, valueFlags: ['stopped-at', 'resume-file', 'session', 'role', 'role-id'] },
  'state.begin-phase': STATE_PHASE_START,
  'state.planned-phase': STATE_PHASE_START,
  'state.signal-waiting': { ...RUN, positionals: 2, valueFlags: ['type', 'question', 'options', 'phase'] },
  'state.signal-resume': { ...RUN, positionals: 2 },
  'state.validate': { ...RUN, positionals: 2, booleanFlags: ['strict'] },
  'state.sync': { ...RUN, positionals: 2, booleanFlags: ['verify'] },
  // Repeatable so the router can refuse a second --keep-recent in its own words (#6542).
  'state.prune': {
    ...RUN,
    positionals: 2,
    valueFlags: ['keep-recent'],
    repeatableFlags: ['keep-recent'],
    refusedIfRepeatedFlags: ['keep-recent'],
    nonEmptyFlags: ['keep-recent'],
    everyValueFlags: ['keep-recent'],
    booleanFlags: DRY_RUN,
  },
  'state.rebuild': { ...RUN, positionals: 2, booleanFlags: ['dry-run', 'verbose'] },
  // `complete-phase <N>` and `--phase <N>` (`phaseArg`); two words are allowed so two phases are named as such.
  'state.complete-phase': {
    ...RUN,
    positionals: 4,
    interleavedPositionals: true,
    valueFlags: ['phase'],
    eqFlags: ['phase'],
    nonEmptyFlags: ['phase'],
    missingValueMessage: '{flag} requires a value',
  },
  'state.milestone-switch': { ...RUN, positionals: 2, valueFlags: ['milestone', 'name'] },

  // phase
  'phase.mvp-mode': { ...RUN, positionals: 3, interleavedPositionals: true, booleanFlags: ['cli-flag'] },
  'phase.tdd-applicable': { ...RUN, positionals: 3, interleavedPositionals: true, booleanFlags: ['cli-flag'] },
  'phase.next-decimal': WORD_SLOT,
  // The description is any number of words.
  'phase.add': {
    ...RUN,
    positionals: 0,
    freePositionals: true,
    valueFlags: ['id'],
    repeatableFlags: ['id'],
    lastWinsFlags: ['id'],
    nonEmptyFlags: ['id'],
    everyValueFlags: ['id'],
    missingValueMessage: '{flag} requires a value',
    unknownFlagMessage: 'phase add does not support {flag}',
  },
  'phase.add-batch': {
    ...RUN,
    positionals: 0,
    freePositionals: true,
    valueFlags: ['descriptions'],
    singleFlags: ['descriptions'],
    nonEmptyFlags: ['descriptions'],
    missingValueMessage: '{flag} must be a JSON array',
    unknownFlagMessage: 'phase add-batch does not support {flag}',
  },
  'phase.insert': {
    ...RUN,
    positionals: 0,
    freePositionals: true,
    booleanFlags: ['sibling'],
    unknownFlagMessage: 'phase insert does not support {flag}',
  },
  // The router refuses zero or two phase numbers in its own words.
  'phase.remove': {
    ...RUN,
    positionals: 0,
    freePositionals: true,
    booleanFlags: ['force'],
    unknownFlagMessage: 'phase remove does not support {flag}',
  },
  'phase.complete': phaseNumberVerb('complete', RUN),
  'phase.list-plans': phaseNumberVerb('list-plans', RUN),
  'phase.uat-passed': {
    ...RUN,
    positionals: 3,
    interleavedPositionals: true,
    booleanFlags: ['require-verification', 'uat-only'],
    unknownFlagMessage: 'phase uat-passed does not support {flag}',
  },

  // phases
  // A filter needs a value: a bare one would list everything. A literal empty one still does, as
  // a caller may pass an unset shell variable that way.
  'phases.list': {
    ...RUN,
    positionals: 2,
    valueFlags: ['type', 'phase'],
    eqFlags: ['type', 'phase'],
    nonEmptyFlags: ['type', 'phase'],
    emptyValueFlags: ['type', 'phase'],
    emptyEqFlags: ['type', 'phase'],
    booleanFlags: ['include-archived'],
    missingValueMessage: '{flag} requires a value',
  },
  'phases.clear': {
    ...RUN,
    positionals: 2,
    booleanFlags: ['confirm', 'force'],
    valueFlags: ['archive-version'],
    singleFlags: ['archive-version'],
    nonEmptyFlags: ['archive-version'],
    blankIsMissingFlags: ['archive-version'],
    missingValueMessage: '{flag} requires a value (a milestone version token, e.g. v1.0)',
  },

  // roadmap
  'roadmap.get-phase': WORD_SLOT,
  'roadmap.analyze': { ...RUN, positionals: 2 },
  'roadmap.milestone-scope': { ...RUN, positionals: 2 },
  // execute-phase.md passes the phase, the plan id and `complete`; only the phase is read.
  'roadmap.update-plan-progress': { ...RUN, positionals: 5, interleavedPositionals: true },
  'roadmap.annotate-dependencies': WORD_SLOT,
  'roadmap.validate': { ...RUN, positionals: 2 },
  // A --convention without a usable value is refused, never read as the default.
  'roadmap.upgrade': {
    ...RUN,
    positionals: 2,
    booleanFlags: ['apply'],
    valueFlags: ['convention'],
    eqFlags: ['convention'],
    nonEmptyFlags: ['convention'],
    missingValueMessage: 'Only {flag} milestone-prefixed or bracket is supported',
  },

  // verify
  'verify.plan-structure': { ...RUN, positionals: 3, interleavedPositionals: true, booleanFlags: ['replay'] },
  'verify.phase-completeness': WORD_SLOT,
  'verify.references': WORD_SLOT,
  'verify.commits': { ...RUN, positionals: 0, freePositionals: true },
  'verify.artifacts': WORD_SLOT,
  'verify.key-links': WORD_SLOT,
  'verify.schema-drift': { ...RUN, positionals: 3, interleavedPositionals: true, booleanFlags: ['skip'] },
  'verify.codebase-drift': { ...RUN, positionals: 2 },
  'verify.context-drift': WORD_SLOT,

  // validate
  'validate.consistency': { ...RUN, positionals: 2 },
  'validate.health': { ...RUN, positionals: 2, booleanFlags: ['repair', 'backfill'] },
  'validate.agents': { ...RUN, positionals: 2 },
  'validate.context': {
    ...RUN,
    positionals: 2,
    valueFlags: ['tokens-used', 'context-window'],
    requiredFlags: ['tokens-used', 'context-window'],
    booleanFlags: JSON_FLAG,
  },

  // verification
  'verification.status': WORD_SLOT,
  'verification.resolve-file': WORD_SLOT,
  // An empty value is a value: `jq` prints nothing for an unknown phase, which reads as not marked.
  'verification.all-summarized': {
    ...RUN,
    positionals: 3,
    interleavedPositionals: true,
    booleanFlags: ['filter-active'],
    valueFlags: ['plan-index', 'phase-marked'],
    repeatableFlags: ['plan-index', 'phase-marked'],
    lastWinsFlags: ['plan-index', 'phase-marked'],
    nonEmptyFlags: ['plan-index', 'phase-marked'],
    everyValueFlags: ['plan-index', 'phase-marked'],
    emptyValueFlags: ['plan-index', 'phase-marked'],
    missingValueMessage: '{flag} needs a value',
  },
  // The phase directory, then covered files as words or comma-separated --files values (#4623).
  'verification.fingerprint': {
    ...RUN,
    positionals: 0,
    freePositionals: true,
    valueFlags: ['files'],
    eqFlags: ['files'],
    repeatableFlags: ['files'],
    nonEmptyFlags: ['files'],
    everyValueFlags: ['files'],
    emptyValueFlags: ['files'],
    emptyEqFlags: ['files'],
    missingValueMessage: '{flag} requires a value for verification.fingerprint (a path, or a comma-separated list)',
    unknownFlagMessage:
      'unknown flag {flag} for verification.fingerprint (covered files are bare positionals or --files <a[,b]>, repeatable)',
  },
  'verification.append-audit': {
    ...RUN,
    positionals: 3,
    interleavedPositionals: true,
    valueFlags: ['heading', 'rows', 'date'],
    requiredFlags: ['heading', 'rows'],
  },

  // milestone (complete, archive-quick and next-step are declared above)
  'milestone.release-tags': { ...RUN, positionals: 2, valueFlags: ['map'], requiredFlags: ['map'], booleanFlags: DRY_RUN },

  // audit: the one word is the subcommand, so the hub still names an unknown one; a second is stray.
  'audit-uat': { ...RUN, positionals: 2, interleavedPositionals: true },
  'audit-open': { ...RUN, positionals: 2, interleavedPositionals: true, booleanFlags: JSON_FLAG },
  'audit-open.acknowledge': {
    ...RUN,
    positionals: 2,
    interleavedPositionals: true,
    booleanFlags: JSON_FLAG,
    valueFlags: [
      'category', 'milestone', 'at',
      'phase', 'file', 'archived-milestone',
      'slug', 'seed-id', 'dir', 'filename', 'text',
    ],
    requiredFlags: ['category', 'milestone'],
  },

  // ─── orchestration and gate families (#6089) ───────────────────────────────

  // quick-batch: no verb takes a word. The handlers own what is required.
  'quick-batch.create': noWord({
    ...RUN,
    valueFlags: ['file', 'base-revision', 'options'],
    ...valueIfGiven(['base-revision', 'options']),
  }),
  // A bare or flag-shaped --head-revision surfaces as '', so the handler still sees that it was given;
  // a --updates without a value is refused in the handler's own words.
  'quick-batch.update': noWord({
    ...RUN,
    valueFlags: ['batch', 'head-revision', 'updates'],
    bareEmptyFlags: ['head-revision'],
    nonEmptyFlags: ['updates'],
    emptyValueFlags: ['updates'],
    missingValueMessage: '{flag} requires a JSON value',
  }),
  'quick-batch.resume': noWord({
    ...RUN,
    valueFlags: ['batch', 'current-base-revision'],
    ...valueIfGiven(['current-base-revision']),
  }),
  'quick-batch.complete': noWord({
    ...RUN,
    valueFlags: ['batch', 'quick-id', 'description', 'date', 'commit', 'directory'],
    verbatimFlags: ['description'],
    ...valueIfGiven(['directory']),
  }),
  'quick-batch.effective-concurrency': noWord({
    ...RUN,
    valueFlags: ['jobs', 'task-count', 'capacity', 'isolation'],
    booleanFlags: ['mutating'],
    ...valueIfGiven(['isolation']),
  }),
  'quick-batch.merge-eligible': noWord({ ...RUN, valueFlags: ['wave-order', 'ready'] }),
  'quick-batch.spawn-plan': noWord({
    ...RUN,
    valueFlags: ['eligible', 'capacity', 'in-flight', 'refused'],
    ...valueIfGiven(['refused']),
  }),
  'quick-batch.filter-executed': noWord({ ...RUN, valueFlags: ['eligible', 'executed'] }),
  'quick-batch.verification-routing': noWord({ ...RUN, valueFlags: ['status'] }),
  'quick-batch.merge-routing': noWord({
    ...RUN,
    valueFlags: ['kind', 'detail'],
    verbatimFlags: ['detail'],
    ...valueIfGiven(['detail']),
  }),
  'quick-batch.cleanup-entry': noWord({
    ...RUN,
    valueFlags: ['agent-id', 'worktree-path', 'branch', 'expected-base', 'allowed-bases', 'plan-content'],
    verbatimFlags: ['plan-content'],
    ...valueIfGiven(['agent-id', 'allowed-bases']),
  }),
  // The words after `--` are the user's own text, as are the words of --text.
  'quick-batch.parse-args': noWord({
    ...RUN,
    booleanFlags: ['stdin'],
    valueFlags: ['text'],
    verbatimFlags: ['text'],
    ...valueIfGiven(['text']),
    passthroughAfter: '--',
  }),

  // The run context (#7877). The words after `--` of `run start` are the user's own text, as is --value.
  // `--run` of these verbs is the global flag.
  'run.start': { ...RUN, positionals: 3, interleavedPositionals: true, booleanFlags: ['stdin'], passthroughAfter: '--' },
  'run.get': { ...RUN, positionals: 3, interleavedPositionals: true },
  'run.set': noWord({ ...RUN, booleanFlags: ['stdin'], valueFlags: ['key', 'value'], verbatimFlags: ['value'] }),
  // The value of --without and --with is a flag of the run's grammar, so it starts with "--".
  'run.resume-command': noWord({
    ...RUN,
    valueFlags: ['without', 'with'],
    repeatableFlags: ['without', 'with'],
    verbatimFlags: ['without', 'with'],
  }),
  'run.dispatch': noWord({ ...RUN, valueFlags: ['plan'], requiredFlags: ['plan'] }),
  // A bare --failure is refused: it would else read as a call that records nothing.
  'run.wave': noWord({
    ...RUN,
    valueFlags: ['wave', 'failure'],
    requiredFlags: ['wave'],
    booleanFlags: ['mark-merge', 'installed'],
    ...valueIfGiven(['failure']),
  }),
  'run.test-files': noWord({ ...RUN, booleanFlags: ['stdin'] }),
  'run.list': noWord({ ...RUN }),
  'run.end': noWord({ ...RUN }),

  // claude-orchestration. --agent-sdk-version is accepted and unused.
  'claude-orchestration.detect-backend': noWord({
    ...RUN,
    valueFlags: ['runtime', 'agent-sdk-version'],
    booleanFlags: ['no-nested-dispatch'],
    ...valueIfGiven(['runtime', 'agent-sdk-version']),
  }),
  'claude-orchestration.emit-workflow': noWord({ ...RUN, valueFlags: EMIT_FLAGS, ...valueIfGiven(EMIT_OPTIONAL_FLAGS) }),
  'claude-orchestration.resolve-wave-dispatch': noWord({
    ...RUN,
    valueFlags: ['runtime', 'agent-sdk-version', ...EMIT_FLAGS],
    booleanFlags: ['no-nested-dispatch'],
    ...valueIfGiven(['runtime', 'agent-sdk-version', ...EMIT_OPTIONAL_FLAGS]),
  }),

  // refactor. Every occurrence surfaces, a bare or flag-shaped one as '', so the router can
  // refuse a second --phase and take the last --since and --reason.
  // `evaluate --since` is optional: every occurrence needs a value, and `--since=` stays one.
  'refactor.evaluate': { ...refactorVerb(['phase', 'since'], RUN), bareEmptyFlags: ['phase'], nonEmptyFlags: ['since'], everyValueFlags: ['since'] },
  'refactor.status': refactorVerb(['phase'], RUN),
  'refactor.accept': refactorVerb(['phase'], RUN),
  'refactor.decline': refactorVerb(['phase', 'reason'], RUN),

  // graphify. `query` takes one word, the term; `build` takes `snapshot`, which the handler checks.
  'graphify.query': { ...RUN, positionals: 3, interleavedPositionals: true, valueFlags: ['budget'], bareEmptyFlags: ['budget'] },
  'graphify.status': noWord(RUN),
  'graphify.diff': noWord(RUN),
  'graphify.build': { ...RUN, positionals: 3, interleavedPositionals: true },

  // check. The generic dispatch `check <gate> <phase> <req-ids>` passes two words to any gate a hook
  // can name, so a gate takes up to two, whatever it reads. evaluation-scope and predicate take none.
  'check.api-coverage-verify-pre': gateVerb(RUN),
  'check.auto-mode': gateVerb(RUN),
  'check.decision-coverage-plan': gateVerb({ ...RUN, ...lastWins(['context']) }),
  'check.decision-coverage-verify': gateVerb(RUN),
  'check.decision-format': gateVerb({ ...RUN, ...lastWins(['context']) }),
  'check.evaluation-scope': noWord({
    ...RUN,
    valueFlags: SCOPE_VALUE_FLAGS,
    booleanFlags: ['milestone-bound', 'include-body', 'include-files', 'commits-only', 'all-branches'],
    repeatableFlags: ['pathspec'],
    nonEmptyFlags: SCOPE_VALUE_FLAGS,
    everyValueFlags: SCOPE_VALUE_FLAGS,
    emptyValueFlags: SCOPE_VALUE_FLAGS,
    missingValueMessage: '{flag} requires a value',
    unknownFlagMessage: 'unknown argument: {flag}',
  }),
  'check.gap-analysis-plan-post': gateVerb(RUN),
  'check.phase-not-started': gateVerb({ ...RUN, booleanFlags: ['force'] }),
  'check.predicate': noWord({ ...EXEC, ...lastWins(['predicate', 'phase-dir', 'phase-number', 'phase-req-ids']) }),
  'check.prohibition-enforcement': gateVerb({ ...EXEC, valueFlags: ['json'], ...valueIfGiven(['json']) }),
  'check.tdd-red-evidence': gateVerb(RUN),
  'check.tdd-review-checkpoint': gateVerb(RUN),
  'check.ui-plan-gate': gateVerb(RUN),
  'check.ui-safety-gate': gateVerb(RUN),
  'check.verify-codebase-drift': gateVerb(RUN),
  'check.verify-command-paths': gateVerb({ ...RUN, ...lastWins(['dir']) }),
  'check.verify-context-drift': gateVerb(RUN),
  'check.verify-failure-directions': gateVerb(RUN),
  'check.verify-schema-drift': gateVerb(RUN),
  // #7879: the gates and probes of an execute-phase run. `--run` is a global flag; none takes a word.
  'check.executor-prompt': noWord({ ...RUN, valueFlags: ['plan'], requiredFlags: ['plan'], booleanFlags: ['create'] }),
  'check.hook-gate': noWord({ ...EXEC, valueFlags: ['point', 'cap'], requiredFlags: ['point', 'cap'] }),
  'check.orchestrator-root': noWord(RUN),
  'check.plan-completion': noWord({ ...RUN, valueFlags: ['plan'], requiredFlags: ['plan'] }),
  'check.plan-isolation': noWord({ ...RUN, valueFlags: ['plan', 'use-worktrees'], requiredFlags: ['plan'] }),
  'check.plan-progress': noWord({ ...RUN, valueFlags: ['plan'], requiredFlags: ['plan'], booleanFlags: ['harness-worktree'] }),
  'check.prior-verifications': noWord(RUN),
  'check.regression-gate': noWord(EXEC),
  'check.safe-resume': noWord({ ...RUN, valueFlags: ['plan'], requiredFlags: ['plan'] }),
  'check.sequential-dispatch': noWord(RUN),

  // ─── #6090: one-word commands ───────────────────────────────────────────────
  'docs-init': oneWord(RUN),
  'estimate-calibrate': oneWord(RUN),
  'estimate-calibration': oneWord(RUN),
  // A bare --tokens reads as '' so the handler words it as it always has.
  'estimate-check': oneWord({ ...RUN, valueFlags: ['tokens'], booleanFlags: ['calibrated'], bareEmptyFlags: ['tokens'] }),
  // An empty --path (`--path "$UNSET" --force`) would import into the current project.
  'from-gsd2': oneWord({ ...RUN, booleanFlags: ['force', 'dry-run'], valueFlags: ['path'], nonEmptyFlags: ['path'] }),
  'gap-analysis': oneWord({
    ...RUN,
    valueFlags: ['phase-dir', 'phase-req-ids'],
    bareEmptyFlags: ['phase-dir', 'phase-req-ids'],
  }),
  // Not interleaved: the text slot takes a word that starts with `--`.
  'generate-slug': { ...RUN, positionals: 2 },
  // Every token belongs to the command it runs. `passthroughAfter` is not declared on purpose: it
  // would move main()'s argv split, and --json-errors and --exit-contract after `--` would reach the child.
  'run-with-timeout': { ...EXEC, positionals: 'rest' },
  'skill-manifest': oneWord({ ...RUN, valueFlags: ['skills-dir'], booleanFlags: ['write'], ...valueIfGiven(['skills-dir']) }),
  'smart-entry': oneWord({ ...RUN, booleanFlags: ['json'] }),

  // ─── #6090: the profile pipeline ────────────────────────────────────────────
  // The profile workflow passes `--json` to verbs that answer in JSON either way, so six of them
  // accept and ignore it. A required flag given bare reads as '', which the router words itself.
  'scan-sessions': oneWord({ ...RUN, valueFlags: ['path'], booleanFlags: ['verbose', 'json'], ...valueIfGiven(['path']) }),
  // Two words: the project, which the router requires and checks.
  'extract-messages': {
    ...RUN,
    positionals: 2,
    interleavedPositionals: true,
    valueFlags: ['limit', 'session', 'path'],
    ...valueIfGiven(['limit', 'session', 'path']),
  },
  'profile-sample': oneWord({
    ...RUN,
    valueFlags: ['limit', 'path', 'max-per-project', 'max-chars'],
    ...valueIfGiven(['limit', 'path', 'max-per-project', 'max-chars']),
    ignoredFlags: JSON_FLAG,
  }),
  'write-profile': oneWord({
    ...RUN,
    valueFlags: ['input', 'output', 'profile-path'],
    bareEmptyFlags: ['input', 'profile-path'],
    ...valueIfGiven(['output']),
    ignoredFlags: JSON_FLAG,
  }),
  'profile-questionnaire': oneWord({ ...RUN, valueFlags: ['answers'], ...valueIfGiven(['answers']), ignoredFlags: JSON_FLAG }),
  'generate-dev-preferences': oneWord({
    ...RUN,
    valueFlags: ['analysis', 'output', 'stack'],
    ...valueIfGiven(['output', 'stack']),
    ignoredFlags: JSON_FLAG,
  }),
  'generate-claude-profile': oneWord({
    ...RUN,
    valueFlags: ['analysis', 'output'],
    booleanFlags: ['global'],
    ...valueIfGiven(['output']),
    ignoredFlags: JSON_FLAG,
  }),
  'generate-claude-md': oneWord({
    ...RUN,
    valueFlags: ['output'],
    booleanFlags: ['auto', 'force'],
    ...valueIfGiven(['output']),
    ignoredFlags: JSON_FLAG,
  }),

  // ─── #6090: capability ──────────────────────────────────────────────────────
  'capability.state': noWord({
    ...RUN,
    valueFlags: ['config-dir', 'runtime'],
    eqFlags: ['runtime'],
    trimEqFlags: ['runtime'],
    nonEmptyFlags: ['config-dir', 'runtime'],
  }),
  // Every --gate occurrence surfaces, a bare one as '', so the router words its refusal itself.
  'capability.set': capabilityIdVerb({
    ...RUN,
    valueFlags: ['config-dir', 'gate', 'runtime', 'scope'],
    booleanFlags: ['on', 'off', 'enable', 'disable'],
    repeatableFlags: ['gate'],
    bareEmptyFlags: ['gate'],
    emptyValueFlags: ['gate'],
    nonEmptyFlags: ['config-dir', 'runtime', 'scope'],
  }),
  'capability.install': capabilityIdVerb({
    ...EXEC,
    valueFlags: ['scope', 'shared-file', 'integrity'],
    booleanFlags: ['yes'],
    repeatableFlags: ['shared-file'],
    nonEmptyFlags: ['scope', 'shared-file', 'integrity'],
    everyValueFlags: ['shared-file'],
  }),
  'capability.update': capabilityIdVerb({
    ...EXEC,
    valueFlags: ['scope', 'shared-file'],
    booleanFlags: ['all', 'yes'],
    repeatableFlags: ['shared-file'],
    nonEmptyFlags: ['scope', 'shared-file'],
    everyValueFlags: ['shared-file'],
  }),
  'capability.remove': capabilityIdVerb({ ...RUN, valueFlags: ['scope'], booleanFlags: ['purge-data'], nonEmptyFlags: ['scope'] }),
  'capability.list': noWord({ ...RUN, valueFlags: ['scope'], booleanFlags: ['json'], nonEmptyFlags: ['scope'] }),
  'capability.disable': capabilityIdVerb({ ...RUN, valueFlags: ['config-dir', 'runtime', 'scope'], nonEmptyFlags: ['config-dir', 'runtime', 'scope'] }),
  'capability.enable': capabilityIdVerb({ ...RUN, valueFlags: ['config-dir', 'runtime', 'scope'], nonEmptyFlags: ['config-dir', 'runtime', 'scope'] }),
  'capability.outdated': noWord({ ...RUN, valueFlags: ['scope'], booleanFlags: ['json'], nonEmptyFlags: ['scope'] }),
  // The head of the two `trust` verbs below; the router refuses any other second word itself.
  'capability.trust': { ...RUN, positionals: 'rest' },
  'capability.trust.list': capabilityIdVerb({ ...RUN, valueFlags: ['scope'], booleanFlags: ['json'], nonEmptyFlags: ['scope'] }),
  'capability.trust.revoke': { ...RUN, positionals: 4, interleavedPositionals: true, valueFlags: ['project'], nonEmptyFlags: ['project'] },

  // ─── #6090: worktree ────────────────────────────────────────────────────────
  // The handlers parse these (they exit 2 on a refusal); a required flag they check in words of their own.
  'worktree.base-check': noWord({
    ...RUN,
    valueFlags: ['mode', 'observed-fork-base'],
    bareEmptyFlags: ['mode', 'observed-fork-base'],
  }),
  'worktree.cleanup-wave': noWord({ ...RUN, valueFlags: ['manifest'] }),
  'worktree.create': noWord({
    ...RUN,
    valueFlags: ['manifest', 'agent-id', 'path', 'branch', 'base', 'root', 'deletions', 'files'],
    ...takesNextToken(['deletions', 'files']),
  }),
  'worktree.reap-orphans': noWord(RUN),
  'worktree.record-agent': noWord({
    ...RUN,
    valueFlags: ['manifest', 'agent-id', 'path', 'branch', 'base', 'files', 'deletions'],
    ...takesNextToken(['files', 'deletions']),
  }),
  'worktree.set-baseref': noWord(RUN),
  'worktree.worker-complete': noWord({
    ...RUN,
    valueFlags: ['path', 'exit-code', 'note'],
    booleanFlags: ['note-stdin'],
    ...takesNextToken(['note']),
  }),
  'worktree.worker-record': noWord({
    ...RUN,
    valueFlags: ['path', 'pid', 'plan', 'unit', 'summary-path', 'log-file', 'executor-runtime'],
    ...takesNextToken(['log-file', 'executor-runtime']),
  }),
  // One of the two: the handler checks.
  'worktree.worker-status': noWord({ ...RUN, valueFlags: ['path', 'root'], ...valueIfGiven(['path', 'root']) }),

  // ─── #6090: windows ─────────────────────────────────────────────────────────
  // Each flag takes `--f v` or `--f=v`; the last occurrence wins.
  'windows.append': noWord({
    ...RUN,
    ...lastWins(['kind', 'phase', 'file', 'line', 'description']),
    eqFlags: ['kind', 'phase', 'file', 'line', 'description'],
    emptyEqFlags: ['kind', 'phase', 'file', 'line', 'description'],
    nonEmptyFlags: ['file', 'line'],
    unknownFlagMessage: 'Unknown flag: {flag}',
  }),
  'windows.fixed': { ...RUN, positionals: 3, interleavedPositionals: true, unknownFlagMessage: 'Unknown flag: {flag}' },
  'windows.status': noWord({ ...RUN, unknownFlagMessage: 'Unknown flag: {flag}' }),
  'windows.waive': { ...RUN, positionals: 4, interleavedPositionals: true, unknownFlagMessage: 'Unknown flag: {flag}' },

  // ─── #6090: intel ───────────────────────────────────────────────────────────
  // The term or file of `query`, `patch-meta` and `extract-exports` is text whatever it starts with.
  'intel.api-surface': noWord(RUN),
  'intel.diff': noWord(RUN),
  'intel.extract-exports': { ...RUN, positionals: 3 },
  'intel.patch-meta': { ...RUN, positionals: 3 },
  'intel.query': { ...RUN, positionals: 3 },
  'intel.snapshot': noWord(RUN),
  'intel.status': noWord(RUN),
  'intel.update': noWord(RUN),
  'intel.validate': noWord(RUN),

  // ─── #6090: eval, agent, task, requirements, git, planning ──────────────────
  'eval.score': noWord({
    ...RUN,
    valueFlags: ['covered', 'total', 'infra'],
    bareEmptyFlags: ['covered', 'total', 'infra'],
  }),
  // Every word is text to classify, `--` ones included, so there is no `passthroughAfter`.
  'agent.classify-failure': { ...RUN, valueFlags: ['reply-file'], positionals: 'rest' },
  'task.is-behavior-adding': {
    ...RUN,
    positionals: 3,
    interleavedPositionals: true,
    valueFlags: ['task-content'],
    // The task's XML is the user's own text.
    verbatimFlags: ['task-content'],
    // Bare, it reads as '' and the handler answers with its usage.
    bareEmptyFlags: ['task-content'],
  },
  'task.resolve-content': noWord({ ...RUN, ...lastWins(['plan', 'task-id']) }),
  // Any number of requirement ids.
  'requirements.mark-complete': { ...RUN, positionals: 2, freePositionals: true },
  'requirements.ready-ids': { ...RUN, positionals: 2, freePositionals: true },
  'requirements.revert-phase': { ...RUN, positionals: 2, freePositionals: true },
  // The handler words the refusal of a stray word itself.
  'git.base-branch': {
    ...RUN,
    positionals: 2,
    freePositionals: true,
    valueFlags: ['is-protected'],
    verbatimFlags: ['is-protected'],
    // Bare, it reads as ''; the handler tells that from an empty value and says so.
    bareEmptyFlags: ['is-protected'],
    unknownFlagMessage: 'Unknown flag for git.base-branch: {flag}',
  },
  // Declared only: the router already refuses anything after the subcommand, in words of its own.
  'planning.inspect': noWord(RUN),
};

// The verbs that ignored a trailing `--json` before they declared their flags, their output being
// JSON anyway (ADR-4909 D1.3). A `--json` in a word slot was read there (`roadmap
// annotate-dependencies --json 3` and `roadmap update-plan-progress --json 3` took it as the phase
// and failed); it is dropped now, so those work on phase 3.
// The list is closed: a new verb takes `--json` only if it declares it.
// `state patch` is not on it: it reads bare pairs, so a `--json` is one of its fields or values.
for (const verb of [
  'init.complete-milestone', 'init.docs-update', 'init.ingest-docs', 'init.list-workspaces', 'init.manager',
  'init.map-codebase', 'init.milestone-op', 'init.new-workspace', 'init.resume', 'init.todos', 'init.transition',
  'phase.mvp-mode', 'phase.next-decimal', 'phase.tdd-applicable', 'phases.clear', 'phases.list',
  'roadmap.analyze', 'roadmap.annotate-dependencies', 'roadmap.get-phase', 'roadmap.milestone-scope',
  'roadmap.update-plan-progress', 'roadmap.upgrade', 'roadmap.validate',
  'state.advance-plan', 'state.json', 'state.load', 'state.signal-resume', 'state.update-progress',
  'validate.agents', 'validate.consistency', 'validate.health', 'verification.resolve-file', 'verification.status',
  'verify.artifacts', 'verify.codebase-drift', 'verify.context-drift', 'verify.key-links', 'verify.phase-completeness',
  'verify.plan-structure', 'verify.references', 'verify.schema-drift',
  // #6089: every verb of the five families but `check evaluation-scope` (strict before) and
  // `check prohibition-enforcement` (a real flag).
  'claude-orchestration.detect-backend', 'claude-orchestration.emit-workflow',
  'claude-orchestration.resolve-wave-dispatch',
  'graphify.build', 'graphify.diff', 'graphify.query', 'graphify.status',
  'quick-batch.cleanup-entry', 'quick-batch.complete', 'quick-batch.create', 'quick-batch.effective-concurrency',
  'quick-batch.filter-executed', 'quick-batch.merge-eligible', 'quick-batch.merge-routing', 'quick-batch.parse-args',
  'quick-batch.resume', 'quick-batch.spawn-plan', 'quick-batch.update', 'quick-batch.verification-routing',
  'refactor.accept', 'refactor.decline', 'refactor.evaluate', 'refactor.status',
  'check.api-coverage-verify-pre', 'check.auto-mode', 'check.decision-coverage-plan',
  'check.decision-coverage-verify', 'check.decision-format', 'check.gap-analysis-plan-post', 'check.phase-not-started', 'check.predicate',
  'check.tdd-red-evidence', 'check.tdd-review-checkpoint', 'check.ui-plan-gate', 'check.ui-safety-gate',
  'check.verify-codebase-drift', 'check.verify-command-paths', 'check.verify-context-drift',
  'check.verify-failure-directions', 'check.verify-schema-drift',
]) {
  DECLARED_VERBS[verb] = { ...DECLARED_VERBS[verb], ignoredFlags: JSON_FLAG };
}

/** Lays `value` of each listed verb over its spec; a verb that is not declared is a mistake in the list. */
function declare(entries: ReadonlyArray<readonly [string, Partial<VerbSpec>]>): void {
  for (const [verb, more] of entries) {
    if (!Object.hasOwn(DECLARED_VERBS, verb)) throw new Error(`cli-surface: verb "${verb}" is not declared`);
    DECLARED_VERBS[verb] = { ...DECLARED_VERBS[verb], ...more };
  }
}

const ONE = ['<1>'];
/** A phase, as a word or as `--phase` (#3865). */
const PHASE_NAMED = ['<1>', 'phase'];
const PHASE_OR_DIR = ['phase', 'phase-dir'];
const each = (...names: string[]) => names.map((name) => [name]);

// What each handler refuses to run without (#6053). `requiredFlags` are not repeated here.
const NEEDS: Record<string, string[][]> = {
  'assumption-delta.scan': [ONE],
  'capability.disable': [ONE],
  'capability.enable': [ONE],
  'capability.install': [ONE],
  'capability.remove': [ONE],
  'capability.set': [ONE],
  'capability.trust': [ONE],
  'capability.trust.revoke': [ONE],
  'capability.update': [['<1>', 'all']],
  'check.api-coverage-verify-pre': [ONE],
  'check.evaluation-scope': [['phase', 'phase-dir', 'plan', 'quick']],
  'check.gap-analysis-plan-post': [ONE],
  'check.phase-not-started': [ONE],
  'check.predicate': [['predicate']],
  'check.prohibition-enforcement': [['<1>', 'json']],
  'check.tdd-red-evidence': [ONE],
  'check.tdd-review-checkpoint': [ONE],
  'check.ui-plan-gate': [ONE],
  'check.ui-safety-gate': [ONE],
  'check.verify-command-paths': [['<1>', 'dir']],
  'check.verify-context-drift': [ONE],
  'check.verify-failure-directions': [ONE],
  'check.verify-schema-drift': [ONE],
  // #7879: a verb of one run refuses without `--run`.
  ...Object.fromEntries([
    ...['executor-prompt', 'hook-gate', 'orchestrator-root', 'plan-completion', 'plan-isolation', 'plan-progress',
      'prior-verifications', 'regression-gate', 'safe-resume'].map((word) => `check.${word}`),
    ...['dispatch', 'end', 'get', 'resume-command', 'set', 'test-files', 'wave'].map((word) => `run.${word}`),
  ].map((verb) => [verb, each('run')])),
  // Each of these two also refuses without its own input.
  'run.set': [['run'], ['key'], ['value', 'stdin']],
  'run.test-files': each('run', 'stdin'),
  'claude-orchestration.emit-workflow': each('waves', 'run-id'),
  'claude-orchestration.resolve-wave-dispatch': each('waves', 'run-id'),
  commit: [['<1>', 'amend']],
  'commit-to-subrepo': [ONE, ['files']],
  'config-get': [['<1>', 'all']],
  'config-save-defaults': [ONE],
  'config-set': [['<2>']],
  'config-set-model-profile': [ONE],
  'context-predicates': [['class', 'prefix', 'contains']],
  'estimate-check': each('tokens'),
  'eval.score': each('covered', 'total', 'infra'),
  'extract-messages': [ONE],
  'find-phase': [ONE],
  'frontmatter.get': [ONE],
  'frontmatter.merge': [ONE, ['data']],
  'frontmatter.set': [ONE, ['field'], ['value']],
  'frontmatter.validate': [ONE, ['schema']],
  'gap-analysis': each('phase-dir'),
  'generate-claude-profile': each('analysis'),
  'generate-dev-preferences': each('analysis'),
  'generate-slug': [ONE],
  'graphify.query': [ONE],
  'init.execute-phase': [PHASE_NAMED],
  'init.plan-phase': [PHASE_NAMED],
  'init.remove-workspace': [ONE],
  'init.verify-work': [PHASE_NAMED],
  'intel.extract-exports': [ONE],
  'intel.patch-meta': [ONE],
  'intel.query': [ONE],
  // #7878: a path, or the global --run that names the review of a run.
  'lane-evidence-clear': [['<1>', 'run']],
  'lane-evidence-persist': [['<3>']],
  'lane-evidence-read': [ONE],
  'learnings.delete': [ONE],
  'loop.render-hooks': [ONE],
  'milestone.archive-quick': [ONE],
  'milestone.complete': [ONE, ['confirm', 'dry-run']],
  'milestone.next-step': [ONE],
  'package-legitimacy.check': [ONE],
  'phase-plan-index': [ONE],
  'phase.add': [ONE],
  'phase.add-batch': [['<1>', 'descriptions']],
  'phase.complete': [PHASE_NAMED],
  'phase.insert': [['<2>']],
  'phase.list-plans': [PHASE_NAMED],
  'phase.mvp-mode': [ONE],
  'phase.remove': [ONE],
  'phase.tdd-applicable': [ONE],
  'phase.uat-passed': [ONE],
  'phases.clear': [['confirm']],
  'pr-subrepo': [['repo'], ['branch'], ONE],
  'quick-batch.cleanup-entry': each('worktree-path', 'branch', 'expected-base', 'plan-content'),
  'quick-batch.complete': each('batch', 'quick-id', 'description', 'date', 'commit'),
  'quick-batch.create': each('file'),
  'quick-batch.effective-concurrency': each('jobs', 'task-count', 'capacity'),
  'quick-batch.filter-executed': each('eligible', 'executed'),
  'quick-batch.merge-eligible': each('wave-order', 'ready'),
  'quick-batch.merge-routing': each('kind'),
  'quick-batch.resume': each('batch'),
  'quick-batch.spawn-plan': each('eligible', 'capacity', 'in-flight'),
  'quick-batch.update': [['batch'], ['updates', 'head-revision']],
  'quick-batch.verification-routing': each('status'),
  'quick-tasks-append': [['task', '<1>']],
  'record-dispatch-isolation': each('isolation'),
  'requirements.mark-complete': [ONE],
  'requirements.ready-ids': [ONE],
  'research-store.get': [ONE],
  'research-store.put': [ONE],
  'resolve-execution': [ONE],
  'resolve-granularity': [ONE],
  'resolve-model': [['<1>', 'plan']],
  'review.archive-pass': [PHASE_OR_DIR],
  'review.check-ids': [PHASE_OR_DIR],
  'review.id-seed': [PHASE_OR_DIR],
  'review.open-findings': [PHASE_OR_DIR],
  'roadmap.annotate-dependencies': [ONE],
  'roadmap.update-plan-progress': [ONE],
  'run-with-timeout': [['<2>']],
  'run.start': [ONE],
  scaffold: [ONE],
  'select-revert-commits': [['phase', 'plan']],
  'skills-root': [ONE],
  'state.add-blocker': [['text', 'text-file']],
  'state.add-decision': [['summary', 'summary-file']],
  'state.add-roadmap-evolution': [['note', 'note-file']],
  'state.begin-phase': each('phase'),
  'state.milestone-switch': each('milestone'),
  'state.planned-phase': each('phase'),
  'state.record-metric': each('phase', 'plan', 'duration'),
  'state.record-session': [['stopped-at', 'resume-file']],
  'state.resolve-blocker': each('text'),
  'state.update': [['<2>']],
  'summary-extract': [ONE],
  'task.is-behavior-adding': [['<1>', 'task-content']],
  'task.resolve-content': each('plan', 'task-id'),
  'template.fill': [ONE, ['phase']],
  'template.select': [ONE],
  'todo.complete': [ONE],
  'todo.match-phase': [ONE],
  'uat.classify-coverage': [['summary', 'file']],
  'uat.complete-session': [ONE],
  'uat.render-checkpoint': each('file'),
  // With `--run` the verb reads the phase and the plan index itself (#7879).
  'verification.all-summarized': [['<1>', 'run'], ['plan-index', 'filter-active', 'run']],
  'verification.append-audit': [ONE],
  'verification.fingerprint': [ONE],
  'verification.resolve-file': [ONE],
  'verification.status': [ONE],
  'verify-path-exists': [ONE],
  'verify-summary': [ONE],
  'verify.artifacts': [ONE],
  'verify.commits': [ONE],
  'verify.context-drift': [ONE],
  'verify.key-links': [ONE],
  'verify.phase-completeness': [ONE],
  'verify.plan-structure': [ONE],
  'verify.references': [ONE],
  'verify.schema-drift': [ONE],
  'windows.append': each('kind', 'phase', 'description'),
  'windows.fixed': [ONE],
  'windows.waive': [['<2>']],
  'workstream.complete': [ONE],
  'workstream.create': [ONE],
  'workstream.set': [['<1>', 'clear']],
  'workstream.status': [ONE],
  'worktree.cleanup-wave': each('manifest'),
  'worktree.create': each('manifest', 'agent-id', 'path', 'branch', 'base', 'root'),
  'worktree.record-agent': each('manifest', 'agent-id', 'path', 'branch', 'base'),
  'worktree.worker-complete': each('path', 'exit-code'),
  'worktree.worker-record': each('path', 'pid', 'plan', 'summary-path'),
  'worktree.worker-status': [['path', 'root']],
  'write-profile': each('input'),
};
// #7878: each verb of one existing run takes its values from the global `--run`, and stops without it.
for (const verb of [
  'review.accept', 'review.fix-finish', 'review.fix-loop', 'review.fix-start', 'review.scope', 'review.start',
  'review.structural-findings', 'run.end', 'run.get', 'run.resume-command', 'run.set', 'skills-sync',
]) NEEDS[verb] = [['run']];
// `run set` also stops without a key, and without a value from either source.
NEEDS['run.set'].push(['key'], ['value', 'stdin']);
declare(Object.entries(NEEDS).map(([verb, needs]) => [verb, { needs }] as const));
declare([['check.predicate', { callSiteFlags: ['phase-dir', 'phase-number', 'phase-req-ids'] }]]);

// ─── Path inputs (#7875) ─────────────────────────────────────────────────────
// Each flag and word of a `gsd_run` verb that takes a path is a write target, a path the handler holds,
// or a path that is only read; tests/launcher-registry.test.cjs fails for one that is none of these.

const flagTarget = (kind: WriteKind, base: WriteBase, flag: string): WriteTargetSpec => ({ kind, base, flag });
const wordTarget = (kind: WriteKind, base: WriteBase, word: number): WriteTargetSpec => ({ kind, base, word });
/** A verb that writes a git hook or a runtime settings file, whatever it is called with. */
const NEVER: WriteTargetSpec[] = [{ kind: 'never', base: 'project' }];
/** `capability set` and its siblings resolve a relative folder against either of two folders. */
const CAPABILITY_CONFIG_DIR: WriteTargetSpec[] = (['process', 'cwd'] as const)
  .map((base) => ({ kind: 'config-dir', base, flag: 'config-dir', tilde: true }));
/** A generated instruction file may be any `.md` file of the project, as in one package of a monorepo. */
const INSTRUCTION_OUTPUT = [flagTarget('markdown', 'project', 'output')];

const WRITE_TARGETS: Record<string, WriteTargetSpec[]> = {
  'capability.disable': CAPABILITY_CONFIG_DIR,
  'capability.enable': CAPABILITY_CONFIG_DIR,
  // It names no place, but `gsd_run` refuses a removal that changes a settings file: the empty list
  // lets `gsd_exec` run the verb.
  'capability.remove': [],
  'capability.set': CAPABILITY_CONFIG_DIR,
  'commit-docs-guard.disable': NEVER,
  'commit-docs-guard.enable': NEVER,
  'effort.sync': [{ kind: 'config-dir', base: 'process', flag: 'config-dir', tilde: true }],
  // Each base is the one the handler resolves the same argument against.
  'from-gsd2': [flagTarget('project-root', 'project', 'path')],
  'frontmatter.merge': [wordTarget('scratch', 'cwd', 2)],
  'frontmatter.set': [wordTarget('scratch', 'cwd', 2)],
  'generate-claude-md': INSTRUCTION_OUTPUT,
  'generate-claude-profile': INSTRUCTION_OUTPUT,
  'generate-dev-preferences': [flagTarget('document', 'project', 'output')],
  'intel.patch-meta': [wordTarget('scratch', 'cwd', 2)],
  'prompt-budget': [flagTarget('scratch', 'process', 'output-metadata'), flagTarget('scratch', 'process', 'output-prompt')],
  'restore-custom-files': [flagTarget('config-dir', 'process', 'config-dir')],
  // Without `--run-dir` the handler takes the current folder. `dispatch-step --run` makes its own folder.
  'review-lane.dispatch-step': [{ ...flagTarget('scratch', 'process', 'run-dir'), fallback: '.', madeByRun: true }],
  'review-lane.invoke': [{ ...flagTarget('scratch', 'process', 'run-dir'), fallback: '.' }],
  'worktree.create': [flagTarget('worktree', 'worktree', 'path'), flagTarget('scratch', 'project', 'manifest')],
  'worktree.record-agent': [flagTarget('scratch', 'project', 'manifest')],
  'worktree.set-baseref': NEVER,
  'worktree.worker-complete': [flagTarget('worktree', 'project', 'path')],
  'worktree.worker-record': [flagTarget('worktree', 'project', 'path')],
  'write-profile': [flagTarget('profile', 'project', 'output'), flagTarget('profile', 'project', 'profile-path')],
};

const HANDLER_PATHS: Record<string, string[]> = {
  'audit-open.acknowledge': ['dir', 'file', 'filename'],
  commit: ['files', 'files-removed'],
  'commit-to-subrepo': ['files'],
  'lane-evidence-clear': ['#1'],
  'lane-evidence-read': ['#1'],
  'pr-subrepo': ['repo'],
  'review-scope.append': ['reviews-file'],
  'review.open-findings': ['carried-out'],
  'review.archive-pass': ['phase-dir'],
  'review.disposition': ['phase-dir'],
  'stamp-codebase-map': ['files'],
  'template.fill': ['plan'],
  'todo.complete': ['#2'],
  'uat.complete-session': ['#2'],
  'verification.append-audit': ['#2'],
};

const reviewLane = (more: string[] = []) => ['repo-root', ...more];
const READ_PATHS: Record<string, string[]> = {
  'agent.classify-failure': ['reply-file'],
  'capability.state': ['config-dir'],
  'capability.trust': ['#2'],
  'check.decision-coverage-plan': ['#2', '#3', 'context'],
  'check.decision-coverage-verify': ['#2', '#3'],
  'check.decision-format': ['#2', 'context'],
  'check.evaluation-scope': ['pathspec', 'phase-dir'],
  'check.tdd-red-evidence': ['#2'],
  'check.verify-command-paths': ['#2', 'dir'],
  'claude-orchestration.emit-workflow': ['phase-dir'],
  'claude-orchestration.resolve-wave-dispatch': ['phase-dir'],
  'detect-custom-files': ['config-dir'],
  'dispatch-isolation': ['cwd-target', 'prompt-file'],
  'extract-messages': ['path'],
  'frontmatter.get': ['#2'],
  'frontmatter.validate': ['#2'],
  'gap-analysis': ['phase-dir'],
  'generate-claude-profile': ['analysis'],
  'generate-dev-preferences': ['analysis'],
  'ingest-docs.cycle-check': ['dir'],
  'init.plan-phase': ['ingest', 'prd'],
  'inspect-dispatch-isolation': ['cwd-target', 'prompt-file'],
  'intel.extract-exports': ['#2'],
  'loop.render-hooks': ['config-dir'],
  'milestone.complete': ['release-map'],
  'milestone.release-tags': ['map'],
  'phase.tdd-applicable': ['#2'],
  'profile-sample': ['path'],
  'prompt-budget': [
    'context-file', 'instructions-file', 'plan-file', 'project-file', 'requirements-file', 'research-file', 'roadmap-file',
  ],
  'quick-batch.cleanup-entry': ['worktree-path'],
  'quick-batch.complete': ['directory'],
  'quick-batch.create': ['file'],
  'quick-tasks-append': ['directory'],
  'research-plan': ['input'],
  'review-lane.availability': reviewLane(['run-dir']),
  'review-lane.dispatch-step': reviewLane(),
  'review-lane.explicit-from-argv': reviewLane(['run-dir']),
  'review-lane.flags': reviewLane(['run-dir']),
  'review-lane.invoke': reviewLane(['prompt-file']),
  'review-lane.plan': reviewLane(['run-dir']),
  'review-lane.sections': reviewLane(['run-dir']),
  'review-scope.append': ['block-file', 'phase-dir'],
  'review-scope.carry': ['reviews-file', 'phase-dir'],
  'review-scope.select': ['phase-dir'],
  'review.check-ids': ['phase-dir'],
  'review.id-seed': ['phase-dir'],
  'review.open-findings': ['phase-dir', 'fix-report'],
  'scan-sessions': ['path'],
  'skill-manifest': ['skills-dir'],
  'state.add-blocker': ['text-file'],
  'state.add-decision': ['summary-file', 'rationale-file'],
  'state.add-roadmap-evolution': ['note-file'],
  'state.record-metric': ['files'],
  'state.record-session': ['resume-file'],
  'summary-extract': ['#1'],
  'task.is-behavior-adding': ['#2'],
  'template.select': ['#2'],
  'uat.classify-coverage': ['file'],
  'uat.render-checkpoint': ['file'],
  'update-context': ['config-dir'],
  'verification.fingerprint': ['files'],
  'verification.resolve-file': ['#2'],
  'verification.status': ['#2'],
  'verify-path-exists': ['#1'],
  'verify-summary': ['#1'],
  'verify.artifacts': ['#2'],
  'verify.key-links': ['#2'],
  'verify.plan-structure': ['#2'],
  'verify.references': ['#2'],
  'windows.append': ['file'],
  'write-profile': ['input'],
  'worktree.cleanup-wave': ['manifest'],
  'worktree.create': ['files', 'root'],
  'worktree.record-agent': ['files', 'path'],
  'worktree.worker-record': ['log-file', 'summary-path'],
  'worktree.worker-status': ['path', 'root'],
};
declare(Object.entries(WRITE_TARGETS).map(([verb, writeTargets]) => [verb, { writeTargets }] as const));
declare(Object.entries(HANDLER_PATHS).map(([verb, handlerPaths]) => [verb, { handlerPaths }] as const));
declare(Object.entries(READ_PATHS).map(([verb, readPaths]) => [verb, { readPaths }] as const));

// The verbs whose result depends on the active workstream (#4772): each reads or writes under the planning
// directory or the config that `--ws` selects. A shipped call to one forwards the workstream (R3b).
export const WORKSTREAM_DEPENDENT: readonly string[] = deepFreeze([
  'agent-skills', 'assumption-delta.scan', 'audit-open', 'audit-open.acknowledge', 'audit-uat',
  'capability.disable', 'capability.enable', 'capability.install', 'capability.list', 'capability.set',
  'capability.state', 'capability.update', 'check-commit', 'check.api-coverage-verify-pre', 'check.auto-mode',
  'check.decision-coverage-plan', 'check.decision-coverage-verify', 'check.decision-format',
  'check.evaluation-scope', 'check.gap-analysis-plan-post', 'check.phase-not-started', 'check.sequential-dispatch',
  'check.tdd-review-checkpoint',
  'check.ui-plan-gate',
  'check.ui-safety-gate', 'check.verify-codebase-drift', 'check.verify-command-paths', 'check.verify-context-drift',
  'check.verify-failure-directions', 'check.verify-schema-drift', 'claude-orchestration.detect-backend',
  'claude-orchestration.emit-workflow', 'claude-orchestration.resolve-wave-dispatch', 'commit', 'commit-to-subrepo',
  'config-ensure-section', 'config-get', 'config-new-project', 'config-path', 'config-set',
  'config-set-model-profile', 'dispatch-capacity', 'dispatch-isolation', 'dispatch-should-flatten', 'docs-init',
  'drift-guard.authority', 'drift-guard.phase-status', 'drift-guard.severity', 'effort.sync', 'estimate-calibrate',
  'estimate-calibration', 'estimate-check', 'find-phase', 'gap-analysis', 'generate-claude-md',
  'generate-claude-profile', 'generate-dev-preferences', 'git.base-branch', 'graphify.build', 'graphify.diff',
  'graphify.query', 'graphify.status', 'history-digest', 'init.autonomous', 'init.code-review',
  'init.complete-milestone', 'init.debug', 'init.discuss-phase-assumptions', 'init.docs-update',
  'init.execute-phase', 'init.ingest-docs', 'init.manager', 'init.map-codebase', 'init.milestone-op',
  'init.new-milestone', 'init.new-project', 'init.new-workspace', 'init.onboard', 'init.phase-op',
  'init.plan-phase', 'init.progress', 'init.quick', 'init.quick-batch', 'init.resume', 'init.review', 'init.todos',
  'init.transition', 'init.update', 'init.verify-work', 'inspect-dispatch-isolation', 'intel.api-surface',
  'intel.diff', 'intel.query', 'intel.snapshot', 'intel.status', 'intel.update', 'intel.validate', 'list-seeds',
  'loop.render-hooks', 'migrate-config', 'milestone.archive-quick', 'milestone.complete', 'milestone.next-step',
  'milestone.release-tags', 'phase-plan-index', 'phase.add', 'phase.add-batch', 'phase.complete', 'phase.insert',
  'phase.list-plans', 'phase.mvp-mode', 'phase.next-decimal', 'phase.remove', 'phase.tdd-applicable',
  'phase.uat-passed', 'phases.clear', 'phases.list', 'planning.inspect', 'pr-subrepo', 'progress.bar',
  'quick-batch.complete', 'quick-batch.create', 'quick-batch.resume', 'quick-batch.update', 'quick-tasks-append',
  'quick-tasks-migrate', 'quick-tasks-task-json', 'refactor.accept', 'refactor.decline', 'refactor.evaluate', 'refactor.status',
  'requirements.mark-complete', 'requirements.revert-phase', 'resolve-agent', 'resolve-dispatch-type',
  'resolve-execution', 'resolve-granularity', 'resolve-model', 'review-lane.availability',
  'review-lane.dispatch-step', 'review-lane.explicit-from-argv', 'review-lane.flags', 'review-lane.invoke',
  'review-lane.plan', 'review-lane.sections', 'review.accept', 'review.check-ids', 'review.disposition',
  'review.fix-finish', 'review.fix-loop', 'review.fix-start', 'review.id-seed', 'review.open-findings',
  'review.scope', 'review.start', 'review.structural-findings',
  'roadmap.analyze', 'roadmap.annotate-dependencies', 'roadmap.get-phase', 'roadmap.milestone-scope',
  'roadmap.update-plan-progress', 'roadmap.upgrade', 'roadmap.validate', 'scaffold', 'smart-entry',
  'stamp-codebase-map', 'state-snapshot', 'state.add-blocker', 'state.add-decision', 'state.add-roadmap-evolution',
  'state.advance-plan', 'state.begin-phase', 'state.complete-phase', 'state.get', 'state.json', 'state.load',
  'state.milestone-switch', 'state.patch', 'state.planned-phase', 'state.prune', 'state.rebuild',
  'state.record-metric', 'state.record-session', 'state.resolve-blocker', 'state.session-resume',
  'state.signal-resume', 'state.signal-waiting', 'state.sync', 'state.update', 'state.update-progress',
  'state.validate', 'stats.json', 'teams-status', 'template.fill', 'todo.match-phase', 'todos.close-phase', 'uat.complete-session',
  'uat.render-checkpoint', 'validate.agents', 'validate.consistency', 'validate.context', 'validate.health',
  'verification.all-summarized', 'verification.status', 'verify.codebase-drift', 'verify.context-drift',
  'verify.phase-completeness', 'verify.schema-drift', 'write-profile',
] as string[]);

/** The other verbs: the answer is the same with and without a workstream. */
export const WORKSTREAM_INDEPENDENT: readonly string[] = deepFreeze([
  'agent.classify-failure', 'capability.outdated', 'capability.remove', 'capability.trust', 'capability.trust.list',
  'capability.trust.revoke', 'check.predicate', 'check.prohibition-enforcement', 'check.tdd-red-evidence',
  'classify-confidence', 'commit-docs-guard.disable', 'commit-docs-guard.enable', 'config-save-defaults',
  'context-predicates', 'current-timestamp', 'detect-custom-files', 'eval.score', 'extract-messages', 'from-gsd2',
  'frontmatter.get', 'frontmatter.merge', 'frontmatter.set', 'frontmatter.validate', 'generate-slug',
  'ingest-docs.cycle-check', 'init.list-workspaces', 'init.remove-workspace', 'intel.extract-exports',
  'intel.patch-meta', 'lane-evidence-clear', 'lane-evidence-persist', 'lane-evidence-read', 'learnings.copy',
  'learnings.delete', 'learnings.list', 'learnings.prune', 'learnings.query', 'list-todos',
  'normalize-test-command', 'package-legitimacy.check', 'profile-questionnaire', 'profile-sample',
  'project-context', 'project-instruction-file', 'prompt-budget', 'quick-batch.cleanup-entry',
  'quick-batch.effective-concurrency', 'quick-batch.filter-executed', 'quick-batch.merge-eligible',
  'quick-batch.merge-routing', 'quick-batch.parse-args', 'quick-batch.spawn-plan',
  'quick-batch.verification-routing', 'record-dispatch-isolation', 'requirements.ready-ids', 'research-plan',
  'research-store.get', 'research-store.put', 'resolve-package-manager', 'restore-custom-files',
  // The workstream of a run comes from its argument text and its record (#7877).
  'check.executor-prompt', 'check.hook-gate', 'check.orchestrator-root', 'check.plan-completion',
  'check.plan-isolation', 'check.plan-progress', 'check.prior-verifications', 'check.regression-gate', 'check.safe-resume',
  'run.dispatch', 'run.end', 'run.get', 'run.list', 'run.resume-command', 'run.set', 'run.start', 'run.test-files',
  'run.wave',
  'review-scope.append', 'review-scope.carry', 'review-scope.select', 'review.archive-pass', 'run-with-timeout',
  'runtime-identity', 'scan-sessions', 'select-revert-commits', 'skill-manifest', 'skills-root', 'skills-sync', 'state.sessions',
  'summary-extract', 'task.is-behavior-adding', 'task.resolve-content', 'template.select', 'todo.complete',
  'uat.classify-coverage', 'update-context', 'user-story.validate', 'verification.append-audit',
  'verification.fingerprint', 'verification.resolve-file', 'verify-path-exists', 'verify-summary',
  'verify.artifacts', 'verify.commits', 'verify.key-links', 'verify.plan-structure', 'verify.references',
  'websearch', 'windows.append', 'windows.fixed', 'windows.status', 'windows.waive', 'workstream.complete',
  'workstream.create', 'workstream.get', 'workstream.list', 'workstream.progress', 'workstream.set',
  'workstream.status', 'worktree.base-check', 'worktree.cleanup-wave', 'worktree.create', 'worktree.reap-orphans',
  'worktree.record-agent', 'worktree.set-baseref', 'worktree.worker-complete', 'worktree.worker-record',
  'worktree.worker-status',
] as string[]);

declare(WORKSTREAM_DEPENDENT.map((verb) => [verb, { workstreamScoped: true }] as const));
declare(WORKSTREAM_INDEPENDENT.map((verb) => [verb, { workstreamScoped: false }] as const));

// The verbs that the MCP command tool starts (#7948): they read or change the planning files of the project.
// A new verb goes in one of these two lists; a verb in neither one does not start from MCP.
export const MCP_COMMANDS: readonly string[] = deepFreeze([
  'agent-skills', 'agent.classify-failure', 'assumption-delta.scan', 'audit-open', 'audit-open.acknowledge',
  'audit-uat', 'check-commit', 'check.api-coverage-verify-pre', 'check.auto-mode', 'check.decision-coverage-plan',
  'check.decision-coverage-verify', 'check.decision-format', 'check.evaluation-scope',
  'check.gap-analysis-plan-post', 'check.phase-not-started', 'check.tdd-red-evidence',
  'check.tdd-review-checkpoint', 'check.ui-plan-gate', 'check.ui-safety-gate', 'check.verify-codebase-drift',
  'check.verify-command-paths', 'check.verify-context-drift',
  'check.verify-failure-directions', 'check.verify-schema-drift', 'commit', 'config-ensure-section', 'config-get',
  'config-new-project', 'config-path', 'config-set', 'config-set-model-profile', 'context-predicates',
  'current-timestamp', 'docs-init', 'drift-guard.authority', 'drift-guard.phase-status', 'drift-guard.severity',
  'estimate-calibrate', 'estimate-calibration', 'estimate-check', 'eval.score', 'find-phase', 'from-gsd2',
  'frontmatter.get', 'frontmatter.merge', 'frontmatter.set', 'frontmatter.validate', 'gap-analysis',
  'generate-slug', 'history-digest', 'ingest-docs.cycle-check', 'init.autonomous', 'init.code-review',
  'init.complete-milestone', 'init.debug', 'init.discuss-phase-assumptions', 'init.docs-update',
  'init.execute-phase', 'init.ingest-docs', 'init.manager', 'init.map-codebase', 'init.milestone-op',
  'init.new-milestone', 'init.new-project', 'init.onboard', 'init.phase-op', 'init.plan-phase', 'init.progress',
  'init.quick', 'init.quick-batch', 'init.resume', 'init.review', 'init.todos', 'init.transition',
  'init.verify-work', 'intel.api-surface', 'intel.diff', 'intel.extract-exports', 'intel.patch-meta', 'intel.query',
  'intel.snapshot', 'intel.status', 'intel.update', 'intel.validate', 'list-seeds', 'list-todos',
  'loop.render-hooks', 'migrate-config', 'milestone.archive-quick', 'milestone.complete', 'milestone.next-step',
  'milestone.release-tags', 'phase-plan-index', 'phase.add', 'phase.add-batch', 'phase.complete', 'phase.insert',
  'phase.list-plans', 'phase.mvp-mode', 'phase.next-decimal', 'phase.remove', 'phase.tdd-applicable',
  'phase.uat-passed', 'phases.clear', 'phases.list', 'planning.inspect', 'progress.bar', 'project-context',
  'project-instruction-file', 'prompt-budget', 'quick-batch.complete', 'quick-batch.create',
  'quick-batch.effective-concurrency', 'quick-batch.filter-executed', 'quick-batch.merge-eligible',
  'quick-batch.merge-routing', 'quick-batch.parse-args', 'quick-batch.resume', 'quick-batch.spawn-plan',
  'quick-batch.update', 'quick-batch.verification-routing', 'quick-tasks-append', 'quick-tasks-migrate',
  'refactor.accept', 'refactor.decline', 'refactor.evaluate', 'refactor.status', 'requirements.mark-complete',
  'requirements.ready-ids', 'requirements.revert-phase', 'research-plan', 'resolve-agent', 'resolve-dispatch-type',
  'resolve-execution', 'resolve-granularity', 'resolve-model', 'resolve-package-manager', 'review-scope.append',
  'review-scope.carry', 'review-scope.select', 'review.archive-pass', 'review.check-ids', 'review.id-seed',
  'review.open-findings', 'roadmap.analyze', 'roadmap.annotate-dependencies', 'roadmap.get-phase',
  'roadmap.milestone-scope', 'roadmap.update-plan-progress', 'roadmap.upgrade', 'roadmap.validate',
  'runtime-identity', 'scaffold', 'select-revert-commits', 'smart-entry', 'stamp-codebase-map', 'state-snapshot',
  'state.add-blocker', 'state.add-decision', 'state.add-roadmap-evolution', 'state.advance-plan',
  'state.begin-phase', 'state.complete-phase', 'state.get', 'state.json', 'state.load', 'state.milestone-switch',
  'state.patch', 'state.planned-phase', 'state.prune', 'state.rebuild', 'state.record-metric',
  'state.record-session', 'state.resolve-blocker', 'state.session-resume', 'state.sessions', 'state.signal-resume',
  'state.signal-waiting', 'state.sync', 'state.update', 'state.update-progress', 'state.validate', 'stats.json',
  'summary-extract', 'task.is-behavior-adding', 'teams-status', 'template.fill', 'template.select', 'todo.complete',
  'todo.match-phase', 'uat.classify-coverage', 'uat.complete-session', 'uat.render-checkpoint',
  'user-story.validate', 'validate.agents', 'validate.consistency', 'validate.context', 'validate.health',
  'verification.all-summarized', 'verification.append-audit', 'verification.fingerprint',
  'verification.resolve-file', 'verification.status', 'verify-path-exists', 'verify-summary', 'verify.artifacts',
  'verify.codebase-drift', 'verify.commits', 'verify.context-drift', 'verify.key-links',
  'verify.phase-completeness', 'verify.plan-structure', 'verify.references', 'verify.schema-drift',
  'windows.append', 'windows.fixed', 'windows.status', 'windows.waive', 'workstream.complete', 'workstream.create',
  'workstream.get', 'workstream.list', 'workstream.progress', 'workstream.set', 'workstream.status',
] as string[]);

/**
 * The other verbs: they start a program, install a capability, work on worktrees, or write the files of the user
 * with values of the caller (profile, knowledge and defaults files). `config-new-project`, `config-ensure-section`
 * and `config-set-model-profile` are not here: each one can rename the old key `depth` in the defaults file of the
 * user (`src/config.cts`), and that migration takes no value from the caller. The `run` verbs serve the shell blocks
 * of a workflow: MCP takes no `--run`, and `run list` also reads the run records of other checkouts.
 * `quick-tasks-task-json` serves a shell block of the quick workflow: it reads the task description from standard
 * input, which an MCP call does not give. `dispatch-capacity` and `dispatch-should-flatten` only print a value: they
 * tell a workflow how to start agents, which an MCP client does not do through GSD. The `review` verbs of a code-review
 * run and `skills-sync` take their values from a run record (`--run`, #7878), which MCP does not take.
 *
 * #7879: the `check` gates of an execute-phase run take `--run`; `check.sequential-dispatch` takes none, but it can
 * ask the remote for the default branch, as `git.base-branch` does. `review.disposition` and `todos.close-phase`
 * write and commit files. More access is a decision of the owner.
 */
export const MCP_REFUSED_COMMANDS: readonly string[] = deepFreeze([
  'capability.disable', 'capability.enable', 'capability.install', 'capability.list', 'capability.outdated',
  'capability.remove', 'capability.set', 'capability.state', 'capability.trust', 'capability.trust.list',
  'capability.trust.revoke', 'capability.update', 'check.executor-prompt', 'check.hook-gate',
  'check.orchestrator-root', 'check.plan-completion', 'check.plan-isolation', 'check.plan-progress',
  'check.predicate', 'check.prior-verifications', 'check.prohibition-enforcement', 'check.regression-gate', 'check.safe-resume',
  'check.sequential-dispatch', 'classify-confidence', 'claude-orchestration.detect-backend', 'claude-orchestration.emit-workflow',
  'claude-orchestration.resolve-wave-dispatch', 'commit-docs-guard.disable', 'commit-docs-guard.enable',
  'commit-to-subrepo', 'config-save-defaults', 'detect-custom-files', 'dispatch-capacity', 'dispatch-isolation',
  'dispatch-should-flatten', 'effort.sync', 'extract-messages', 'generate-claude-md', 'generate-claude-profile',
  'generate-dev-preferences', 'git.base-branch', 'graphify.build', 'graphify.diff', 'graphify.query',
  'graphify.status', 'init.list-workspaces', 'init.new-workspace', 'init.remove-workspace', 'init.update',
  'inspect-dispatch-isolation', 'lane-evidence-clear', 'lane-evidence-persist', 'lane-evidence-read',
  'learnings.copy', 'learnings.delete', 'learnings.list', 'learnings.prune', 'learnings.query',
  'normalize-test-command', 'package-legitimacy.check', 'pr-subrepo', 'profile-questionnaire', 'profile-sample',
  'quick-batch.cleanup-entry', 'quick-tasks-task-json', 'record-dispatch-isolation', 'research-store.get',
  'research-store.put',
  'restore-custom-files', 'review-lane.availability', 'review-lane.dispatch-step', 'review-lane.explicit-from-argv',
  'review-lane.flags', 'review-lane.invoke', 'review-lane.plan', 'review-lane.sections', 'review.accept',
  'review.disposition', 'review.fix-finish', 'review.fix-loop', 'review.fix-start', 'review.scope', 'review.start',
  'review.structural-findings', 'run-with-timeout', 'run.dispatch', 'run.end', 'run.get', 'run.list',
  'run.resume-command', 'run.set', 'run.start', 'run.test-files', 'run.wave', 'scan-sessions', 'skill-manifest',
  'skills-root', 'skills-sync', 'task.resolve-content', 'todos.close-phase', 'update-context', 'websearch',
  'worktree.base-check', 'worktree.cleanup-wave', 'worktree.create', 'worktree.reap-orphans',
  'worktree.record-agent', 'worktree.set-baseref', 'worktree.worker-complete', 'worktree.worker-record',
  'worktree.worker-status', 'write-profile',
] as string[]);

// The values of an MCP command that a handler only stores, prints, compares or makes a slug of: never a path it opens
// or joins as written.
const MCP_TEXT: Record<string, string[]> = {
  'agent.classify-failure': ['<1+>'],
  'assumption-delta.scan': ['terms'],
  'audit-open.acknowledge': ['text'],
  commit: ['<1+>'],
  'context-predicates': ['contains'],
  'frontmatter.merge': ['data'],
  'frontmatter.set': ['value'],
  'generate-slug': ['<1>'],
  'init.quick': ['<1+>'],
  'intel.query': ['<1>'],
  'milestone.complete': ['name'],
  'phase.add': ['<1+>'],
  'phase.add-batch': ['<1+>', 'descriptions'],
  'phase.insert': ['<2+>'],
  'quick-batch.complete': ['description', 'directory'],
  'quick-batch.merge-routing': ['detail'],
  'quick-batch.parse-args': ['text', '<1+>'],
  'quick-tasks-append': ['task', 'directory', 'status', '<1>'],
  'refactor.decline': ['reason'],
  scaffold: ['name'],
  'state.add-blocker': ['text'],
  'state.add-decision': ['summary', 'rationale'],
  'state.add-roadmap-evolution': ['note', 'action'],
  'state.begin-phase': ['name'],
  'state.milestone-switch': ['name'],
  'state.patch': ['<1+>'],
  'state.planned-phase': ['name'],
  'state.record-metric': ['duration'],
  'state.record-session': ['stopped-at', 'role'],
  'state.resolve-blocker': ['text'],
  'state.session-resume': ['action', 'role'],
  'state.sessions': ['role'],
  'state.signal-waiting': ['question', 'options'],
  'state.update': ['<2>'],
  'task.is-behavior-adding': ['task-content'],
  'template.fill': ['fields', 'name'],
  'uat.complete-session': ['message'],
  'user-story.validate': ['story'],
  'verification.append-audit': ['heading', 'rows'],
  'windows.append': ['description'],
  'windows.waive': ['<2>'],
  'workstream.create': ['migrate-name', '<1>'],
};

declare(MCP_COMMANDS.map((verb) => [verb, { mcp: true }] as const));
declare(MCP_REFUSED_COMMANDS.map((verb) => [verb, { mcp: false }] as const));
declare(Object.entries(MCP_TEXT).map(([verb, mcpText]) => [verb, { mcpText }] as const));

export const CLI_SURFACE: Readonly<Record<string, VerbSpec>> = deepFreeze(DECLARED_VERBS);

/**
 * `args` without the flags its verb accepts and ignores, dropped after the subcommand (`args[1]`)
 * unless it sits in the value slot of a `valueFlags` member (repeatable ones included); elsewhere the
 * token stays, for the verb to read or refuse. A dropped token in a word slot moves the later words up.
 * The token after a `verbatimFlags` member is its value and opens no value slot of its own, and the
 * words from a bare `--` on are the user's own.
 * The value-slot check does not cover `listFlags`, `multiwordFlags` or `optionalValueFlags`: no
 * verb on the list has one, and a later verb with one must extend it.
 */
export function withoutIgnoredFlags(args: string[]): string[] {
  // `check` reads a dotted gate name as the hyphenated one.
  const sub = args[0] === 'check' ? String(args[1]).replaceAll('.', '-') : args[1];
  const verb = `${args[0]}.${sub}`;
  const spec = Object.hasOwn(CLI_SURFACE, verb) ? CLI_SURFACE[verb] : undefined;
  if (spec?.ignoredFlags === undefined) return args;
  const { ignoredFlags, valueFlags = [], verbatimFlags = [] } = spec;
  const named = (token: string, flags: readonly string[]) => token.startsWith('--') && flags.includes(token.slice(2));
  const kept = args.slice(0, 2);
  let inValueSlot = false;
  for (let i = 2; i < args.length; i++) {
    const token = args[i];
    if (token === '--') return [...kept, ...args.slice(i)];
    if (!inValueSlot && named(token, ignoredFlags)) continue;
    kept.push(token);
    const takesAny = named(token, verbatimFlags) && i + 1 < args.length;
    if (takesAny) kept.push(args[++i]);
    inValueSlot = !takesAny && named(token, valueFlags);
  }
  return kept;
}

/**
 * `args` with a declared two-word alias of a one-word verb replaced by that verb: `verify summary` is
 * `verify-summary` (#7948). `main()` and the MCP command policy read a command through this.
 */
export function canonicalVerbWords(args: string[]): string[] {
  const spoken = `${args[0]} ${args[1]}`;
  const alias = NON_FAMILY_COMMAND_ALIASES.find(
    (entry) => entry.canonical !== `${args[0]}.${args[1]}` && entry.aliases.includes(spoken),
  );
  return alias ? [alias.canonical, ...args.slice(2)] : args;
}

// How `main()` reads the tokens before dispatch. `main()` and the MCP command policy both read them through these
// functions (#7948). The MCP server also reads `--cwd` and `--project-dir` by hand, before the policy
// (`readCallFolder`, `src/mcp-server.cts`): it refuses `--cwd` and checks the planning store of the named folder.

/**
 * The index of the bare `--` from which the verb owns every token (`passthroughAfter`), or -1. The verb is named by
 * the words before it, with `query` and the global flags skipped.
 */
export function ownedPassthroughAt(args: readonly string[]): number {
  const dashes = args.indexOf('--');
  if (dashes === -1) return -1;
  const words: string[] = [];
  for (let i = 0; i < dashes && words.length < 3; i++) {
    if (args[i] === 'query' && words.length === 0) continue;
    if (args[i].startsWith('-')) {
      if (GLOBAL_FLAGS.valueFlags.includes(args[i].slice(2))) i++;
      continue;
    }
    words.push(args[i]);
  }
  const owns = (key: string) => Object.hasOwn(CLI_SURFACE, key) && CLI_SURFACE[key].passthroughAfter === '--';
  return (words.length >= 2 && owns(`${words[0]}.${words[1]}`)) || (words.length >= 1 && owns(words[0])) ? dashes : -1;
}

export interface GlobalValueRead {
  /** The place of the flag and the number of tokens that it takes. */
  at: number;
  count: number;
  /** `null` when the flag has no value. */
  value: string | null;
}

/**
 * The global value flag `flag` in `args`, or `null` when it is not there. The `=` form is read only for a flag of
 * `GLOBAL_FLAGS.eqFlags`, and wins over the two-word form; `--default` keeps an explicit empty value (the workflow
 * form `--default ""`), but a missing or `--`-led value reads as `null` like every other valued global flag (#5933).
 */
export function readGlobalValue(args: readonly string[], flag: string): GlobalValueRead | null {
  const prefix = `--${flag}=`;
  const eqAt = GLOBAL_FLAGS.eqFlags.includes(flag) ? args.findIndex((arg) => arg.startsWith(prefix)) : -1;
  if (eqAt !== -1) return { at: eqAt, count: 1, value: args[eqAt].slice(prefix.length).trim() || null };
  // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: the reader of the global flags, for main() and the MCP command policy, before the verb is known
  const at = args.indexOf(`--${flag}`);
  if (at === -1) return null;
  const next = args[at + 1];
  if (flag === 'default') return { at, count: 2, value: next === undefined || next.startsWith('--') ? null : next };
  return { at, count: 2, value: !next || next.startsWith('--') ? null : next };
}

/** `args` with a dotted first word as two words: `state.update` is `state update` (#3243). */
export function splitDottedCommand(args: string[]): string[] {
  const command = args[0];
  const dotAt = typeof command === 'string' ? command.indexOf('.') : -1;
  if (dotAt <= 0 || dotAt === command.length - 1) return args;
  return [command.slice(0, dotAt), command.slice(dotAt + 1), ...args.slice(1)];
}

/** Canonicals a router refuses on purpose: not dispatchable, so in neither `verbUniverse()` nor `CLI_SURFACE`. */
export const REFUSED_VERBS: readonly string[] = deepFreeze(['phase.scaffold', 'phases.archive'] as string[]);

export function specFor(verb: string): VerbSpec {
  const spec = Object.prototype.hasOwnProperty.call(CLI_SURFACE, verb) ? CLI_SURFACE[verb] : undefined;
  if (spec === undefined) {
    throw new Error(
      `cli-surface: verb "${verb}" has no declared flag spec. Declare it in src/cli-surface.cts ` +
        '(CLI_SURFACE) before reading it through specFor().',
    );
  }
  return spec;
}

/** True when `verb` is declared, or a declared key is one of its sub-verbs (`verb.<sub>`). */
export function isCovered(verb: string): boolean {
  const prefix = `${verb}.`;
  const keys = Object.keys(CLI_SURFACE);
  return keys.some((k) => k === verb || k.startsWith(prefix));
}

/**
 * The dispatchable verb universe: gsd-tools `HOST_COMMAND_ROUTERS` keys, the
 * capability-registry `commandFamilies` keys, and the command-aliases
 * canonicals. `gsd-tools.cjs` is required lazily, from the compiled location
 * (`gsd-core/bin/lib/`), because it is the CLI entry module.
 */
export function verbUniverse(): string[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const gsdTools = require('../gsd-tools.cjs') as { hostCommandNames: () => string[] };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const capabilityRegistry = require('./capability-registry.cjs') as { commandFamilies: Record<string, unknown> };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const aliases = require('./command-aliases.cjs') as Record<string, unknown>;
  // main() runs run-with-timeout itself, before the host table (#6090).
  const universe = new Set<string>([...gsdTools.hostCommandNames(), 'run-with-timeout']);
  for (const family of Object.keys(capabilityRegistry.commandFamilies)) universe.add(family);
  for (const [name, list] of Object.entries(aliases)) {
    if (!name.endsWith('_COMMAND_ALIASES') || !Array.isArray(list)) continue;
    for (const entry of list as Array<{ canonical?: unknown }>) {
      if (typeof entry.canonical === 'string') universe.add(entry.canonical);
    }
  }
  return [...universe].filter((verb) => !REFUSED_VERBS.includes(verb)).sort();
}

/**
 * A declared verb's flags and its positional words from `args[from..]` (`from`
 * 2 skips the family and subcommand tokens). A rejected call goes to `fail`.
 */
export function readVerbArgs(
  args: string[],
  verb: string,
  fail: Parameters<typeof projection.parseNamedArgsOrExit>[2],
  from = 2,
): { flags: projection.ParsedNamedArgs; words: string[] } {
  const spec = specFor(verb);
  const flags = projection.parseNamedArgsOrExit(args, spec, fail);
  return { flags, words: projection.positionalWords(args, spec, from) };
}

/** A refusal of `readVerbArgs`, held for a handler that words it in its own family's way. */
class VerbRefusal extends Error {}

/**
 * The flags of a library handler, which receives the argv after the verb tokens and answers a refusal
 * itself (the `worktree` family exits 2 and writes through its injected stream).
 */
export function readHandlerFlags(args: string[], verb: string): { flags: projection.ParsedNamedArgs } | { refusal: string } {
  try {
    return readVerbArgs([...verb.split('.'), ...args], verb, (message) => { throw new VerbRefusal(message); });
  } catch (err) {
    if (err instanceof VerbRefusal) return { refusal: err.message };
    throw err;
  }
}

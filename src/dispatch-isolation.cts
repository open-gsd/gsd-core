/**
 * dispatch-isolation.cts — the single owner of the dispatch-isolation vocabulary
 * (#4561): ADR-1239's closed three-member set (#2584) for how a host isolates
 * concurrent same-wave executors. `harness-worktree`: the host's harness creates
 * and binds a worktree per executor. `orchestrator-worktree`: GSD creates the
 * worktree and process-spawns the executor into it. `none`: no primitive;
 * same-wave plans run inline, sequentially.
 *
 * Until #4561 the set and its "who creates the worktree" subset were hand-written
 * at eight sites with nothing asserting they agreed. Every other JavaScript site now
 * consumes this module, and the `.cts` types derive from the tuple, except
 * `hooks/lib/isolation-sentinel.js`, which must load where `gsd-core/bin/lib/` is
 * absent; it and the workflow-shell validity lists are pinned copies (ADR-4630
 * Decision 3). Pure: no I/O, no config, nothing to throw.
 */

/**
 * The closed vocabulary, in ADR-1239's declaration order. `as const` makes it
 * the source the `DispatchIsolation` type is derived from.
 */
export const DISPATCH_ISOLATION_MODES = Object.freeze(['harness-worktree', 'orchestrator-worktree', 'none'] as const);

export type DispatchIsolation = (typeof DISPATCH_ISOLATION_MODES)[number];

/**
 * Set view for membership tests over untrusted strings (CLI arguments, a
 * sentinel payload read back from disk, a registry descriptor).
 */
export const DISPATCH_ISOLATION_VOCABULARY: ReadonlySet<string> = new Set<string>(DISPATCH_ISOLATION_MODES);

/**
 * The worktree-CREATING members — everything but `none`, which creates no
 * worktree and never reaches a base-check. Defined by exclusion from the
 * tuple above, not as a second list, so a fourth worktree-creating mode is a
 * member here the moment it is a member there.
 */
export type BaseCheckIsolationMode = Exclude<DispatchIsolation, 'none'>;

export const BASE_CHECK_ISOLATION_MODES: readonly BaseCheckIsolationMode[] = Object.freeze(
  DISPATCH_ISOLATION_MODES.filter((mode): mode is BaseCheckIsolationMode => mode !== 'none'),
);

export const BASE_CHECK_ISOLATION_VOCABULARY: ReadonlySet<string> = new Set<string>(BASE_CHECK_ISOLATION_MODES);

/** Type guard: is `value` a member of the dispatch-isolation vocabulary? */
export function isDispatchIsolation(value: unknown): value is DispatchIsolation {
  return typeof value === 'string' && DISPATCH_ISOLATION_VOCABULARY.has(value);
}

/** Type guard: is `value` a worktree-creating member (a mode the #683 base-check applies to)? */
export function isBaseCheckIsolationMode(value: unknown): value is BaseCheckIsolationMode {
  return typeof value === 'string' && BASE_CHECK_ISOLATION_VOCABULARY.has(value);
}

/**
 * The decision time a dispatch site passes back with `--renew-held <ms>`
 * (#4904): the `decidedAt` its held answer reported, in epoch milliseconds.
 * Only 1 to 16 decimal digits whose value is a safe integer parse; leading
 * zeros read as decimal. Anything else is null, and the re-record is then a
 * fresh decision.
 */
export function parseRenewHeldMs(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return null;
  const ms = Number(value);
  return Number.isSafeInteger(ms) ? ms : null;
}

// ─── The dispatch gate (`check dispatch-gate`, #7888) ─────────────────────────

/** What the resolver answered for one query. */
export interface ResolvedDispatch {
  isolation: string;
  /** An earlier step recorded a degrade to `none` that still applies. */
  held: boolean;
  decidedAt: number | null;
}

/** The `worktree.base-check` answer the gate reads. */
export interface GateBaseCheck {
  shouldDegrade: boolean;
  reason: string;
  message: string | null;
}

export interface DispatchGateInput {
  /** The site dispatches through the host's own subagent tool. */
  singleAgent: boolean;
  /** Files that a commit before the dispatch would take. */
  commitPaths: string[];
  /** Ask only whether this host can dispatch at all, before any agent runs: no record and no base check (#7888). */
  hostOnly?: boolean;
}

/** Every read and write of the gate. A function that throws is unreadable evidence, and the gate blocks. */
export interface DispatchGateDeps {
  /** Why the project configuration cannot be read, or null. */
  configError: () => string | null;
  optedOut: () => boolean;
  commitDocs: () => boolean;
  runtime: () => string;
  /** The plain query: it reports a held degrade. */
  resolve: () => ResolvedDispatch;
  /** Write the decision the isolation guards read. Returns the failure text, or null. */
  record: (isolation: DispatchIsolation, renewHeld: number | null) => string | null;
  harnessFlag: () => string | null;
  baseCheck: (mode: DispatchIsolation) => GateBaseCheck;
  /** True when a commit of `paths` has something to commit. */
  pendingFiles: (paths: string[]) => boolean;
  /** True when `worktree.baseRef` is already "head". */
  baseRefIsHead: () => boolean;
}

/** Why a gate blocks. */
export type GateBlockReason = 'no_isolation_primitive' | 'isolation_unreadable' | 'record_not_written';

export interface DispatchGateVerdict {
  isolation: DispatchIsolation;
  use_worktrees: boolean;
  harness_flag: string | null;
  block: boolean;
  reason: string | null;
  messages: string[];
}

/** The two base-check reasons that hold only while HEAD does not move (#6687). */
const FORK_HOLDS_AT_HEAD: ReadonlySet<string> = new Set(['head-matches-fork', 'fork-from-head-observed']);

/**
 * The order of `references/dispatch-isolation-gate.md`, in one call: the plain query, the held degrade, the project
 * opt-out, the host without a primitive, the single-agent site, the harness flag, then the base divergence and the
 * commit before the dispatch. The last recorded decision is the one the verdict names.
 */
export function decideDispatchGate(input: DispatchGateInput, deps: DispatchGateDeps): DispatchGateVerdict {
  const messages: string[] = [];
  const blocked = (reason: GateBlockReason, message: string): DispatchGateVerdict => {
    messages.push(message);
    return { isolation: 'none', use_worktrees: false, harness_flag: null, block: true, reason, messages };
  };
  let isolation: DispatchIsolation = 'none';
  const sequential = (reason: string): DispatchGateVerdict => ({
    isolation: 'none', use_worktrees: false, harness_flag: null, block: false, reason, messages,
  });
  /** Record the decision, then answer it. A decision the guards cannot read does not pass (#7876). */
  const recorded = (verdict: () => DispatchGateVerdict, renewHeld: number | null = null): DispatchGateVerdict => {
    const failure = input.hostOnly ? null : deps.record(isolation, renewHeld);
    return failure === null
      ? verdict()
      : blocked('record_not_written', `The isolation record .gsd/dispatch-isolation-sentinel.json was not written (${failure}).`);
  };

  try {
    const configError = deps.configError();
    if (configError !== null) return blocked('isolation_unreadable', configError);
    const optedOut = deps.optedOut();
    let resolved: ResolvedDispatch | null = null;
    let unresolved = '';
    let runtime = 'unknown';
    try {
      runtime = deps.runtime();
      resolved = deps.resolve();
      if (!isDispatchIsolation(resolved.isolation)) {
        unresolved = `the answer '${String(resolved.isolation)}' is not an isolation mode`;
        resolved = null;
      }
    } catch (error) {
      unresolved = (error as Error).message;
    }
    const held = resolved !== null && resolved.isolation === 'none' && resolved.held;
    isolation = optedOut || resolved === null ? 'none' : (resolved.isolation as DispatchIsolation);

    if (held) {
      messages.push('Dispatch isolation is held at none: an earlier step of this run degraded to sequential dispatch within the last 10 minutes. Running sequentially on the main working tree.');
      return recorded(() => sequential('held'), resolved!.decidedAt);
    }
    if (optedOut) return recorded(() => sequential('workflow.use_worktrees is false'));
    if (resolved === null) {
      return blocked('isolation_unreadable', `Could not resolve this runtime's executor-isolation capability (${unresolved}), so GSD cannot tell whether isolation is available. Re-run once the query answers, or set workflow.use_worktrees=false to run sequentially on purpose.`);
    }
    if (isolation === 'none') {
      return blocked('no_isolation_primitive', `Runtime '${runtime}' declares no executor-isolation primitive (dispatch.isolation=none), so agents would run unisolated against the main checkout. Set workflow.use_worktrees=false.`);
    }
    if (input.singleAgent && isolation === 'orchestrator-worktree') {
      messages.push(`Runtime '${runtime}' declares dispatch.isolation=orchestrator-worktree, which requires GSD-driven process spawning. This dispatch site uses the host subagent tool, so it is running sequentially on the main working tree instead.`);
      isolation = 'none';
      return recorded(() => sequential('single-agent site'));
    }
    let harnessFlag: string | null = null;
    if (isolation === 'harness-worktree') {
      harnessFlag = deps.harnessFlag();
      if (!harnessFlag) {
        return blocked('no_isolation_primitive', 'Runtime declares dispatch.isolation=harness-worktree but no harnessIsolationFlag, so an agent would believe it is isolated. Set workflow.use_worktrees=false.');
      }
    }

    const dispatched = (): DispatchGateVerdict => ({ isolation, use_worktrees: true, harness_flag: harnessFlag, block: false, reason: null, messages });
    if (input.hostOnly) return dispatched();

    // Advice to set worktree.baseRef to "head" is left out when it already is.
    const advised = (message: string | null, fallback: string): string =>
      message && !(message.includes('worktree.baseRef') && deps.baseRefIsHead()) ? message : fallback;
    const base = deps.baseCheck(isolation);
    if (base.shouldDegrade) {
      messages.push(advised(base.message, `The worktree fork base does not match HEAD (${base.reason}). Running sequentially on the main working tree.`));
      isolation = 'none';
      return recorded(() => sequential(base.reason));
    }
    // #6687: the commit would move HEAD past the fork base that the two reasons above depend on.
    if (isolation === 'harness-worktree' && input.commitPaths.length > 0 && FORK_HOLDS_AT_HEAD.has(base.reason)
      && deps.commitDocs() && deps.pendingFiles(input.commitPaths)) {
      const moved = 'The commit before the dispatch would move HEAD past the worktree fork base; running sequentially on the main working tree.';
      messages.push(advised(`${moved} Set worktree.baseRef: "head" to keep worktree dispatch.`, moved));
      isolation = 'none';
      return recorded(() => sequential('commit-before-dispatch'));
    }

    return recorded(dispatched);
  } catch (error) {
    return blocked('isolation_unreadable', `The dispatch gate could not read its input: ${(error as Error).message}`);
  }
}

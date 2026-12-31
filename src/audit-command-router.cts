'use strict';
/**
 * Audit command routers — CLI dispatchers for `gsd-tools audit-uat` and
 * `gsd-tools audit-open`.
 *
 * ADR-959 (phase 4d-impl-3): audit command family cutover.
 * Extracted from the hardcoded `case 'audit-uat':` and `case 'audit-open':`
 * arms in gsd-tools.cjs.  Behaviour is preserved byte-for-behaviour from the
 * prior inline cases; the dispatch path now flows:
 *   default → dispatchCapabilityCommand →
 *   require(audit-command-router.cjs) → routeAuditUat | routeAuditOpen.
 *
 * Router signatures: { args, cwd, raw, error } — identical to the existing
 * host routers.  No new handler/arg convention; the capability registry
 * discovers these routers by name.
 *
 * Test seam: pass `_uat` / `_audit` / `_core` in the options object to inject
 * recording mocks instead of the real modules.  The `_`-prefix follows the
 * repo's established seam convention (see graphify-command-router.cts).
 * Production callers omit them.
 *
 * Lazy requires: uat.cjs and audit.cjs are required INSIDE each route function
 * so the unneeded module is never loaded (preserves equivalence with the old
 * inline case arms which each required only their own module).
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
// Phase 2 (#1646): route through the Hub per ADR-959 §III(B) line 75.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');

const { routeHubCommandFamily } = cjsCommandRouterAdapter;
import { readVerbArgs, specFor } from './cli-surface.cjs';
import { positionalWords } from './command-arg-projection.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

interface UatModule {
  cmdAuditUat(ctx: unknown, raw: boolean): void;
}

interface AuditModule {
  auditOpenArtifacts(ctx: unknown): unknown;
  formatAuditReport(result: unknown): string;
  /**
   * CLI writer for the #3458 follow-up suppression seam — `audit-open
   * acknowledge`. Parses its OWN flags out of `args` (mirroring how `run`
   * above already owns `--json` parsing for this family) rather than
   * widening the Hub handler signature, since this is the only subcommand
   * that needs them.
   */
  cmdAuditAcknowledge(ctx: unknown, args: string[], raw: boolean): void;
}

interface CoreModule {
  output(value: unknown, raw: boolean, rawValue?: string): void;
}

interface RouteAuditUatOptions {
  args: string[];
  cwd: string;
  raw: boolean;
  error: (message: string, reason?: string) => void;
  /** The resolved ProjectContext (ADR-4908); `unknown` here because lint forbids importing project-context in a router, and the verb checks it. */
  ctx?: unknown;
  /** Test seam: inject a mock uat module. Defaults to the real module. */
  _uat?: UatModule;
}

interface RouteAuditOpenOptions {
  args: string[];
  cwd: string;
  raw: boolean;
  error: (message: string, reason?: string) => void;
  /** Test seam: inject a mock audit module. Defaults to the real module. */
  _audit?: AuditModule;
  /** Test seam: inject a mock core module to capture output calls. Defaults to the real module. */
  _core?: CoreModule;
  /** The resolved ProjectContext (ADR-4908); `unknown` here because lint forbids importing project-context in a router, and the verb checks it. */
  ctx?: unknown;
}

/**
 * A file system error message holds the raw path, so it is escaped before it
 * can reach the terminal (#7419).
 */
function withEscapedPathErrors(run: () => void): void {
  try {
    run();
  } catch (err) {
    if (err instanceof Error && typeof (err as NodeJS.ErrnoException).path === 'string') {
      err.message = io.formatDiagnosticToken(err.message);
    }
    throw err;
  }
}

// ─── routeAuditUat ────────────────────────────────────────────────────────────

function routeAuditUat({ args, cwd, raw, error, ctx, _uat }: RouteAuditUatOptions): void {
  // The verb takes no flag; its one word is the subcommand, so the Hub still names an unknown one.
  readVerbArgs(args, 'audit-uat', error, 1);
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment
  const u: UatModule = _uat ?? require('./uat.cjs');

  // Phase 2 (#1646): routes through the Hub for uniform observability and
  // HandlerFailure taxonomy. audit-uat has no subcommands — a synthetic 'run'
  // defaultSubcommand gives the Hub a single-handler manifest. The dispatch is
  // trivial but the observability seam (DispatchEvent, GSD_AUDIT=1 trace) is
  // now consistent with graphify/intel/host routers.
  routeHubCommandFamily({
    family: 'audit-uat',
    args,
    subcommands: ['run'],
    defaultSubcommand: 'run',
    handlers: {
      run: () => withEscapedPathErrors(() => u.cmdAuditUat(ctx, raw)),
    },
    unknownMessage: (subcommand: string) =>
      `Unknown audit-uat subcommand: "${io.printableArg(subcommand)}". audit-uat takes no subcommands.`,
    error,
    cwd,
    raw,
  });
}

// ─── routeAuditOpen ──────────────────────────────────────────────────────────

function routeAuditOpen({ args, cwd, raw, error, _audit, _core, ctx }: RouteAuditOpenOptions): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment
  const a: AuditModule = _audit ?? require('./audit.cjs');
  const c: CoreModule = _core ?? io;

  // Phase 2 (#1646): routes through the Hub for uniform observability.
  // A flag is not a subcommand, so the Hub sees the words only and each verb reads its own flags from the
  // whole argv. `run` then branches on --json for the two output shapes (JSON object vs formatted report).
  const words = positionalWords(args, specFor('audit-open.acknowledge'), 1);
  // An undeclared flag is named before an unknown subcommand: its value may be the word the Hub would see.
  if (words[0] !== 'acknowledge') readVerbArgs(args, 'audit-open', error, 1);
  // #7891: the audit record holds every typed word except the subcommand word. Its place is where the
  // first positional word ends a prefix of argv, so a flag value of the same spelling stays.
  const subcommandAt = args.findIndex(
    (_, i) => i >= 1 && positionalWords(args.slice(0, i + 1), specFor('audit-open.acknowledge'), 1).length > 0,
  );

  routeHubCommandFamily({
    family: 'audit-open',
    args: ['audit-open', ...words],
    recordedArgs: args.filter((_, i) => i >= 1 && i !== subcommandAt),
    subcommands: ['run', 'acknowledge'],
    defaultSubcommand: 'run',
    handlers: {
      run: () => {
        const { flags } = readVerbArgs(args, 'audit-open', error, 1);
        const result = a.auditOpenArtifacts(ctx);
        if (flags['json'] === true) {
          // io.output JSON-stringifies its first arg; pass the object directly.
          c.output(result, raw);
        } else {
          // Human-readable report must bypass JSON encoding — use the rawValue
          // form (third arg) which io.output emits verbatim.
          c.output(null, true, a.formatAuditReport(result));
        }
      },
      // #3458 follow-up (design point A4): `audit-open acknowledge --category
      // ... --milestone ...` writes/refreshes an `audit_acknowledged`
      // suppression marker, reading the whole argv through its spec.
      acknowledge: () => withEscapedPathErrors(() => a.cmdAuditAcknowledge(ctx, args, raw)),
    },
    unknownMessage: (subcommand: string) =>
      `Unknown audit-open subcommand: "${io.printableArg(subcommand)}". Available: run (default, use --json for JSON output), acknowledge.`,
    error,
    cwd,
    raw,
  });
}

export = {
  routeAuditUat,
  routeAuditOpen,
};

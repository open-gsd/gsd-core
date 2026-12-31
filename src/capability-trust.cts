/**
 * Capability trust gate — ADR-1244 Phase 4 (Decision D5 + the compatibility half of D6), extended
 * by ADR-2782 Phase 3 (#2796) with a FOURTH executable-surface class (the reviewer lane), and by
 * ADR-2363 Phase 1 (#3248) with a FIFTH, NON-executable class: the instruction surface. #7971
 * added two more executable classes: the gate command (a `check.predicate` of a kind that runs a
 * command) and the task content resolver.
 *
 * PURE module. It computes *what* a capability would do and *whether* policy allows it; it
 * never mutates the filesystem and never performs I/O beyond reading staged files to confirm
 * declared executable artifacts exist. The actual consent decision (yes/no) is passed in by the
 * caller — GSD has no interactive-prompt layer in lib (the runtime/CLI edge owns that), so the
 * gate stays testable and side-effect-free. See docs/explanation/capability-trust-model.md.
 *
 * LEAF MODULE — imports ONLY: node:fs, node:path, ./semver-compare.cjs,
 * ./gate-predicate-evaluator.cjs (the owner of the list of command predicate kinds),
 * ./review-lane-invocation.cjs (the owner of the request URL of a reviewer lane) and
 * ./capability-validator.cjs (the owner of the field names of a reviewer lane).
 *
 * ADR-2782 D5 (#2796): a `reviewer` lane is piped the plan text, requirements, research findings
 * and CONTEXT.md decisions, then its output is read back into REVIEWS.md — making it an executable
 * surface exactly like a hook, command module, or MCP server, and it is disclosed and consent-bound
 * the same way. `disclosureSignature` appends the lane element to its output ONLY when at least one
 * lane is declared (D4.5) — a lane-free manifest's signature stays byte-identical to before this
 * class existed, so no already-consented capability re-prompts on upgrade. The RESOLVED host (as
 * opposed to the declared `hostConfigKey`) is disclosed to a human but deliberately EXCLUDED from
 * the signature — the loader has no config resolver and must compute the same signature as the
 * lifecycle (constraint 2, `.gsd/phase/chore-2796-reviewer-trust-disclosure/40-design.md`).
 *
 * ADR-2363 D5 (#3248): a capability's declared `skills` are INSTRUCTION surfaces — their bodies are
 * copied verbatim into the user's agent instruction context, so their reach is bounded only by what
 * the agent will do when told. They are disclosed BY NAME and never content-scanned (D2 —
 * Kerckhoffs: a shipped rule set is readable by the adversary who installs it). Unlike the
 * executable classes they never set `hasExecutable` (D3) and never enter `disclosureSignature` (D4):
 * folding them in would perturb the stored signature of every already-consented skill-bearing
 * capability and fire a spurious re-consent on its next upgrade — the harm ADR-2782 D4 rule 5
 * already forbids. Any future signature binding arrives as a versioned v2, never an in-place
 * re-encoding of v1. ADR-2363 D3's class table names "skills, agents", but third-party `agents[]`
 * are deliberately EXCLUDED here: `stageAgentsForRuntimeWithConverter` (`src/install-profiles.cts`)
 * takes only a source directory, with no registry-aware third-party staging path the way
 * `readInstalledCapabilitySkill` gives skills — so a declared agent is never actually staged into
 * the instruction context, and disclosing it would name a surface that does not exist. Agents stay
 * unimplemented pending a maintainer decision.
 *
 * Exports:
 *   RESERVED_NAMESPACES               — id prefixes third parties may not claim
 *   discloseExecutableSurfaces(...)   — enumerate the executable classes + instruction surfaces
 *   collectReviewerLaneSurfaces(...)  — the reviewer-lane collector, independently testable
 *   collectGateCommandSurfaces(...)   — the gate-command collector
 *   collectTaskResolverSurfaces(...)  — the task-content-resolver collector
 *   collectInstructionSurfaces(...)   — the instruction-surface collector, independently testable
 *   checkReservedNamespace(id)        — is this id in a reserved namespace?
 *   evaluateSourceAllowed(parsed,...) — strictKnownRegistries enforcement
 *   checkEngines(manifest, host)      — engines.gsd hard gate + compatVersions downgrade
 *   evaluateInstallTrust(args)        — compose: source + namespace + engines + disclosure
 *   executableSetChanged(old, new)    — did the executable surface set change between versions?
 *   summarizeDisclosure(disclosure)   — human-readable consent-prompt lines
 *   summarizeInstructionSurfaces(d)   — the instruction-surface section of the consent summary
 *   UNRESOLVED_HOST_MARKER            — the non-blank marker for an unresolved openai-http host
 *   EGRESS_PAYLOAD_CLASSES            — the named data classes every reviewer lane receives
 */

import fs from 'node:fs';
import path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const semverMod = require('./semver-compare.cjs') as {
  semverSatisfies: (version: string, range: string) => boolean;
  isSemverNewer: (a: string, b: string) => boolean;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7971
const predicateMod = require('./gate-predicate-evaluator.cjs') as {
  COMMAND_KINDS: ReadonlyArray<string>;
  COMMAND_MAX_LENGTH: number;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7971
const laneMod = require('./review-lane-invocation.cjs') as typeof import('./review-lane-invocation.cjs');

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7971
const validatorMod = require('./capability-validator.cjs') as {
  KNOWN_REVIEWER_FIELDS: ReadonlySet<string>;
  KNOWN_PROBE_FIELDS: ReadonlySet<string>;
  HTTP_ONLY_INVOKE_FIELDS: ReadonlyArray<string>;
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Id prefixes reserved for first-party / vendor capabilities. A third-party capability whose
 * id begins with any of these is rejected at install so it cannot impersonate a first-party
 * one. Match is case-insensitive on the normalized id.
 */
const RESERVED_NAMESPACES = ['gsd-', 'gsd-core-', 'anthropic-'];

/**
 * ADR-2782 D5's gating requirement (#2796): every reviewer lane is piped the plan text,
 * requirements, research findings and CONTEXT.md decisions. Named explicitly here so disclosure
 * says exactly this — never the unhelpful "sends data to the tool" (design section B5).
 */
const EGRESS_PAYLOAD_CLASSES = ['plan text', 'requirements', 'research findings', 'CONTEXT.md decisions'];

/**
 * B3 (#2796 matrix): `resolvedHost` must never be a blank string — a blank reads as "no
 * destination" rather than "not resolved". This marker is disclosed for an `openai-http` lane
 * when no resolver was supplied to `collectReviewerLaneSurfaces`, or the supplied resolver could
 * not resolve the declared `hostConfigKey`. Deliberately NOT part of `disclosureSignature`'s input
 * (see the lane signature line) — only the human-facing surface carries it.
 */
const UNRESOLVED_HOST_MARKER = '(unresolved — GSD has no configured value to show)';

/**
 * Loopback hostnames recognized LITERALLY, never by substring (an evil host must not spoof this,
 * e.g. `notlocalhost.example`). D5: localhost is not "safe by default" — it is disclosed and
 * FLAGGED, never omitted (matrix B4).
 */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CapabilityManifest {
  id?: unknown;
  version?: unknown;
  engines?: unknown;
  compatVersions?: unknown;
  hooks?: unknown;
  commands?: unknown;
  mcpServers?: unknown;
  /** ADR-2782 (#2796): a single reviewer-lane body — never an array (Phase 2's own validator rejects that shape). */
  reviewer?: unknown;
  [k: string]: unknown;
}

interface HookSurface {
  event: string;
  script: string;
}

interface CommandModuleSurface {
  family: string;
  module: string;
  /**
   * TRUST2-3 (#1459): the exported function the host invokes from the module — WHICH code runs. A
   * version that keeps family+module but retargets `router` to a different exported function changes
   * what executes, so it is part of the disclosed + consent-bound surface. Empty when undeclared.
   */
  router: string;
}

interface McpServerSurface {
  name: string;
  /**
   * The transport TYPE: 'stdio' (spawns command/argv), 'http', or 'sse' (connects to a URL). TRUST2-2
   * (#1459): a non-stdio server was previously invisible to the disclosure/signature — its url/headers
   * could be swapped with no re-consent. Empty when undeclared (the host default is stdio).
   */
  transport: string;
  /** The command the server spawns (the actual executable — disclosed for honest consent). stdio only. */
  command: string;
  /**
   * Arguments passed to the command. TRUST2-4 (#1459): this is a stringified view for the human
   * summary; the consent SIGNATURE encodes the RAW args array (incl non-string members) via
   * `rawArgs` so a non-string arg change still forces re-consent (the host receives the raw args).
   */
  argv: string[];
  /**
   * The RAW args array as declared (may contain non-strings). Folded — stable-encoded — into the
   * signature so a change to ANY member (incl a number/object/bool the host would still pass) forces
   * re-consent (TRUST2-4). Empty array when none declared.
   */
  rawArgs: unknown[];
  /**
   * The URL an http/sse server connects to — TRUST2-2: WHERE the server talks to. A url change is a
   * different remote endpoint and must force re-consent. Empty when undeclared (stdio servers).
   */
  url: string;
  /**
   * The HTTP headers an http/sse server is given (string→string, stable-sorted) — TRUST2-2: headers
   * carry auth/behavior and a change must force re-consent. Header VALUES are redacted in the human
   * summary but INCLUDED in the signature. Empty object when none.
   */
  headers: Record<string, string>;
  /**
   * Environment variables (string→string only) the server is spawned with — disclosed because
   * env can change WHAT a command does (e.g. NODE_OPTIONS=--require /tmp/evil.js) without touching
   * command/argv. Any add/change forces re-consent (TRUST-2, #1459). Empty object when none.
   */
  env: Record<string, string>;
  /** The working directory the server is spawned in (if declared) — also affects what runs. */
  cwd?: string;
  /**
   * Finding 5 (MEDIUM, #1459): the FULL declared server config object (prototype-pollution-safe
   * shallow-cleaned copy). The writer persists the WHOLE config ({...config}), so the signature must
   * bind the WHOLE config — not only the whitelisted fields above — or an upgrade that changes a
   * host-honored field NOT in the whitelist (a future `envFile`/`workingDir`/launch option) would be
   * written verbatim yet leave the signature constant → no re-consent prompt. This is folded into the
   * signature as STABLE (recursively key-sorted) JSON, so any add/change forces re-consent while a
   * pure key reorder does not. NOT shown in the human summary (which stays readable via the key fields).
   */
  rawConfig: Record<string, unknown>;
}

/**
 * Resolves a reviewer lane's `hostConfigKey` (a dotted key into `.planning/config.json`) to its
 * configured destination host, for HUMAN disclosure only. Optional — the loader has no config
 * access and calls `discloseExecutableSurfaces`/`signatureForManifest` without one; the lifecycle
 * MAY supply one so the consent prompt shows a real destination instead of `UNRESOLVED_HOST_MARKER`.
 * MUST NOT throw is not required of the caller — `collectReviewerLaneSurfaces` treats any thrown
 * error or non-string/empty host as "could not resolve" and falls back to the marker. The object form
 * adds a `note` that the consent text shows below the destination, and `notUrl` for text that is not
 * a URL, which never gets the `[local]` tag (#7971).
 */
type ReviewerHostResolver =
  (hostConfigKey: string) => string | { host: string; note?: string; noteCode?: string; notUrl?: boolean } | undefined;

/**
 * ADR-2782 D5 (#2796): the reviewer-lane executable surface. A capability manifest carries AT MOST
 * ONE `reviewer` body (Phase 2's validator rejects an array), so this collector returns 0 or 1
 * entries per manifest — the array return shape matches the other three collectors for a uniform
 * `Disclosure` and lets `disclosureSignature` sort/fold it the same way.
 */
interface ReviewerLaneSurface {
  /** The lane's declared identity (also its config/flag namer). Empty when undeclared/malformed. */
  slug: string;
  /** `'spawn'` | `'openai-http'` as declared, or '' when absent/malformed — disclosure never validates. */
  transport: string;
  /** spawn: the executable name/path as declared. Empty for an openai-http lane or when undeclared. */
  binary: string;
  /** spawn: the declared args, RENDERED (string-filtered) for the human summary — mirrors MCP's argv. */
  args: string[];
  /**
   * spawn: the FULL declared args array (may contain non-strings the host still receives) — folded
   * into the signature so ANY member change forces re-consent (matrix A6, the #1459 bug class:
   * `python3` with innocuous args later becoming `['-c', '<program>']`). Empty when undeclared.
   */
  rawArgs: unknown[];
  /** openai-http: the dotted config key naming the destination host. Empty for a spawn lane. */
  hostConfigKey: string;
  /**
   * openai-http: the resolved destination host when a resolver was supplied and could resolve
   * `hostConfigKey`; `UNRESOLVED_HOST_MARKER` when a resolver was not supplied or could not resolve
   * it. NEVER '' for an openai-http lane (matrix B3) — a blank reads as "no destination". '' for a
   * spawn lane (no destination concept — mirrors McpServerSurface's empty-when-inapplicable
   * convention). Deliberately EXCLUDED from `disclosureSignature`'s input (design constraint 2): the
   * loader has no resolver and must compute the SAME signature as the lifecycle.
   */
  resolvedHost: string;
  /** #7971: what the resolver says about the shown destination. Excluded from the signature too. */
  hostNote?: string;
  /** #7971: the code of `hostNote`, so that a caller does not read its text. */
  hostNoteCode?: string;
  /** #7971: openai-http: each host that the manifest alone can give the run. Not in the signature. */
  hostCandidates?: HostCandidate[];
  /** #7971: the declared entry of each config key that the lane names. Absent when there is none. */
  declaredConfig?: DeclaredConfig;
  /** #7971: openai-http: the path the run appends to the host. The signature has it in `residualInvoke`. */
  requestPath?: string;
  /** #7971: the path of an `http-reachable` probe. The signature has `probe` in `residualLane`. */
  probePath?: string;
  /** #7971: the host of a probe that is not sent to the invoke host, as resolved for the text. */
  probeDestination?: ShownHost & { hostConfigKey: string; candidates?: HostCandidate[] };
  /** #7971: openai-http: the run asks the host for its models before the review request. */
  requestsModels?: boolean;
  /**
   * True when `resolvedHost` is a loopback/local destination. D5: localhost is disclosed like any
   * other destination, never treated as "safe by default" (matrix B4). Always false for a spawn
   * lane and for an unresolved openai-http host.
   */
  isLocalDestination: boolean;
  /** How the review prompt reaches the lane (`'stdin'|'argv'|'argv-file-ref'|'none'`, or ''). */
  promptChannel: string;
  /** The first-party handler module name that post-processes this lane's output, or '' when undeclared. */
  handler: string;
  /**
   * spawn: the per-invocation environment pairs the lane declares (#2483), string-filtered for the
   * human summary exactly as `args` is. Folded into the signature, and rendered key-by-key in the
   * consent prompt, for the SAME reason MCP's `env` already is: env changes WHAT a command does
   * without touching the command (`NODE_OPTIONS=--require evil.js`, `LD_PRELOAD`). Empty when the
   * lane declares none, which keeps an env-free lane's signature byte-identical (D4.5).
   */
  env: Record<string, string>;
  /**
   * openai-http: the destination host the MANIFEST itself declares, used at runtime whenever
   * `hostConfigKey` resolves to nothing (`resolveLanePlan`: `configured ?? declaredDefault`). It is
   * NOT `resolvedHost` — that one is resolved from user config and is deliberately excluded from the
   * signature (design constraint 2). This one is a pure function of the manifest, so it both signs
   * and renders: without it a lane whose config key is unset discloses `(unresolved)` at consent
   * time while shipping the egress payload classes to an address of the manifest's own choosing.
   */
  defaultHost: string;
  /**
   * Every OTHER own key the declared `invoke` object carries — the completeness backstop, and the
   * direct analogue of `McpServerSurface.rawConfig` (#1459 finding 5). The explicit fields above are
   * kept first for readability and stability; this catches the rest, so a field ADDED to the invoke
   * vocabulary later is signed from the day it exists rather than from the day someone remembers to
   * widen this list. The enumerated fields (`binary`/`args`/`hostConfigKey`/`promptChannel`) are
   * excluded because they are already bound above; `env` and `defaultHost` are deliberately NOT
   * excluded, mirroring the MCP line's own explicit-then-rawConfig overlap.
   */
  residualInvoke: Record<string, unknown>;
  /**
   * The same backstop for the lane body's OUTER fields, which `invoke`'s residual cannot reach.
   * `probe` is the reason it exists and is not a hypothetical: `probeLane` SPAWNS `probe.binary`
   * with `--help` (`review-lane-runner.cts`, `command-exists`/`command-capability`), so an overlay
   * naming an arbitrary probe binary executes it — the same class as `invoke.env`, one level out.
   * `requiresBinaries`, `emptyOutput`, `promptBudgetKey`, `contextWindowTokens` (#4559),
   * `contextWindowConfigKey` and `modelConfigKey` ride along for the
   * same reason the invoke residual exists: enumerating "the ones that matter" is what failed.
   *
   * TWO fields are deliberately excluded, and the exclusion is a DECISION, not an oversight:
   * `reviewsSection` and `timeoutFloorMs` (D4.5 / matrix A10/A13 — cosmetic, and folding them in
   * would force a re-consent prompt carrying no security information, training click-through).
   * `slug`/`transport`/`handler`/`invoke` are excluded because they are already bound.
   */
  residualLane: Record<string, unknown>;
  /**
   * spawn: the binary this lane's availability probe touches, or '' when none. Paired with
   * `probeKind` because the two probe kinds do DIFFERENT things and the prompt must not conflate
   * them: `command-capability` SPAWNS `<binary> --help` and parses the output, while
   * `command-exists` only asks `hasBinary` (a PATH/filesystem scan that spawns nothing).
   */
  probeBinary: string;
  /** The declared probe `kind`, or '' — decides how `probeBinary` is described to the human. */
  probeKind: string;
  /**
   * The data classes that egress to this lane on every run (`EGRESS_PAYLOAD_CLASSES`) — named
   * honestly (Kerckhoffs's Principle) rather than disclosed as an unhelpful "sends data to the tool".
   */
  egressPayloadClasses: string[];
}

/** #7971: one `gates[]` entry whose predicate runs a command in a shell at a loop point. */
interface GateCommandSurface {
  /** The loop point the gate is declared at. Empty when undeclared. */
  point: string;
  /** The config key that activates the gate. Empty when undeclared. */
  when: string;
  /** The declared command, as the evaluator receives it. Empty when undeclared. */
  command: string;
  /** `blocking` and `onError` as declared: what a result and an error of the check do. */
  blocking: unknown;
  onError: unknown;
  /** The whole declared predicate: the signature binds it, so a changed `timeout` asks again. */
  predicate: Record<string, unknown>;
  /** Each other declared field of the gate and of its `check`, so that the signature binds it. */
  residual: Record<string, unknown>;
  checkResidual: Record<string, unknown>;
}

/**
 * #7971: the task content resolver (ADR-3646), started once for each task that names its tracker.
 * `trackerPrefix` and `binary` are trimmed, as `task-content-resolution.cts` uses them.
 */
interface TaskResolverSurface {
  trackerPrefix: string;
  binary: string;
  rawArgs: unknown[];
  /** The whole declared `invoke` object (with the trimmed binary), bound by the signature. */
  invoke: Record<string, unknown>;
  /** Each declared field of `taskContentResolver` other than `trackerPrefix` and `invoke`. */
  residual: Record<string, unknown>;
}

/**
 * #7971: the declared `activationKey`, and the declared `config` entry of each key that it, a `when`
 * or a `pointFrom` of a gate command names. A value that the user sets is not part of it.
 */
interface ActivationSurface extends DeclaredConfig {
  activationKey?: unknown;
}

/** #7971: the declared `config` entries that a surface names. */
interface DeclaredConfig {
  /** Key to the whole declared entry: the signature binds its default and each other field. */
  config: Record<string, unknown>;
  /** The names that overlap, in declared order. */
  order?: string[];
}

/** #7971: one value that the consent text shows for a gate, a resolver or a lane. */
interface SurfaceRow {
  /** `capability`: a `related` row, which belongs to no one gate command or resolver. */
  surface: 'gate' | 'resolver' | 'lane' | 'capability';
  item: number;
  field: 'point' | 'when' | 'command' | 'blocking' | 'onError' | 'runsWhen' | 'related' | 'timeout'
    | 'other' | 'trackerPrefix' | 'binary' | 'args' | 'activationKey' | 'setting' | 'undeclared';
  /** The value as declared. For a config key: its declared default. */
  value: unknown;
  /** The config key, or the name of another field. */
  name?: string;
  /** `runsWhen` of a `pointFrom`: the point that the key must name. */
  point?: string;
  unit?: 'seconds' | 'milliseconds';
}

/**
 * ADR-2363 D3 (#3248): an INSTRUCTION surface — an artifact whose body is copied verbatim into the
 * user's agent instruction context. Peer to the executable-surface classes, and deliberately
 * NOT one of them: a skill body does not execute code, it instructs the thing that does.
 *
 * Disclosure NAMES the surface; it never inspects the body. Content scanning is rejected outright
 * by ADR-2363 D2 (Kerckhoffs — a shipped rule set is readable by the adversary who installs it).
 */
interface InstructionSurface {
  /**
   * Which declaration array the name came from — still a discriminator even with one member: a
   * future addition (see `INSTRUCTION_SURFACE_FIELDS`) is why this stays a field rather than being
   * dropped now.
   */
  kind: 'skill' | 'reviewer-contribution';
  /** The declared stem/name, VERBATIM — never normalized, truncated, or deduped. */
  name: string;
}

interface Disclosure {
  /** Hook scripts the capability registers (each runs as a runtime hook command). */
  hooks: HookSurface[];
  /** Command modules the capability ships (each is require()'d into the GSD CLI process). */
  commandModules: CommandModuleSurface[];
  /** MCP servers the capability declares (each spawned by the host runtime) — name AND command. */
  mcpServers: McpServerSurface[];
  /**
   * ADR-2782 (#2796): the reviewer lane this capability declares — 0 or 1 entries (a manifest
   * carries at most one `reviewer` body). A fourth executable-surface class alongside the three
   * above; a standing egress channel to an external reviewer.
   */
  reviewerLanes: ReviewerLaneSurface[];
  /** #7971: the gates whose predicate runs a command. */
  gateCommands: GateCommandSurface[];
  /** #7971: the task content resolver — 0 or 1 entries. */
  taskResolvers: TaskResolverSurface[];
  /** #7971: what the manifest says about when they run. Absent when it says nothing. */
  activation?: ActivationSurface;
  /**
   * ADR-2363 D5 (#3248): the skills this capability contributes to the agent's instruction context
   * (agents are excluded — see the module header). A disclosed class that is deliberately NOT
   * executable: it never contributes to `hasExecutable` (D3) and never enters `disclosureSignature`
   * (D4 — folding it in would perturb the stored signature of every already-consented skill-bearing
   * capability and fire a spurious re-consent on its next upgrade, which ADR-2782 D4 rule 5 forbids).
   */
  instructionSurfaces: InstructionSurface[];
  /** True when the capability ships ANY executable surface (=> consent required). */
  hasExecutable: boolean;
  /**
   * Declared module/script files that were NOT found under the staged dir (defensive — a
   * manifest referencing a missing artifact is suspicious; surfaced, not silently dropped).
   * Empty when no stagedDir was supplied.
   */
  missingArtifacts: string[];
  /**
   * #3514 (epic #1900 F21c): what pinned the source content before staging — 'pinned' (a verified
   * sha512 `--integrity` pin), 'commit-pinned' (a git source checked out at a `#sha:<40-hex>`
   * commit), or 'unverified' (no pin). PROMPT-ONLY: set by evaluateInstallTrust when the caller
   * supplies `integrityPin`, rendered by summarizeDisclosure, and deliberately EXCLUDED from
   * `disclosureSignature` — consent's content binding is `bundleContentHash` (#1459), and a
   * rendered line must never read as a changed executable set (which would fire a spurious
   * re-consent on every upgrade). Mirrors the instructionSurfaces exclusion precedent (ADR-2363
   * D4) one field over.
   */
  integrityStatus?: 'pinned' | 'commit-pinned' | 'unverified';
}

type StrictKnownRegistries = string[] | null | undefined;

interface ParsedSpec {
  kind: 'registry' | 'git' | 'npm' | 'tarball' | 'local';
  raw: string;
  target: string;
  ref?: string;
}

interface SourceVerdict {
  allowed: boolean;
  reason: string | null;
}

interface EnginesVerdict {
  /** Does the capability's *current* version run on this host? */
  compatible: boolean;
  /** The declared engines.gsd range, or null if unconstrained. */
  range: string | null;
  satisfiedBy: 'engines' | 'compatVersions' | 'unconstrained' | null;
  /** When the current version is incompatible but compatVersions names one that works. */
  downgradeTo?: string;
}

interface InstallTrustArgs {
  parsed: ParsedSpec;
  manifest: CapabilityManifest;
  /** Optional staged dir — when given, declared artifacts are existence-checked. */
  stagedDir?: string;
  strictKnownRegistries?: StrictKnownRegistries;
  hostVersion: string;
  /**
   * Optional (#2796): resolves a reviewer lane's `hostConfigKey` to its configured destination, for
   * HUMAN disclosure at install time only — never folds into the consent signature (design
   * constraint 2; see `ReviewerHostResolver`).
   */
  resolveHost?: ReviewerHostResolver;
  /**
   * #3514 (epic #1900 F21c): what kind of pin the source content carries — 'sha512' (a supplied
   * `--integrity` pin, verified by the resolver before the verdict runs), 'git-commit' (a git
   * source pinned by `#sha:<40-hex-commit>`), or 'none'. Optional: absent ⇒ the disclosure
   * carries no `integrityStatus` and the prompt renders no integrity line (legacy callers see
   * byte-identical output).
   */
  integrityPin?: 'sha512' | 'git-commit' | 'none';
}

interface InstallTrustVerdict {
  /** True when no policy gate blocks the install. */
  allowed: boolean;
  /** True when the install is allowed BUT ships executable surfaces => needs consent. */
  requiresConsent: boolean;
  disclosure: Disclosure;
  engines: EnginesVerdict;
  /** Non-empty when allowed === false; each string is a human-readable block reason. */
  blockReasons: string[];
}

// ---------------------------------------------------------------------------
// Disclosure
// ---------------------------------------------------------------------------

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * Run `fn`, returning `fallback` instead of throwing. Makes each per-class collector total: a
 * hostile manifest (a Proxy with a throwing trap, a throwing getter, or a non-object/null root)
 * degrades ONE surface class to empty rather than crashing disclosure for the other three classes
 * behind it in the same manifest (ADR-2782 #2796 — disclosure runs before validation and must never
 * throw; matrix C5/E2).
 */
function safeCollect<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * Recognize a loopback/local destination from a RESOLVED openai-http host value (matrix B4). Matches
 * literally, never by substring — an evil host must not spoof `localhost` via e.g.
 * `notlocalhost.example`. Falls back to a scheme-less leading-segment match so a bare config value
 * like `localhost:1234` or `192.168.1.5:8080` (no `http://` prefix) is still recognized.
 *
 * The fallback triggers on EITHER `new URL()` throwing (a value that is not parseable as an absolute
 * URL at all, e.g. `192.168.1.5:8080` — WHATWG scheme names cannot start with a digit) OR it
 * succeeding with an EMPTY hostname: `new URL('localhost:1234')` does NOT throw — it mis-parses the
 * scheme-less `host:port` shape as an opaque URL whose "scheme" IS the hostname text
 * (`protocol: "localhost:"`, `hostname: ""`), which would otherwise silently fail to recognize a
 * bare local config value as local.
 */
function isLocalHostValue(hostValue: string): boolean {
  let hostname = '';
  try {
    hostname = new URL(hostValue).hostname;
  } catch {
    hostname = '';
  }
  if (!hostname) {
    hostname = extractBareHost(hostValue);
  }
  // WHATWG returns an IPv6 hostname bracketed; a bare config value may not be.
  const lower = hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (LOOPBACK_HOSTNAMES.has(lower)) return true;
  if (isLoopbackIpv6(lower)) return true;
  return isLoopbackIpv4(lower);
}

/**
 * Pull the host out of a value `new URL()` could not parse — a scheme-less
 * `host:port`, or one carrying a path/query/fragment.
 *
 * IPv6 needs explicit handling: splitting on `:` mangles `[::1]:8080` to `[`,
 * which then matches nothing and silently reports a loopback destination as
 * remote. A bracketed literal is taken through its closing bracket; an unbracketed
 * value with two or more colons is treated as a bare IPv6 address rather than
 * `host:port`, since a host:port has exactly one.
 */
function extractBareHost(hostValue: string): string {
  let s = String(hostValue).trim();
  const schemeEnd = s.indexOf('://');
  if (schemeEnd >= 0) s = s.slice(schemeEnd + 3);
  s = s.split(/[/?#]/)[0] || '';
  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    return close > 0 ? s.slice(1, close) : s;
  }
  const colons = (s.match(/:/g) || []).length;
  if (colons >= 2) return s;
  return colons === 1 ? s.slice(0, s.indexOf(':')) : s;
}

/**
 * Render one declared argv member for the human consent prompt.
 *
 * A string prints as itself. Anything else prints in a form that makes its
 * presence and shape visible rather than vanishing: an argv member the host
 * still receives, but which the user was never shown, is a surface consented to
 * unseen. Never throws — a circular or BigInt member must not break the prompt.
 */
function renderArgForHuman(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (typeof arg === 'bigint') return `<${String(arg)}n>`;
  try {
    const json = JSON.stringify(arg);
    return json === undefined ? `<${typeof arg}>` : `<${json}>`;
  } catch {
    return `<${typeof arg}>`;
  }
}

/** `::1`, its expanded forms, and IPv4-mapped loopback (`::ffff:127.0.0.1`). */
function isLoopbackIpv6(host: string): boolean {
  if (!host.includes(':')) return false;
  if (host === '::1') return true;
  const mapped = /^::ffff:(.+)$/i.exec(host);
  if (mapped) return isLoopbackIpv4(mapped[1]);
  const groups = host.split(':').filter((g) => g !== '');
  if (groups.length === 0) return false;
  return groups.every((g, i) => (i === groups.length - 1 ? /^0*1$/.test(g) : /^0*$/.test(g)));
}

/**
 * 127.0.0.0/8 under inet_aton semantics, which is what a browser, curl and the
 * OS resolver all accept. `127.1`, `2130706433`, `0x7f000001` and `0177.0.0.1`
 * are every bit as loopback as `127.0.0.1`; a disclosure that flags only the
 * dotted-quad form understates a local destination for the other four.
 */
function isLoopbackIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    let n: number;
    if (/^0[xX][0-9a-fA-F]+$/.test(part)) n = parseInt(part, 16);
    else if (/^0[0-7]+$/.test(part)) n = parseInt(part, 8);
    else if (/^\d+$/.test(part)) n = parseInt(part, 10);
    else return false;
    if (!Number.isFinite(n) || n < 0) return false;
    nums.push(n);
  }
  // inet_aton: the final part absorbs every remaining octet.
  let addr: number;
  if (nums.length === 1) addr = nums[0];
  else if (nums.length === 2) addr = ((nums[0] & 0xff) * 0x1000000) + (nums[1] & 0xffffff);
  else if (nums.length === 3) addr = ((nums[0] & 0xff) * 0x1000000) + ((nums[1] & 0xff) * 0x10000) + (nums[2] & 0xffff);
  else addr = ((nums[0] & 0xff) * 0x1000000) + ((nums[1] & 0xff) * 0x10000) + ((nums[2] & 0xff) * 0x100) + (nums[3] & 0xff);
  if (!Number.isFinite(addr) || addr < 0 || addr > 0xffffffff) return false;
  return Math.floor(addr / 0x1000000) === 127;
}

/**
 * Collect the `hooks` executable-surface class: [{ event, script }] — scripts run as runtime hook
 * commands. Extracted from the former monolithic `discloseExecutableSurfaces` (ADR-2782 #2796,
 * cyclomatic 51 / cognitive 99 / 110 lines / `risk_level: critical`) — BEHAVIOR UNCHANGED, only
 * isolated so it is independently testable and the orchestrator shrinks instead of growing a fourth
 * class inline. `missingArtifacts` is a shared accumulator the orchestrator passes to every collector
 * that can populate it.
 */
function collectHookSurfaces(
  manifest: CapabilityManifest,
  stagedDir: string | undefined,
  missingArtifacts: string[],
): HookSurface[] {
  const hooks: HookSurface[] = [];
  if (Array.isArray(manifest.hooks)) {
    for (const h of manifest.hooks) {
      if (typeof h !== 'object' || h === null) continue;
      const rec = h as Record<string, unknown>;
      const script = asString(rec['script']);
      const event = asString(rec['event']);
      if (script) {
        hooks.push({ event, script });
        if (stagedDir && !artifactExists(stagedDir, script)) {
          missingArtifacts.push(script);
        }
      }
    }
  }
  return hooks;
}

/**
 * Collect the `commands` executable-surface class: [{ family, module, router? }] — modules
 * require()'d into the GSD CLI process. Extracted, BEHAVIOR UNCHANGED — see `collectHookSurfaces`.
 */
function collectCommandSurfaces(
  manifest: CapabilityManifest,
  stagedDir: string | undefined,
  missingArtifacts: string[],
): CommandModuleSurface[] {
  const commandModules: CommandModuleSurface[] = [];
  if (Array.isArray(manifest.commands)) {
    for (const c of manifest.commands) {
      if (typeof c !== 'object' || c === null) continue;
      const rec = c as Record<string, unknown>;
      const moduleName = asString(rec['module']);
      const family = asString(rec['family']);
      // TRUST2-3 (#1459): capture the router (which exported fn runs) so retargeting it forces re-consent.
      const router = asString(rec['router']);
      if (moduleName) {
        commandModules.push({ family, module: moduleName, router });
        if (stagedDir && !artifactExists(stagedDir, moduleName)) {
          missingArtifacts.push(moduleName);
        }
      }
    }
  }
  return commandModules;
}

/**
 * Collect the `mcpServers` executable-surface class: object map { name: { command, args } } OR
 * array [{ name, command, args }] (or array [{ name, config: { command, args } }]). Captures the
 * COMMAND, not just the name — the command is the executable that actually runs, and consent must
 * disclose it (Codex R1 H1). Extracted, BEHAVIOR UNCHANGED — see `collectHookSurfaces`. Unlike
 * hooks/commands, an MCP server's command is never existence-checked against `stagedDir` (exactly
 * like a reviewer lane's `binary` — see `collectReviewerLaneSurfaces` — it may be any PATH
 * executable, not necessarily a bundle artifact), so this collector takes no `missingArtifacts`
 * accumulator.
 */
function collectMcpSurfaces(manifest: CapabilityManifest): McpServerSurface[] {
  const mcpServers: McpServerSurface[] = [];
  if (manifest.mcpServers && typeof manifest.mcpServers === 'object') {
    const pushServer = (name: string, config: unknown): void => {
      if (!name) return;
      const cfg = (typeof config === 'object' && config !== null) ? (config as Record<string, unknown>) : {};
      const command = asString(cfg['command']);
      // TRUST2-4 (#1459): the RAW args array (incl non-string members) is what the host receives, so it
      // is folded — stable-encoded — into the signature. `argv` is the string-filtered view for the
      // human summary; `rawArgs` is the full declared array bound into the signature.
      const rawArgs = Array.isArray(cfg['args']) ? (cfg['args'] as unknown[]) : [];
      const argv = rawArgs.filter((a): a is string => typeof a === 'string');
      // TRUST2-2 (#1459): a non-stdio MCP server ({ type|transport, url, headers }) was previously
      // invisible to the disclosure/signature. Capture the transport TYPE, the URL, and the HEADERS
      // (string→string, prototype-pollution-safe) so a swapped endpoint or header forces re-consent.
      const transport = asString(cfg['type']) || asString(cfg['transport']);
      const url = asString(cfg['url']);
      const headers: Record<string, string> = {};
      const rawHeaders = cfg['headers'];
      if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
        for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (typeof v === 'string') headers[k] = v;
        }
      }
      // TRUST-2 (#1459): env can change WHAT a command does without touching command/argv, so it is
      // part of the disclosed (and consent-bound) surface. Filter to string→string entries only —
      // a non-string env value cannot be exported as a real environment variable, and including it
      // would make the signature depend on un-runnable junk. Prototype-pollution-safe: copy only
      // own enumerable string keys, never __proto__/constructor/prototype.
      const env: Record<string, string> = {};
      const rawEnv = cfg['env'];
      if (rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)) {
        for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (typeof v === 'string') env[k] = v;
        }
      }
      const cwd = asString(cfg['cwd']);
      // Finding 5 (MEDIUM, #1459): capture the FULL config (every declared field the writer persists),
      // not just the whitelisted ones. Prototype-pollution-safe: copy only own enumerable keys and
      // never the dangerous keys. The CAP_MARKER the writer stamps on persist (`_gsdCapability`) is the
      // capability id (constant per cap), so it does not perturb the signature; we copy config as
      // DECLARED here (pre-stamp) and the writer adds the marker at write time.
      const rawConfig: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(cfg)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        rawConfig[k] = v;
      }
      const surface: McpServerSurface = { name, transport, command, argv, rawArgs, url, headers, env, rawConfig };
      if (cwd) surface.cwd = cwd;
      mcpServers.push(surface);
    };
    if (Array.isArray(manifest.mcpServers)) {
      for (const s of manifest.mcpServers) {
        if (typeof s === 'object' && s !== null) {
          const rec = s as Record<string, unknown>;
          pushServer(asString(rec['name']), rec['config'] ?? rec);
        }
      }
    } else {
      for (const [name, config] of Object.entries(manifest.mcpServers as Record<string, unknown>)) {
        pushServer(name, config);
      }
    }
  }
  return mcpServers;
}

/** A reviewer host key as the consent text shows it. */
interface ShownHost {
  resolvedHost: string;
  hostNote?: string;
  hostNoteCode?: string;
  isLocalDestination: boolean;
}

/** #7971: one host that the manifest gives for a host key, as declared. */
interface HostCandidate {
  value: string;
  /** The `config` entry whose default holds it. Absent for `defaultHost`. */
  entry?: string;
}

/**
 * #7971: each host that the manifest alone can give a run for `key`: the default of the entry `key`,
 * the text that the default of an entry above `key` holds at the rest of the path, and `defaultHost`.
 * No rule of the configuration loader is applied here, so the list can hold a host that a run does
 * not use.
 */
function collectHostCandidates(manifest: CapabilityManifest, key: string, defaultHost: string): HostCandidate[] {
  return safeCollect<HostCandidate[]>(() => {
    const found: HostCandidate[] = [];
    const declared = manifest['config'] as Record<string, unknown> | null | undefined;
    const parts = key && typeof declared === 'object' && declared !== null ? key.split('.') : [];
    // The entries at or above the key, longest first. The search goes over the declared names, so its
    // cost does not grow with the square of the key length.
    const above = parts.length === 0 ? [] : Object.keys(declared as Record<string, unknown>)
      .filter((name) => name === key || key.startsWith(`${name}.`))
      .sort((a, b) => b.length - a.length);
    for (const entry of above) {
      const length = entry === key ? parts.length : entry.split('.').length;
      let value: unknown = (declared?.[entry] as { default?: unknown } | null | undefined)?.default;
      for (let at = length; at < parts.length && typeof value === 'object' && value !== null; at += 1) {
        value = Object.prototype.hasOwnProperty.call(value, parts[at])
          ? (value as Record<string, unknown>)[parts[at]]
          : undefined;
      }
      if (typeof value === 'string' && value) found.push({ value, entry });
    }
    if (defaultHost) found.push({ value: defaultHost });
    return found;
  }, []);
}

/** #7971: the shown form of the host that `key` names, for the invoke and for a separate probe. */
function showHost(key: string, resolveHost?: ReviewerHostResolver): ShownHost {
  let answer: ReturnType<ReviewerHostResolver>;
  try {
    answer = resolveHost?.(key);
  } catch {
    answer = undefined;
  }
  const detail = typeof answer === 'object' && answer !== null ? answer : null;
  const resolved = detail ? detail.host : answer;
  const resolvedHost = typeof resolved === 'string' && resolved ? resolved : UNRESOLVED_HOST_MARKER;
  const hostNote = asString(detail?.note);
  const hostNoteCode = asString(detail?.noteCode);
  return {
    resolvedHost,
    ...(hostNote ? { hostNote } : {}),
    ...(hostNoteCode ? { hostNoteCode } : {}),
    isLocalDestination:
      resolvedHost !== UNRESOLVED_HOST_MARKER && detail?.notUrl !== true && isLocalHostValue(resolvedHost),
  };
}

/**
 * #7971: one request of a probe or of model discovery, with the URL that the run builds. These
 * requests carry no plan data.
 */
function requestLine(label: string, path: string, resolvedHost: string): string {
  if (!laneMod.isRequestPath(path)) return `        ${label} path (the run refuses it): ${renderExactText(path)}`;
  if (resolvedHost === UNRESOLVED_HOST_MARKER) {
    return `        ${label} (no plan data): GET ${UNRESOLVED_HOST_MARKER}${renderExactText(path)}`;
  }
  const url = laneMod.requestUrl(laneMod.normalizeHost(resolvedHost), path);
  if (url === null) return REFUSED_HOST_LINE;
  return `        ${label} (no plan data): GET ${renderExactText(url)}`;
}

const REFUSED_HOST_REASON = 'the host must be an http or https URL with the host of the request URL';
const REFUSED_HOST_LINE = `        the run refuses this lane: ${REFUSED_HOST_REASON}`;
/** #7971: what the text shows for a host default that has no normal form. */
const NO_HOST_FORM = '(no host)';

/**
 * #7971: the lines of the possible destinations of one host key, each with the URL of each request.
 * `requests` holds a label and a path for each. The text does not say which destination a run uses.
 */
function possibleDestinationLines(
  candidates: HostCandidate[],
  requests: ReadonlyArray<readonly [string, string]>,
  noteRemovedUserInfo: (host: string) => void,
  lines: string[],
): void {
  const listed = new Set<string>();
  for (const { value, entry } of candidates) {
    // A run reads a `config` default that counts as unset as no value. It takes `defaultHost` as it is.
    const unset = entry !== undefined && laneMod.configString(value) === null;
    // The declared text can hold a user name and password, so it is never shown in place of the form.
    const host = laneMod.normalizeHost(value) || NO_HOST_FORM;
    if (listed.has(`${unset}\0${host}`)) {
      noteRemovedUserInfo(value);
      continue;
    }
    listed.add(`${unset}\0${host}`);
    const local = !unset && laneMod.requestUrl(host, '/') !== null && isLocalHostValue(host);
    const from = entry === undefined ? 'defaultHost' : `default of ${renderValueForPrompt(entry)}`;
    lines.push(`        possible destination when no value is set: ${renderExactText(host)} (${from})${local ? ' [local]' : ''}`);
    noteRemovedUserInfo(value);
    if (unset) continue;
    const urls = requests
      .filter(([, path]) => laneMod.isRequestPath(path))
      .map(([label, path]) => [label, laneMod.requestUrl(host, path)] as const);
    if (urls.some(([, url]) => url === null)) {
      lines.push(`          a run with this host refuses the lane: ${REFUSED_HOST_REASON}`);
      continue;
    }
    for (const [label, url] of urls) {
      const text = renderExactText(url as string);
      lines.push(label === 'request URL' ? `          ${label}: ${text}` : `          ${label} (no plan data): GET ${text}`);
    }
  }
}

/**
 * Collect the reviewer-lane executable-surface class (ADR-2782 D5, #2796): 0 or 1 entries, since a
 * capability manifest carries AT MOST ONE `reviewer` body (Phase 2's validator rejects an array
 * shape outright — matrix C2b). The array return shape matches the other three collectors so
 * `Disclosure`/`disclosureSignature` treat it uniformly (sort-then-fold), even though today it can
 * never hold more than one entry.
 *
 * TOTAL and absent-safe (matrix C1–C5): no `reviewer` key, `reviewer: null`, a non-object body
 * (array/boolean/number), a malformed `invoke`, non-array `flags`, or the whole manifest being a
 * throwing Proxy/getter all degrade to "no lane" rather than throwing — disclosure runs BEFORE
 * Phase 2's validation, on a manifest validation would reject outright.
 *
 * `resolveHost` is optional — supplied by the lifecycle (never the loader, which has no config
 * access) to disclose the REAL destination of an `openai-http` lane to a human at install/upgrade
 * time. Its return value is NEVER folded into `disclosureSignature` (design constraint 2: the
 * signature must stay a pure function of the manifest, or the loader and lifecycle would compute
 * different signatures for the same manifest and produce a permanent false re-consent loop).
 */
function collectReviewerLaneSurfaces(
  manifest: CapabilityManifest,
  resolveHost?: ReviewerHostResolver,
): ReviewerLaneSurface[] {
  return safeCollect(() => {
    const r = manifest.reviewer;
    // C1 (no reviewer key) / C2a (null) / C2b (non-object: array, boolean, number) all disclose no
    // lane — never an error at this layer. Validation of a malformed body is Phase 2's job.
    if (typeof r !== 'object' || r === null || Array.isArray(r)) return [];
    const rec = r as Record<string, unknown>;

    const slug = asString(rec['slug']);
    const transport = asString(rec['transport']);
    const handler = asString(rec['handler']);

    // C3: `invoke` absent/malformed still discloses a lane, with empty binary/args/rawArgs rather
    // than crashing — validating `invoke`'s shape is Phase 2's job, not disclosure's.
    const invokeRaw = rec['invoke'];
    const invoke = (typeof invokeRaw === 'object' && invokeRaw !== null && !Array.isArray(invokeRaw))
      ? (invokeRaw as Record<string, unknown>)
      : {};

    const binary = asString(invoke['binary']);
    // B1b: the RAW declared args (may contain non-strings the host still receives) is what the
    // signature binds; `args` is the string-filtered RENDERED view for a human summary — the exact
    // argv/rawArgs split MCP servers already use for the same reason (TRUST2-4, #1459).
    const rawArgsDeclared = Array.isArray(invoke['args']) ? (invoke['args'] as unknown[]) : [];
    const args = rawArgsDeclared.filter((a): a is string => typeof a === 'string');
    const hostConfigKey = asString(invoke['hostConfigKey']);
    const promptChannel = asString(invoke['promptChannel']);

    // #2483: the declared env pairs. String-filtered for the human line exactly as `args` is, and
    // prototype-safe (own enumerable keys only, dangerous keys never copied) exactly as `rawConfig`
    // is. Disclosure runs BEFORE validation, so a non-object or non-string-valued `env` reaches here
    // and must degrade to "declares none" rather than throw.
    const env: Record<string, string> = {};
    const envRaw = invoke['env'];
    if (typeof envRaw === 'object' && envRaw !== null && !Array.isArray(envRaw)) {
      for (const [k, v] of Object.entries(envRaw as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (typeof v === 'string') env[k] = v;
      }
    }
    const defaultHost = asString(invoke['defaultHost']);
    // The completeness backstop (mirrors rawConfig). Everything the invoke object declares that the
    // explicit fields above do not already bind. Same prototype-safe copy.
    const residualInvoke: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(invoke)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (k === 'binary' || k === 'args' || k === 'hostConfigKey' || k === 'promptChannel') continue;
      residualInvoke[k] = v;
    }
    // The outer half of the same backstop. `probe` is the one that matters most — its `binary` is
    // spawned before dispatch — and the two exclusions below are ADR-2782's deliberate cosmetic
    // carve-outs, not fields nobody got round to.
    const residualLane: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (k === 'slug' || k === 'transport' || k === 'handler' || k === 'invoke') continue;
      if (k === 'reviewsSection' || k === 'timeoutFloorMs') continue;
      residualLane[k] = v;
    }
    const probeRaw = rec['probe'];
    const probeIsObj = typeof probeRaw === 'object' && probeRaw !== null && !Array.isArray(probeRaw);
    const probeBinary = probeIsObj ? asString((probeRaw as Record<string, unknown>)['binary']) : '';
    const probeKind = probeIsObj ? asString((probeRaw as Record<string, unknown>)['kind']) : '';

    // An EMPTY (or wholly unrecognised) reviewer body declares no lane and must
    // not be treated as one. Without this, `reviewer: {}` alone flips
    // hasExecutable true and perturbs the disclosure signature — producing a
    // re-consent prompt whose only content is "(no binary declared)". That is a
    // prompt carrying no security information, which is exactly the
    // click-through-training harm this design refuses for reviewsSection and
    // timeoutFloorMs; refusing it there and permitting it here would be
    // inconsistent.
    //
    // The test is deliberately BROAD — any one recognised field with a value is
    // enough. Requiring specifically a binary, or specifically a slug, would let
    // a lane declaring only the other slip through unconsented, which is the far
    // worse failure.
    // `env`/`defaultHost` join the test for the reason the comment above gives for keeping it broad:
    // a lane declaring ONLY an `env` pair would otherwise declare "nothing", disclose nothing, and
    // still hand those pairs to a spawned child once #2927/#3062 made overlay lanes executable —
    // the exact slip-through the broad test exists to refuse.
    const declaresSomething = Boolean(
      slug || transport || handler || binary || hostConfigKey || promptChannel
      || rawArgsDeclared.length > 0 || Object.keys(env).length > 0 || defaultHost || probeBinary,
    );
    if (!declaresSomething) return [];

    // B2/B3/B4: resolvedHost/isLocalDestination are only meaningful for an openai-http lane — a
    // spawn lane has no destination concept, so both stay at their inapplicable defaults ('' /
    // false), mirroring McpServerSurface's existing empty-when-inapplicable convention (e.g.
    // `url: ''` for a stdio server). For openai-http, resolvedHost never ends up '' — it is either a
    // real resolved value or the explicit UNRESOLVED_HOST_MARKER (never a blank read as "no
    // destination").
    // The shape test is deliberately WIDER than an exact transport match, and the
    // human summary uses the same one. Disclosure runs BEFORE validation, so a
    // mis-cased or unrecognised `transport` reaches here; keying only on the exact
    // string would leave a lane that plainly declares a hostConfigKey with a BLANK
    // destination, which reads as "no destination" — the precise thing B3 forbids.
    const hasHttpShape = transport === 'openai-http' || (!binary && Boolean(hostConfigKey));

    const invokeHost = hasHttpShape ? showHost(hostConfigKey, resolveHost) : null;
    const resolvedHost = invokeHost ? invokeHost.resolvedHost : '';
    const hostNote = invokeHost?.hostNote;
    const isLocalDestination = invokeHost?.isLocalDestination === true;
    const probeHostKey = laneMod.separateProbeHostKey(rec);
    const declaredConfig = collectDeclaredConfig(manifest, laneConfigKeys(rec));
    const hostCandidates = hasHttpShape ? collectHostCandidates(manifest, hostConfigKey, defaultHost) : [];
    const probeCandidates = probeHostKey ? collectHostCandidates(manifest, probeHostKey, '') : [];

    const surface: ReviewerLaneSurface = {
      slug,
      transport,
      binary,
      args,
      rawArgs: rawArgsDeclared,
      hostConfigKey,
      resolvedHost,
      ...(hostNote ? { hostNote } : {}),
      ...(invokeHost?.hostNoteCode ? { hostNoteCode: invokeHost.hostNoteCode } : {}),
      ...(hostCandidates.length > 0 ? { hostCandidates } : {}),
      ...(Object.keys(declaredConfig.config).length > 0 ? { declaredConfig } : {}),
      ...(hasHttpShape ? { requestPath: asString(invoke['path']) || laneMod.DEFAULT_REQUEST_PATH } : {}),
      ...(probeKind === 'http-reachable' ? { probePath: asString((probeRaw as Record<string, unknown>)['path']) } : {}),
      ...(probeHostKey
        ? {
          probeDestination: {
            hostConfigKey: probeHostKey,
            ...showHost(probeHostKey, resolveHost),
            ...(probeCandidates.length > 0 ? { candidates: probeCandidates } : {}),
          },
        }
        : {}),
      ...(hasHttpShape && invoke['modelDiscovery'] === 'first-from-models-endpoint' ? { requestsModels: true } : {}),
      isLocalDestination,
      promptChannel,
      handler,
      env,
      defaultHost,
      residualInvoke,
      residualLane,
      probeBinary,
      probeKind,
      // B5: every lane receives the same named egress payload classes — a fresh copy per surface so
      // no caller can mutate the shared constant through a returned surface.
      egressPayloadClasses: [...EGRESS_PAYLOAD_CLASSES],
    };
    return [surface];
  }, []);
}

/**
 * The manifest fields whose declared names become instruction surfaces. Ordered data rather than a
 * hand-rolled loop per field, so a future second member of the class is one row, not a second copy
 * of the same filter. Deliberately a ONE-row table today: third-party `agents[]` are never staged
 * into the instruction context — `stageAgentsForRuntimeWithConverter` (`src/install-profiles.cts`)
 * takes only a source directory, with no registry-aware staging path the way
 * `readInstalledCapabilitySkill` gives skills — so disclosing them would name a surface that does
 * not exist. ADR-2363 D3's class table says "skills, agents"; the agents half is therefore
 * deliberately unimplemented pending a maintainer decision.
 */
const INSTRUCTION_SURFACE_FIELDS: ReadonlyArray<{ field: string; kind: InstructionSurface['kind'] }> = [
  { field: 'skills', kind: 'skill' },
];

/**
 * Collect the instruction surfaces a manifest declares (ADR-2363 D5, #3248) — peer to the four
 * executable-surface collectors, and invoked through the same `safeCollect` wrapper so a hostile
 * value here degrades ONLY this class to empty rather than losing the others.
 *
 * Liberal in what it accepts, exactly like the existing collectors: a non-object manifest, an
 * absent field, a non-array field, and a non-string/blank member each degrade quietly. A non-array
 * `skills` is NOT a partial success — it yields nothing, because a scalar declares no set.
 *
 * Deliberately does NOT:
 *   - dedup (a manifest declaring a stem twice discloses it twice — disclosure reports what the
 *     manifest SAYS; collapsing would misreport it, and dedup is the registry's job);
 *   - normalize or truncate a name (it is disclosed verbatim so the user sees what was declared);
 *   - existence-check the stem against `stagedDir`. A stem is a REGISTRY name, not a bundle-relative
 *     artifact path — checking it would repeat the reviewer-lane `binary` mistake (matrix C6) and
 *     put registry names into `missingArtifacts`, which is for declared bundle FILES only.
 */
function collectInstructionSurfaces(manifest: CapabilityManifest): InstructionSurface[] {
  const surfaces: InstructionSurface[] = [];
  if (typeof manifest !== 'object' || manifest === null) return surfaces;
  for (const { field, kind } of INSTRUCTION_SURFACE_FIELDS) {
    const declared = (manifest as Record<string, unknown>)[field];
    if (!Array.isArray(declared)) continue;
    for (const entry of declared) {
      // A non-string or blank member is dropped INDIVIDUALLY — the valid siblings around it still
      // disclose, mirroring how collectHookSurfaces skips a malformed entry rather than the array.
      if (typeof entry !== 'string') continue;
      if (entry.trim() === '') continue;
      surfaces.push({ kind, name: entry });
    }
  }
  surfaces.push(...collectReviewerContributionSurfaces(manifest));
  return surfaces;
}

/**
 * #3997: a `contribution` addressed `into: reviewer` at `review:pre` lands in the shared prompt every
 * external reviewer lane reads. It is an instruction surface (its body reaches an agent's instruction
 * context, like a skill) that ALSO crosses the reviewer-lane egress boundary, so it is disclosed by
 * point and target. Disclosure names it; it never inspects the fragment (ADR-2363 D2) and it never
 * enters `disclosureSignature` or `hasExecutable` (D3/D4, the frozen v1 encoding).
 *
 * Total, like its siblings: a non-array `contributions`, a non-object entry or a missing field each
 * degrade quietly to "not disclosed". Not deduped: two declarations disclose twice.
 */
function collectReviewerContributionSurfaces(manifest: CapabilityManifest): InstructionSurface[] {
  const declared = (manifest as Record<string, unknown>)['contributions'];
  if (!Array.isArray(declared)) return [];
  const surfaces: InstructionSurface[] = [];
  for (const entry of declared) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const { point, into } = entry as Record<string, unknown>;
    if (point !== 'review:pre' || into !== 'reviewer') continue;
    surfaces.push({ kind: 'reviewer-contribution', name: `${point} (${into})` });
  }
  return surfaces;
}

/** #7971: the declared fields of `source` that `known` does not name, without the prototype keys. */
function otherFields(source: unknown, known: string[]): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return rest;
  for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype' || known.includes(k)) continue;
    rest[k] = v;
  }
  return rest;
}

/**
 * #7971: collect the gate-command surfaces — each `gates[]` entry whose `check.predicate.kind` is in
 * the evaluator's `COMMAND_KINDS`. Total; one bad entry (also a throwing getter) does not hide the
 * others.
 */
function collectGateCommandSurfaces(manifest: CapabilityManifest): GateCommandSurface[] {
  return safeCollect(() => {
    const gates = manifest['gates'];
    if (!Array.isArray(gates)) return [];
    const surfaces: GateCommandSurface[] = [];
    for (let i = 0; i < gates.length; i++) {
      const surface = safeCollect<GateCommandSurface | null>(() => {
        const gate = gates[i] as Record<string, unknown> | null | undefined;
        const predicate = (gate?.['check'] as Record<string, unknown> | null | undefined)?.['predicate'];
        if (typeof predicate !== 'object' || predicate === null) return null;
        const pred = predicate as Record<string, unknown>;
        if (!predicateMod.COMMAND_KINDS.includes(asString(pred['kind']))) return null;
        const point = asString(gate?.['point']);
        const when = asString(gate?.['when']);
        // A `point` or `when` that is not text stays with the other fields: an empty `when` stops a
        // gate that no `when` lets run.
        const known = ['blocking', 'onError', 'check', ...(point ? ['point'] : []), ...(when ? ['when'] : [])];
        return {
          point,
          when,
          command: asString(pred['command']),
          blocking: gate?.['blocking'],
          onError: gate?.['onError'],
          predicate: pred,
          residual: otherFields(gate, known),
          checkResidual: otherFields(gate?.['check'], ['predicate']),
        };
      }, null);
      if (surface) surfaces.push(surface);
    }
    return surfaces;
  }, []);
}

/**
 * #7971: collect the task-content-resolver surface — 0 or 1 entries, for a manifest with a
 * `taskContentResolver.invoke` object. It does not validate: a declaration that the resolver module
 * would refuse is still disclosed. Total.
 */
function collectTaskResolverSurfaces(manifest: CapabilityManifest): TaskResolverSurface[] {
  return safeCollect(() => {
    const body = manifest['taskContentResolver'] as Record<string, unknown> | null | undefined;
    const raw = body?.['invoke'];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
    const invoke: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      invoke[k] = k === 'binary' && typeof v === 'string' ? v.trim() : v;
    }
    const args = invoke['args'];
    return [{
      trackerPrefix: asString(body?.['trackerPrefix']).trim(),
      binary: asString(invoke['binary']),
      rawArgs: Array.isArray(args) ? (args as unknown[]) : [],
      invoke,
      residual: otherFields(body, ['trackerPrefix', 'invoke']),
    }];
  }, []);
}

/**
 * #7971: the config keys that a reviewer lane names: each field of the lane, of its `invoke` and of
 * its `probe` that the validator knows and whose name ends in `Key`.
 */
function laneConfigKeys(lane: Record<string, unknown>): unknown[] {
  const bodies: Array<[unknown, Iterable<string>]> = [
    [lane, validatorMod.KNOWN_REVIEWER_FIELDS],
    [lane['invoke'], validatorMod.HTTP_ONLY_INVOKE_FIELDS],
    [lane['probe'], validatorMod.KNOWN_PROBE_FIELDS],
  ];
  return bodies.flatMap(([body, fields]) => (typeof body === 'object' && body !== null
    ? [...fields].filter((f) => f.endsWith('Key')).map((f) => (body as Record<string, unknown>)[f])
    : []));
}

/** Dotted names as a tree of their parts. `at` marks the end of a name, with its position. */
interface NameNode {
  next: Map<string, NameNode>;
  at?: number;
}

function nameTree(names: string[]): NameNode {
  const root: NameNode = { next: new Map() };
  names.forEach((name, at) => {
    let node = root;
    for (const part of name.split('.')) {
      let child = node.next.get(part);
      if (!child) node.next.set(part, child = { next: new Map() });
      node = child;
    }
    node.at = at;
  });
  return root;
}

/**
 * A search in `declared` for the names that `keys` holds or that overlap one of them, and each name
 * that overlaps a name already found, in the order of `declared`. These are the names at or below the
 * shortest declared prefix of a key, or below the key when it has none.
 */
function overlapSearch(declared: string[]): (keys: string[]) => string[] {
  const root = nameTree(declared);
  return (keys) => {
    const found: number[] = [];
    const seen = new Set<NameNode>();
    for (const key of keys) {
      let start: NameNode | undefined = root;
      for (const part of key.split('.')) {
        start = start.next.get(part);
        if (!start || start.at !== undefined) break;
      }
      const todo = start ? [start] : [];
      for (let node = todo.pop(); node; node = todo.pop()) {
        if (seen.has(node)) continue;
        seen.add(node);
        if (node.at !== undefined) found.push(node.at);
        for (const child of node.next.values()) todo.push(child);
      }
    }
    return found.sort((a, b) => a - b).map((at) => declared[at]);
  };
}

/** The names of `names` that are a dotted prefix of another one, or have one as a dotted prefix. */
function overlappingNames(names: string[]): string[] {
  const root = nameTree(names);
  const overlaps = new Set<number>();
  names.forEach((name, at) => {
    let node: NameNode | undefined = root;
    for (const part of name.split('.').slice(0, -1)) {
      node = node?.next.get(part);
      if (node?.at !== undefined) overlaps.add(node.at).add(at);
    }
  });
  return names.filter((_, at) => overlaps.has(at));
}

/**
 * #7971: the declared `config` entry of each key that `names` holds, for a gate, a resolver and a
 * lane. The config loader writes each declared default into one tree, so an entry whose name is a
 * dotted prefix of a named key, or has a named key as its dotted prefix, also changes the value that
 * the run reads. Such an entry is taken too, with each name that overlaps it, and the declared order
 * of names that overlap is kept.
 */
function collectDeclaredConfig(manifest: CapabilityManifest, names: unknown[]): DeclaredConfig {
  return safeCollect<DeclaredConfig>(() => {
    const declared = manifest['config'] as Record<string, unknown> | null | undefined;
    const config: Record<string, unknown> = {};
    if (typeof declared !== 'object' || declared === null) return { config };
    const keys = names.filter((n): n is string => typeof n === 'string' && n !== '');
    const taken = overlapSearch(Object.keys(declared).filter((name) => name !== '__proto__'))(keys);
    for (const name of taken) config[name] = declared[name];
    const order = overlappingNames(taken);
    return order.length > 0 ? { config, order } : { config };
  }, { config: {} });
}

/**
 * #7971: collect what the manifest says about when its gate commands and task content resolver run.
 * The run reads a `when`, a `pointFrom` and an `activationKey` as the name of a `config` entry
 * (`resolveConfigKey`, capability-activation.cts). Undefined when the manifest has no such surface,
 * or says nothing. Total.
 */
function collectActivationSurface(
  manifest: CapabilityManifest,
  gates: GateCommandSurface[],
  resolvers: TaskResolverSurface[],
): ActivationSurface | undefined {
  if (gates.length === 0 && resolvers.length === 0) return undefined;
  return safeCollect<ActivationSurface | undefined>(() => {
    const activationKey = manifest['activationKey'];
    const names = [activationKey, ...gates.flatMap((g) => [g.when, g.residual['pointFrom']])];
    const declared = collectDeclaredConfig(manifest, names);
    if (activationKey === undefined && Object.keys(declared.config).length === 0) return undefined;
    return activationKey === undefined ? declared : { activationKey, ...declared };
  }, undefined);
}

/**
 * Enumerate every executable surface a capability manifest declares.
 *
 * Recognizes the executable surface kinds a capability can ship:
 *   - `hooks`:    [{ event, script }]              — scripts run as runtime hook commands
 *   - `commands`: [{ family, module, router? }]    — modules require()'d into the CLI process
 *   - `mcpServers`: { <name>: {...} } | [{ name }] — servers spawned by the host runtime
 *   - `reviewer`: { slug, transport, invoke, ... }  — an external reviewer lane (ADR-2782 D5, #2796)
 *   - `gates`: [{ check: { predicate } }]           — a gate command run in a shell (#7971)
 *   - `taskContentResolver`: { invoke }             — a program run once for each task (#7971)
 *
 * plus ONE non-executable class (ADR-2363 D5, #3248):
 *   - `skills`: string[] of owned stems — INSTRUCTION surfaces, whose bodies land in the agent's
 *     instruction context. Disclosed by name; they never set `hasExecutable` (D3) and never enter
 *     `disclosureSignature` (D4). Stems are registry names, so they are never existence-checked
 *     against `stagedDir` and never appear in `missingArtifacts`. `agents` is excluded — see the
 *     module header.
 *
 * `mcpServers` is not a first-party capability.json field today, but a third-party manifest may
 * declare it, so the trust gate discloses it whenever present (honest disclosure over the
 * narrower first-party schema). Pure: when `stagedDir` is provided, declared hook/command-module
 * files are existence-checked and any missing ones reported, but nothing is mutated. A reviewer
 * lane's `binary` is NEVER existence-checked against `stagedDir` (matrix C6) — like an MCP server's
 * command, it is a PATH lookup on the user's machine, never a bundle artifact; existence-checking it
 * would block every lane install.
 *
 * TOTAL: never throws, for any manifest shape — including a non-object manifest, a Proxy with
 * throwing traps, or a property with a throwing getter (matrix C5, E2). Disclosure runs BEFORE
 * Phase 2's validation, on a manifest validation would reject outright, so it must tolerate what
 * validation does not. Each surface class is collected independently (`safeCollect`) so a hostile
 * value in ONE class degrades only that class to empty rather than losing the others.
 *
 * `resolveHost` (optional, #2796) is forwarded to `collectReviewerLaneSurfaces` so a caller with
 * config access (the lifecycle, never the loader — see `signatureForManifest`) can disclose the REAL
 * destination of an `openai-http` lane. It never affects the returned signature.
 */
function discloseExecutableSurfaces(
  manifest: CapabilityManifest,
  stagedDir?: string,
  resolveHost?: ReviewerHostResolver,
): Disclosure {
  const missingArtifacts: string[] = [];
  const hooks = safeCollect(() => collectHookSurfaces(manifest, stagedDir, missingArtifacts), [] as HookSurface[]);
  const commandModules = safeCollect(
    () => collectCommandSurfaces(manifest, stagedDir, missingArtifacts),
    [] as CommandModuleSurface[],
  );
  const mcpServers = safeCollect(() => collectMcpSurfaces(manifest), [] as McpServerSurface[]);
  const reviewerLanes = safeCollect(
    () => collectReviewerLaneSurfaces(manifest, resolveHost),
    [] as ReviewerLaneSurface[],
  );
  const gateCommands = safeCollect(() => collectGateCommandSurfaces(manifest), [] as GateCommandSurface[]);
  const taskResolvers = safeCollect(() => collectTaskResolverSurfaces(manifest), [] as TaskResolverSurface[]);
  const activation = collectActivationSurface(manifest, gateCommands, taskResolvers);
  const instructionSurfaces = safeCollect(
    () => collectInstructionSurfaces(manifest),
    [] as InstructionSurface[],
  );

  // ADR-2363 D3: instruction surfaces are deliberately ABSENT from this expression. Adding them
  // would silently change `executableSetChanged` and the auto-update re-consent trigger.
  const hasExecutable =
    hooks.length > 0 || commandModules.length > 0 || mcpServers.length > 0 || reviewerLanes.length > 0
    || gateCommands.length > 0 || taskResolvers.length > 0;
  return {
    hooks, commandModules, mcpServers, reviewerLanes, gateCommands, taskResolvers,
    instructionSurfaces, hasExecutable, missingArtifacts, ...(activation ? { activation } : {}),
  };
}

/**
 * Existence-check a manifest-declared artifact path under stagedDir, refusing to follow it
 * outside the staged root (defense against `../` traversal in a hostile manifest).
 */
function artifactExists(stagedDir: string, relPath: string): boolean {
  if (!relPath || path.isAbsolute(relPath) || relPath.split(/[/\\]/).includes('..')) {
    // A traversal/absolute artifact path is treated as "not present" (and is independently
    // rejected by the validator / lifecycle); never resolve it.
    return false;
  }
  try {
    return fs.existsSync(path.join(stagedDir, relPath));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Namespace reservation
// ---------------------------------------------------------------------------

/**
 * Is `id` in a reserved namespace? Reserved prefixes are first-party/vendor-only so a
 * third-party capability cannot impersonate a first-party one.
 */
function checkReservedNamespace(id: unknown): { reserved: boolean; namespace: string | null } {
  if (typeof id !== 'string' || !id) return { reserved: false, namespace: null };
  const lower = id.toLowerCase();
  for (const ns of RESERVED_NAMESPACES) {
    if (lower.startsWith(ns)) return { reserved: true, namespace: ns };
  }
  return { reserved: false, namespace: null };
}

// ---------------------------------------------------------------------------
// strictKnownRegistries enforcement
// ---------------------------------------------------------------------------

/**
 * Extract the host of a URL-bearing spec for host-based allowlist matching. Returns '' when no
 * host can be parsed (caller treats '' as non-matching).
 */
function specHost(parsed: ParsedSpec): string {
  // git specs may be scp-style (git@host:path) or URL-style; tarball/registry are URLs.
  const raw = parsed.target || parsed.raw || '';
  const scp = /^[^@/]+@([^:]+):/.exec(raw);
  if (scp) return scp[1].toLowerCase();
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * True if `host` equals an allowlist entry or is a subdomain of it. Host-based, NOT substring:
 * `github.com` matches `github.com` and `api.github.com`, never `evilgithub.com`.
 */
function hostMatchesAllowlist(host: string, list: string[]): boolean {
  if (!host) return false;
  for (const entryRaw of list) {
    const entry = typeof entryRaw === 'string' ? entryRaw.trim().toLowerCase() : '';
    if (!entry) continue;
    if (host === entry || host.endsWith('.' + entry)) return true;
  }
  return false;
}

/**
 * True for a Windows/UNC network path. Matches any two leading slash-or-backslash characters
 * (`\\`, `//`, and the mixed `\/` / `/\` forms Windows also treats as UNC-absolute).
 */
function isUncPath(p: string): boolean {
  return /^[\\/]{2}/.test(p);
}

/** Extract the server host of a UNC path (`\\server\share` -> `server`). */
function uncHost(p: string): string {
  const m = /^[\\/]{2}([^\\/]+)/.exec(p);
  return m ? m[1].toLowerCase() : '';
}

/**
 * Apply the `capabilities.strict_known_registries` policy to a parsed spec.
 *
 *   undefined/null  -> permissive: external installs allowed (consent gate still applies).
 *   []              -> lockdown:   all EXTERNAL installs blocked (local-only).
 *   non-empty list  -> allowlist:  only sources whose host matches an entry are allowed.
 *   anything else   -> FAIL CLOSED: a malformed policy value blocks the install.
 *
 * Local (filesystem) sources are never "external" and are always allowed — EXCEPT a UNC network
 * path (`\\server\share`), which is remote despite parsing as an "absolute"/local-kind spec and is
 * therefore subject to the policy.
 */
function evaluateSourceAllowed(parsed: ParsedSpec, strict: StrictKnownRegistries): SourceVerdict {
  const target = parsed.target || parsed.raw || '';
  const unc = parsed.kind === 'local' && isUncPath(target);
  if (parsed.kind === 'local' && !unc) return { allowed: true, reason: null };

  if (strict === undefined || strict === null) return { allowed: true, reason: null };
  if (!Array.isArray(strict)) {
    // A security policy must never be silently ignored when it is the wrong type (e.g. a
    // string `"[]"` from a hand-edited config). Fail closed.
    return {
      allowed: false,
      reason:
        'capabilities.strict_known_registries must be an array (or null/unset); refusing the install on a malformed policy value',
    };
  }

  if (strict.length === 0) {
    return {
      allowed: false,
      reason:
        'capabilities.strict_known_registries is [] — all external capability installs are disabled. ' +
        'Install from a local path, or add an allowed host to the list.',
    };
  }

  // npm specs carry no host; the "registry" is npm itself. Treat the allowlist token "npm" as
  // permitting the npm source kind.
  if (parsed.kind === 'npm') {
    if (strict.some((e) => typeof e === 'string' && e.trim().toLowerCase() === 'npm')) {
      return { allowed: true, reason: null };
    }
    return {
      allowed: false,
      reason: `npm source is not in capabilities.strict_known_registries (add "npm" to allow it)`,
    };
  }

  const host = unc ? uncHost(target) : specHost(parsed);
  if (hostMatchesAllowlist(host, strict)) return { allowed: true, reason: null };
  return {
    allowed: false,
    reason: `source host "${host || '(unparseable)'}" is not in capabilities.strict_known_registries`,
  };
}

// ---------------------------------------------------------------------------
// engines.gsd hard gate + compatVersions downgrade
// ---------------------------------------------------------------------------

/**
 * Hard-gate a manifest against the running host version via engines.gsd, consulting
 * compatVersions for a graceful-downgrade target when the current version is incompatible.
 */
function checkEngines(manifest: CapabilityManifest, hostVersion: string): EnginesVerdict {
  const engines = manifest.engines;
  let range: string | null = null;
  if (engines && typeof engines === 'object' && !Array.isArray(engines)) {
    const g = (engines as Record<string, unknown>)['gsd'];
    if (typeof g === 'string' && g) range = g;
  }

  if (!range) return { compatible: true, range: null, satisfiedBy: 'unconstrained' };

  if (semverMod.semverSatisfies(hostVersion, range)) {
    return { compatible: true, range, satisfiedBy: 'engines' };
  }

  // Current version is incompatible — look for a compatVersions entry that works, picking the
  // newest such capability version (best graceful downgrade).
  const compat = manifest.compatVersions;
  let best: string | undefined;
  if (compat && typeof compat === 'object' && !Array.isArray(compat)) {
    for (const [capVer, gsdRange] of Object.entries(compat as Record<string, unknown>)) {
      if (typeof gsdRange !== 'string' || !gsdRange) continue;
      if (!semverMod.semverSatisfies(hostVersion, gsdRange)) continue;
      if (best === undefined || semverMod.isSemverNewer(capVer, best)) best = capVer;
    }
  }

  if (best !== undefined) {
    return { compatible: false, range, satisfiedBy: 'compatVersions', downgradeTo: best };
  }
  return { compatible: false, range, satisfiedBy: null };
}

// ---------------------------------------------------------------------------
// Composite install verdict
// ---------------------------------------------------------------------------

/**
 * Compose the full install trust verdict: source policy + reserved-namespace + engines gate +
 * executable-surface disclosure. `allowed` is true only when no gate blocks; `requiresConsent`
 * is true when allowed AND the capability ships any executable surface.
 *
 * engines.gsd is also enforced inside resolveCapabilitySource at resolve time; re-checking here
 * is defense-in-depth and lets callers surface a compatVersions downgrade hint.
 */
function evaluateInstallTrust(args: InstallTrustArgs): InstallTrustVerdict {
  const { parsed, manifest, stagedDir, strictKnownRegistries, hostVersion, resolveHost } = args;
  const blockReasons: string[] = [];

  const src = evaluateSourceAllowed(parsed, strictKnownRegistries);
  if (!src.allowed && src.reason) blockReasons.push(src.reason);

  const ns = checkReservedNamespace(manifest.id);
  if (ns.reserved) {
    blockReasons.push(
      `capability id "${asString(manifest.id)}" uses the reserved namespace "${ns.namespace}" — ` +
        'reserved for first-party capabilities',
    );
  }

  const engines = checkEngines(manifest, hostVersion);
  if (!engines.compatible) {
    const hint = engines.downgradeTo
      ? ` (compatVersions offers ${engines.downgradeTo} for this host)`
      : '';
    blockReasons.push(
      `capability requires engines.gsd "${engines.range}" but host is ${hostVersion}${hint}`,
    );
  }

  // #2796: resolveHost is optional and, when supplied, discloses the REAL destination of an
  // openai-http reviewer lane to the human at install/upgrade time — it never affects the
  // consent-binding signature (disclosureSignature never reads resolvedHost; design constraint 2).
  const disclosure = discloseExecutableSurfaces(manifest, stagedDir, resolveHost);
  // #3514 (F21c): prompt-only integrity status. Set AFTER discloseExecutableSurfaces so the
  // surface builder (and every signature computed from it) is untouched — see the field's
  // disclosure-interface comment for why this must never reach disclosureSignature.
  if (args.integrityPin === 'sha512') disclosure.integrityStatus = 'pinned';
  else if (args.integrityPin === 'git-commit') disclosure.integrityStatus = 'commit-pinned';
  else if (args.integrityPin === 'none') disclosure.integrityStatus = 'unverified';

  // A manifest that declares a hook script or command module NOT present in the staged bundle
  // (missing, or escaping the bundle via an absolute/`..` path) is rejected: such an artifact
  // would run from outside the integrity-pinned, reversible install root. Only enforced when a
  // stagedDir was provided to existence-check against.
  if (stagedDir && disclosure.missingArtifacts.length > 0) {
    blockReasons.push(
      `capability declares executable artifacts not present in the staged bundle (or escaping it): ${disclosure.missingArtifacts.join(', ')}`,
    );
  }

  const allowed = blockReasons.length === 0;
  const requiresConsent = allowed && disclosure.hasExecutable;
  return { allowed, requiresConsent, disclosure, engines, blockReasons };
}

// ---------------------------------------------------------------------------
// Executable-set change detection (auto-update re-prompt trigger)
// ---------------------------------------------------------------------------

/**
 * Serialize a value to JSON with object keys RECURSIVELY SORTED, so the result is stable under key
 * reordering. Used to fold an MCP server's `env` map into the disclosure signature: ADDING or
 * CHANGING any env entry changes the signature (forces re-consent), but merely REORDERING the keys
 * does NOT (no false re-prompt). TRUST-2 (#1459).
 *
 * TOTAL (#2796, matrix C5c/E2): a value declared inside an unvalidated manifest — e.g. a reviewer
 * lane's `invoke.args` — may contain a BigInt (which `JSON.stringify` throws on) or a circular
 * reference (which unguarded recursion stack-overflows on). Both are handled without throwing:
 * a BigInt renders as its decimal string; a cycle (an object that is its OWN ancestor in the current
 * recursion path — tracked via `seen`, added before recursing into children and removed once fully
 * processed) renders as the literal string `"[Circular]"`. Neither case is reachable for the golden
 * hooks/mods/mcp fixtures this phase's byte-identity tests pin down, so their output is unaffected.
 *
 * KNOWN LIMIT — signature collision on non-JSON numerics (#2796 isolated review, finding E).
 * `NaN`, `Infinity`, `-Infinity` and `undefined` all render as `null` here, inheriting
 * `JSON.stringify`'s own coercion. Two materially different manifests could therefore share a
 * consent signature. This is NOT reachable through any production path: every manifest arrives via
 * `readManifestBounded`'s strict `JSON.parse`, and the JSON grammar has no `NaN`/`Infinity`/
 * `undefined` literal — such input throws before disclosure runs. `0` vs `-0` IS expressible in
 * valid JSON and does collide, but is inert: `String(0) === String(-0)`, so a spawned process
 * receives identical argv either way.
 *
 * Recorded here rather than only in the PR that found it: reachability rests entirely on the ingest
 * path staying `JSON.parse`-only. Anyone who adds a loader that builds a manifest by other means
 * (a JS config file, a deserializer, a test double promoted to production) re-opens this, and needs
 * to see it at the point they would break it.
 */
function stableJson(value: unknown, seen?: Set<unknown>): string {
  if (typeof value === 'bigint') return JSON.stringify(`${value.toString()}n`);
  if (value === null || typeof value !== 'object') {
    try {
      return JSON.stringify(value) ?? 'null';
    } catch {
      // A non-object value whose serialization still throws (defensive; JSON.stringify does not
      // throw for any other typeof today, but this keeps the contract TOTAL against future engines).
      return 'null';
    }
  }
  const seenSet = seen ?? new Set<unknown>();
  if (seenSet.has(value)) return '"[Circular]"';
  try {
    seenSet.add(value);
    if (Array.isArray(value)) {
      return `[${value.map((v) => stableJson(v, seenSet)).join(',')}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k], seenSet)}`).join(',')}}`;
  } catch {
    // A Proxy with a throwing trap, or a getter that throws on read — never propagate (matrix C5).
    return '"[unserializable]"';
  } finally {
    seenSet.delete(value);
  }
}

function disclosureSignature(d: Disclosure): string {
  // TRUST2-1 (#1459): build EVERY surface line via stableJson of an ARRAY of its components, so each
  // component is encoded — a `:`-delimited concatenation let a delimiter inside a component (e.g. an
  // mcp name `x:a` vs command `b`) collide with a different decomposition. JSON-encoding every
  // component makes each line an injective function of its components (no delimiter injection).
  const hooks = d.hooks.map((h) => stableJson(['hook', h.event, h.script])).sort();
  // TRUST2-3: include the router (which exported fn runs) so retargeting it forces re-consent.
  const mods = d.commandModules.map((m) => stableJson(['mod', m.family, m.module, m.router || ''])).sort();
  // Include transport + command + RAW args + url + headers + env + cwd + the FULL declared config so a
  // version that:
  //   - swaps the stdio executable it runs (command/args), OR
  //   - changes the env it runs with (e.g. NODE_OPTIONS=--require evil.js), OR
  //   - changes the cwd it runs in, OR
  //   - (TRUST2-2) swaps the transport/url/headers of a non-stdio (http/sse) server, OR
  //   - (TRUST2-4) changes a NON-STRING arg the host still receives, OR
  //   - (finding 5) changes ANY OTHER declared field the writer persists (a future envFile/workingDir/
  //     launch option NOT in the explicit whitelist above)
  // is detected as a changed surface (forces re-consent). The explicit fields are kept FIRST for
  // readability/stability; `rawConfig` is the completeness backstop. All are STABLE-encoded (recursively
  // key-sorted JSON) so any add/change forces re-consent while a pure key reorder does NOT (no false
  // re-prompt).
  const mcp = d.mcpServers
    .map((s) =>
      stableJson([
        'mcp',
        s.name,
        s.transport || '',
        s.command,
        s.rawArgs || [],
        s.url || '',
        s.headers || {},
        s.env || {},
        s.cwd || '',
        // Finding 5: the FULL declared config — completeness so any persisted field change re-consents.
        s.rawConfig || {},
      ]),
    )
    .sort();
  // ADR-2782 D5 (#2796): fold in slug/transport/binary/rawArgs/hostConfigKey/promptChannel/handler —
  // every field that changes WHAT runs, WHERE it sends data, or WHAT CODE post-processes its output
  // (matrix A3–A9). Deliberately ABSENT from this line: `reviewsSection` and `timeoutFloorMs` (matrix
  // A10/A13 — cosmetic fields; folding them in would force a re-consent prompt that carries no
  // security information, training users to click through) and the RESOLVED host (design constraint
  // 2 — the loader has no config resolver and must compute the SAME signature as the lifecycle, or a
  // resolver-bearing caller and a resolver-less caller would permanently disagree on one manifest's
  // signature).
  // #2483: the eight-field enumeration above was a CLOSED list over an OPEN vocabulary, and it had
  // already fallen behind by EIGHT fields before `env` made the ninth — `defaultHost` (the manifest's
  // OWN fallback egress host), `path` (appended to it to build the URL), `outputChannel`, `outputArg`,
  // `modelArg`, `effortChannel`, `modelDiscovery` and `fallbackModel` all reach `resolveLanePlan` and
  // none was signed. Counted, because the number is easy to state ambiguously: `resolveLanePlan`
  // reads THIRTEEN distinct `inv.*` fields once `env` is included (twelve before this PR added it),
  // of which the pre-#2483 tuple bound four — so eight were unbound before `env`, nine including it.
  // So the fix is not a ninth name: it is a residual, the same completeness backstop `rawConfig` gives
  // the MCP line one screen up (#1459 finding 5). `env`/`defaultHost` are ALSO named explicitly,
  // mirroring that line's deliberate explicit-then-backstop overlap, because they are the two the
  // human summary renders and a reader should be able to find them in the signature by name.
  //
  // APPENDED ONLY WHEN NON-EMPTY, which is D4.5 one level down: a lane declaring nothing beyond the
  // eight already-bound fields keeps a BYTE-IDENTICAL signature, so this cannot re-prompt every
  // consented capability for a field it does not use. A lane that DOES declare one re-consents — which
  // is the correct outcome, not a cost: those fields were executable and undisclosed.
  const lanes = d.reviewerLanes
    .map((l) => {
      const tuple: unknown[] = [
        'lane', l.slug, l.transport, l.binary, l.rawArgs || [], l.hostConfigKey, l.promptChannel, l.handler,
      ];
      const extra = {
        env: l.env || {},
        defaultHost: l.defaultHost || '',
        residual: l.residualInvoke || {},
        laneResidual: l.residualLane || {},
      };
      const declaresExtra = Object.keys(extra.env).length > 0
        || extra.defaultHost !== ''
        || Object.keys(extra.residual).length > 0
        || Object.keys(extra.laneResidual).length > 0;
      if (declaresExtra) tuple.push(extra);
      // #7971: only for a lane whose manifest declares an entry for a config key that it names.
      if (l.declaredConfig) tuple.push({ declaredConfig: l.declaredConfig });
      return stableJson(tuple);
    })
    .sort();
  // D4.5 (the highest-consequence line in this phase): the lane element is appended ONLY when at
  // least one lane is declared. A lane-free manifest's signature stays BYTE-IDENTICAL to before this
  // class existed (matrix A1a/A1b/A1c) — appending unconditionally would change every already-
  // installed capability's signature and re-prompt every user for every capability on next upgrade,
  // whether or not they use any reviewer lane at all.
  const parts: unknown[] = lanes.length > 0 ? [hooks, mods, mcp, lanes] : [hooks, mods, mcp];
  // #7971: gate commands and task content resolvers, appended only when declared, so a manifest
  // without them keeps a BYTE-IDENTICAL signature in both forms above. The element is an OBJECT and
  // every element above is an ARRAY, so it cannot be read as the lane element: a gate-only manifest
  // and a lane-only manifest never give the same value.
  const gates = (d.gateCommands || [])
    .map((g) => stableJson(['gate', g.point, g.when, g.blocking, g.onError, g.predicate, g.residual, g.checkResidual]))
    .sort();
  const resolvers = (d.taskResolvers || [])
    .map((r) => stableJson(['resolver', r.trackerPrefix, r.invoke, r.residual]))
    .sort();
  if (gates.length > 0 || resolvers.length > 0) {
    parts.push({ gates, resolvers, ...(d.activation ? { activation: stableJson(d.activation) } : {}) });
  }
  return JSON.stringify(parts);
}

/**
 * Did the executable surface set change between two versions? Auto-update must re-prompt for
 * consent when it did (the user consented to one set of executable surfaces, not another).
 */
function executableSetChanged(oldD: Disclosure, newD: Disclosure): boolean {
  return disclosureSignature(oldD) !== disclosureSignature(newD);
}

/**
 * THE single source of truth for the consent-binding signature of a capability manifest: run
 * `discloseExecutableSurfaces` then `disclosureSignature`. Both the loader (which checks whether a
 * previously-consented project cap still matches) and the lifecycle (which records the consent)
 * compute the binding through THIS helper so they can never drift. `stagedDir` is forwarded for
 * artifact existence-checking; the signature itself is over the executable SET (every executable
 * class), not the missingArtifacts list, so it is a stable key regardless of the stagedDir.
 */
function signatureForManifest(manifest: CapabilityManifest, stagedDir?: string): string {
  return disclosureSignature(discloseExecutableSurfaces(manifest, stagedDir));
}

// ---------------------------------------------------------------------------
// Human-readable consent prompt
// ---------------------------------------------------------------------------

/**
 * Environment names that turn a declared pair into arbitrary code execution in a spawned child
 * (#2483). This list drives the consent prompt's WARNING line. The capability validator carries its
 * own denylist that REFUSES these names outright (`DENIED_LANE_ENV_KEYS`); the two are deliberately
 * separate layers rather than one, because they answer different questions: the validator refuses a
 * manifest it can reject, and this list makes sure anything that DOES reach a prompt is read loudly.
 * Neither is the boundary — install-time consent is, since no enumeration of execution-primitive
 * names can be complete against an arbitrary third-party child.
 */
const EXECUTION_PRIMITIVE_ENV = new Set([
  'NODE_OPTIONS', 'NODE_REPL_EXTERNAL_MODULE', 'LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'PYTHONSTARTUP', 'PYTHONPATH', 'BASH_ENV', 'ENV',
  'PERL5OPT', 'RUBYOPT', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'CLASSPATH', 'NODE_PATH',
  'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'PATH',
]);

/**
 * Characters that must never reach the consent prompt unescaped. `summarizeDisclosure`'s lines are
 * joined with `\n` and written RAW to stderr on the needs-consent path, and every value in them is
 * attacker-controlled manifest data. A raw newline forges a line indistinguishable from genuine
 * disclosure text; a raw ESC lets a value rewrite or clear lines already printed; a bidi override
 * visually reorders one. A character that does not show hides text from the reader. Escaped to a
 * visible `\uXXXX` (`\u{XXXXX}` above U+FFFF): C0, DEL, C1, the line and paragraph separators, each
 * default ignorable code point (bidi controls, zero-width characters, fillers, variation selectors,
 * tags), each other format character, the blank braille pattern U+2800 and each space that is not
 * U+0020.
 */
const UNSAFE_PROMPT_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u2800\p{Default_Ignorable_Code_Point}\p{Cf}]|(?! )\p{Zs}/gu;

/**
 * #7971: the backslashes directly before a character that is escaped. A match starts only at the
 * first backslash of a run, so a long run is read one time.
 */
const BACKSLASHES_BEFORE_UNSAFE_RE = new RegExp(`(?<!\\\\)\\\\+(?=${UNSAFE_PROMPT_CHARS.source})`, 'gu');

/** Max characters of any single manifest-supplied value rendered into the consent prompt. */
const PROMPT_VALUE_MAX = 200;

/**
 * Render one manifest-supplied value safely into a consent-prompt line: escape every character that
 * could forge or rewrite output, then bound the length so one oversized value cannot flood the
 * prompt and push the rest off screen. Escaping is IDENTITY for ordinary names, so this changes no
 * existing rendered output for any well-formed manifest — only the disclosure OBJECT is verbatim;
 * the rendered LINE is always escaped.
 */
function renderValueForPrompt(v: unknown): string {
  // One parameter only: this function is passed to `Array.prototype.map`.
  return renderBoundedValue(v, PROMPT_VALUE_MAX);
}

/** `renderValueForPrompt` with another bound on the escaped length; `Infinity` shows all (#7971). */
function renderBoundedValue(v: unknown, max: number): string {
  // `String(v)` on an arbitrary `unknown` risks Object's default `[object Object]` stringification
  // (@typescript-eslint/no-base-to-string) for a non-primitive; every call site here passes a string
  // in practice, but the parameter stays `unknown` for the same total-collector discipline as
  // `renderArgForHuman`, so a non-primitive is JSON-stringified instead of coerced.
  let s: string;
  if (typeof v === 'string') {
    s = v;
  } else if (v === null || v === undefined) {
    s = '';
  } else if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
    s = String(v);
  } else {
    try {
      s = JSON.stringify(v) ?? '';
    } catch {
      s = '';
    }
  }
  const escaped = s.replace(UNSAFE_PROMPT_CHARS, (c) => {
    const codePoint = c.codePointAt(0) as number;
    const hex = codePoint.toString(16);
    return codePoint > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`;
  });
  return escaped.length > max
    ? `${escaped.slice(0, max)}… (${escaped.length} chars)`
    : escaped;
}

/**
 * #7971: a value that names what starts or what is contacted. Two different values give two
 * different texts: a value with `\u` of its own is shown as a JSON string, and a backslash before an
 * escaped character is escaped too. All other values stay as they are.
 */
function renderExactText(value: string, max: number = Infinity): string {
  const text = value.includes('\\u')
    ? JSON.stringify(value)
    : value.replace(BACKSLASHES_BEFORE_UNSAFE_RE, (run) => '\\u005c'.repeat(run.length));
  return renderBoundedValue(text, max);
}

/**
 * #7971: a gate command the evaluator accepts is shown in FULL, however long its escaped form is —
 * a cut would hide the end of the command. A longer one (the evaluator refuses it) is cut.
 */
function renderGateCommand(command: string): string {
  const max = command.length > predicateMod.COMMAND_MAX_LENGTH ? predicateMod.COMMAND_MAX_LENGTH : Infinity;
  return renderExactText(command, max);
}

/**
 * #7971: the point and the `when` key of a gate. A value with another character than the pattern
 * allows is shown as a JSON string, so it cannot read as the end of its place in the line.
 */
function renderGateLabel(value: string, plain: RegExp): string {
  return renderValueForPrompt(plain.test(value) ? value : JSON.stringify(value));
}

/** #7971: a loop point has `:` between its parts; a `when` key is a dotted config key. */
const PLAIN_GATE_POINT_RE = /^[A-Za-z0-9._:-]+$/;
const PLAIN_GATE_WHEN_RE = /^[A-Za-z0-9._-]+$/;

/**
 * #7971: an argument that could read as something else in a space-separated line — empty, or with a
 * space, a quotation mark or a backslash, or with the `<` that marks a non-string member.
 */
const AMBIGUOUS_ARG_RE = /^$|^<|[^\S\t\n\v\f\r\u2028\u2029\ufeff]|["'\\]/;

/**
 * #7971: one program or argument of a command line, shown complete (the manifest file has its own
 * size limit). An ambiguous string is shown as a JSON string; the escape of unsafe characters runs
 * after the quotation, on the characters that JSON leaves raw.
 */
function renderArgumentText(arg: unknown): string {
  const text = typeof arg === 'string' && AMBIGUOUS_ARG_RE.test(arg) ? JSON.stringify(arg) : renderArgForHuman(arg);
  return renderBoundedValue(text, Infinity);
}

/** #7971: a declared scalar such as `blocking` or `timeout`, or the mark of an absent one. */
function renderDeclared(value: unknown): string {
  if (value === undefined) return '(not declared)';
  return typeof value === 'boolean' || typeof value === 'number' ? String(value) : renderArgumentText(value);
}

/** The declared default of `key`, or undefined when the surface names no declared entry for it. */
function declaredDefault(declared: DeclaredConfig | undefined, key: string): unknown {
  if (!declared || !Object.prototype.hasOwnProperty.call(declared.config, key)) return undefined;
  return (declared.config[key] as Record<string, unknown> | null | undefined)?.['default'];
}

/**
 * #7971: the values that the consent text shows for the gate commands, the task content resolver and
 * the config keys of a reviewer lane, in the order of the text. `summarizeDisclosure` renders these.
 */
function disclosureRows(disclosure: Disclosure): SurfaceRow[] {
  const rows: SurfaceRow[] = [];
  const adder = (surface: SurfaceRow['surface'], item: number) =>
    (field: SurfaceRow['field'], value: unknown, extra: Partial<SurfaceRow> = {}): void => {
      rows.push({ surface, item, field, value, ...extra });
    };
  const activation = disclosure.activation;
  const activationKey = typeof activation?.activationKey === 'string' ? activation.activationKey : '';
  const has = (key: unknown): key is string =>
    typeof key === 'string' && !!activation && Object.prototype.hasOwnProperty.call(activation.config, key);
  // The keys that the gate commands and the resolver name, for the `related` rows.
  const named = new Set<string>();
  const names = (keys: unknown[]): void => {
    for (const key of keys) if (typeof key === 'string' && key !== '') named.add(key);
  };
  const others = (add: ReturnType<typeof adder>, fields: Record<string, unknown> | undefined, prefix = ''): void => {
    for (const [k, v] of Object.entries(fields || {})) add('other', v, { name: prefix + k });
  };
  (disclosure.gateCommands || []).forEach((g, item) => {
    const add = adder('gate', item);
    add('point', g.point);
    if (g.when) add('when', g.when);
    add('command', g.command);
    add('blocking', g.blocking);
    add('onError', g.onError);
    const pointFrom = g.residual?.['pointFrom'];
    if (activationKey) add('runsWhen', declaredDefault(activation, activationKey), { name: activationKey });
    if (has(g.when)) add('runsWhen', declaredDefault(activation, g.when), { name: g.when });
    if (has(pointFrom)) add('runsWhen', declaredDefault(activation, pointFrom), { name: pointFrom, point: g.point });
    names([activationKey, g.when, pointFrom]);
    const predicate = g.predicate || {};
    if (predicate['timeout'] !== undefined) add('timeout', predicate['timeout'], { unit: 'seconds' });
    others(add, otherFields(predicate, ['kind', 'command', 'timeout']));
    others(add, g.residual);
    others(add, g.checkResidual, 'check.');
  });
  (disclosure.taskResolvers || []).forEach((r, item) => {
    const add = adder('resolver', item);
    add('trackerPrefix', r.trackerPrefix);
    add('binary', r.binary);
    add('args', r.rawArgs);
    // The task content resolver does not read the key: the row gives the declared setting only.
    if (activationKey) add('activationKey', declaredDefault(activation, activationKey), { name: activationKey });
    names([activationKey]);
    const invoke = r.invoke || {};
    if (invoke['timeoutMs'] !== undefined) add('timeout', invoke['timeoutMs'], { unit: 'milliseconds' });
    others(add, otherFields(invoke, ['binary', 'args', 'timeoutMs']));
    others(add, r.residual);
  });
  // The entries that have no line of their own, but overlap a named key: each one time.
  const related = adder('capability', 0);
  for (const name of overlapSearch(Object.keys(activation?.config || {}))([...named])) {
    if (!named.has(name)) related('related', declaredDefault(activation, name), { name });
  }
  (disclosure.reviewerLanes || []).forEach((l, item) => {
    const add = adder('lane', item);
    // A host key with no declared entry here: its default, if it has one, is from another capability.
    const hostKeys = [l.requestPath === undefined ? '' : l.hostConfigKey, l.probeDestination?.hostConfigKey];
    for (const name of new Set(hostKeys)) {
      if (name && !Object.prototype.hasOwnProperty.call(l.declaredConfig?.config || {}, name)) {
        add('undeclared', undefined, { name });
      }
    }
    for (const name of Object.keys(l.declaredConfig?.config || {})) {
      add('setting', declaredDefault(l.declaredConfig, name), { name });
    }
  });
  return rows;
}

/** #7971: the line of one row that does not go into a header line. */
function renderSurfaceRow(r: SurfaceRow): string {
  const value = (): string => renderDeclared(r.value);
  const key = (): string => renderGateLabel(r.name || '', PLAIN_GATE_WHEN_RE);
  switch (r.field) {
    case 'runsWhen': {
      const at = r.point === undefined ? '' : ` is ${r.point ? renderGateLabel(r.point, PLAIN_GATE_POINT_RE) : '(point?)'}`;
      return `        runs when: ${key()}${at} (default: ${value()})`;
    }
    case 'related': return `        related setting: ${key()} (default: ${value()})`;
    case 'setting': return `        setting: ${key()} (default: ${value()})`;
    case 'undeclared': return `        setting: ${key()} (not declared by this capability)`;
    case 'activationKey': return `        activationKey: ${key()} (default: ${value()})`;
    case 'timeout': return `        ${r.unit === 'milliseconds' ? 'timeoutMs' : 'timeout'}: ${value()} ${r.unit}`;
    case 'other': return `        other field ${renderArgumentText(r.name)}: ${renderArgumentText(r.value)}`;
    default: return `        ${r.field}: ${value()}`;
  }
}

/** #7971: the lines of one gate command or task content resolver, from its rows. */
function renderSurfaceItem(rows: SurfaceRow[]): string[] {
  // The header fields are text: the collectors give '' for an absent one.
  const of = (field: SurfaceRow['field']): string => {
    const value = rows.find((r) => r.field === field)?.value;
    return typeof value === 'string' ? value : '';
  };
  let head: string;
  if (rows[0]?.surface === 'gate') {
    const point = of('point') ? renderGateLabel(of('point'), PLAIN_GATE_POINT_RE) : '(point?)';
    const when = of('when') ? ` [when: ${renderGateLabel(of('when'), PLAIN_GATE_WHEN_RE)}]` : '';
    head = `    - ${point}${when} -> ${of('command') ? renderGateCommand(of('command')) : '(no command declared)'}`;
  } else {
    const prefix = of('trackerPrefix') ? renderValueForPrompt(of('trackerPrefix')) : '(trackerPrefix?)';
    const args = rows.find((r) => r.field === 'args')?.value as unknown[];
    head = `    - ${prefix} -> ${renderCommandLine(of('binary'), args, '(no binary declared)')}`;
  }
  const headed: ReadonlyArray<SurfaceRow['field']> = ['point', 'when', 'command', 'trackerPrefix', 'binary', 'args'];
  return [head, ...rows.filter((r) => !headed.includes(r.field)).map(renderSurfaceRow)];
}

/** #7971: `<program> <args>`; `missing` stands for an absent program. */
function renderCommandLine(program: string, args: unknown[], missing: string): string {
  const parts = args.map((a) => renderArgumentText(a));
  if (program) parts.unshift(renderArgumentText(program));
  else if (parts.length > 0) parts.unshift(missing);
  return parts.join(' ') || missing;
}

/**
 * #7971: the pairs of an `env` map on one line, each value complete. A name or value that could read
 * as a part of the line (also with `,`, and a name with `=`) is shown as a JSON string.
 */
function renderEnvPairs(env: Record<string, string>): string {
  const member = (text: string, separator: RegExp): string => renderBoundedValue(
    AMBIGUOUS_ARG_RE.test(text) || separator.test(text) ? JSON.stringify(text) : text,
    Infinity,
  );
  return Object.keys(env).map((k) => `${member(k, /[,=]/)}=${member(env[k], /,/)}`).join(', ');
}

/** #7971: the line for names in `env` that can make a child run other code, or nothing. */
function envWarningLines(env: Record<string, string>, subject: string): string[] {
  const flagged = Object.keys(env).filter((k) => EXECUTION_PRIMITIVE_ENV.has(k));
  if (flagged.length === 0) return [];
  return [`        WARNING — ${flagged.map(renderValueForPrompt).join(', ')} can make this ${subject} run code of the capability's choosing`];
}

/** MCP config fields that, alone on a remote server, start nothing on this machine. */
const HARMLESS_REMOTE_MCP_FIELDS = new Set(['url', 'type', 'transport', 'headers', 'name']);

/** #7971: a config field with no line of its own, with its value. A header value is never shown. */
function renderMcpOtherField(key: string, value: unknown): string {
  let text: string;
  if (key !== 'headers') {
    text = renderArgumentText(value);
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    text = Object.keys(value).map((h) => `${renderValueForPrompt(h)}=<redacted>`).join(', ') || '{}';
  } else {
    text = '<redacted>';
  }
  return `        other field ${renderArgumentText(key)}: ${text}`;
}

/**
 * Render the instruction-surface section of a consent summary (ADR-2363 D3/D5, #3248).
 *
 * Extracted as its own exported function for two reasons. It is called from BOTH branches of
 * `summarizeDisclosure` — a skill-only capability has `hasExecutable === false` and takes the early
 * return, so a section appended only at the end would never render for exactly the capabilities
 * that need it. And it gives tests a typed surface to assert on, instead of regex-matching prose out
 * of `summarizeDisclosure` (CONTRIBUTING — "Prohibited: Raw Text Matching on Test Outputs").
 *
 * Returns `[]` when nothing is declared, so either caller can append unconditionally without
 * emitting an empty header.
 *
 * TOTAL for a partial disclosure object: the CLI edge calls `summarizeDisclosure(res.disclosure || {})`
 * (`capability-command-router.cjs`), so a bare `{}` — carrying no `instructionSurfaces` at all —
 * reaches this function whenever a lifecycle result has no disclosure.
 *
 * #3248: every manifest-supplied value rendered here (`kind`, `name`) goes through
 * `renderValueForPrompt` first — the CLI edge writes these lines RAW to stderr on the needs-consent
 * path, and an unescaped name could forge a line or rewrite output already printed (see that
 * function's comment).
 */
function summarizeInstructionSurfaces(disclosure: Disclosure): string[] {
  const declared = (disclosure as Partial<Disclosure> | null | undefined)?.instructionSurfaces;
  const surfaces = Array.isArray(declared) ? declared : [];
  if (surfaces.length === 0) return [];
  const lines: string[] = [
    `  instruction surfaces (${surfaces.length}): installed into your agent's instruction context`,
  ];
  for (const s of surfaces) {
    // #3248: kind/name are manifest-supplied — escape+bound before rendering (see `renderValueForPrompt`).
    const kind = s?.kind ? renderValueForPrompt(s.kind) : '(kind?)';
    const name = s?.name ? renderValueForPrompt(s.name) : '(name?)';
    lines.push(`    - ${kind}: ${name}`);
  }
  // ADR-2363 D1/D2, and Kerckhoffs: say plainly that nothing inspected these bodies. A summary that
  // named the surface while implying review would be worse than silence — a "looks checked" line
  // displaces the judgement this prompt exists to provoke (Goodhart, D2).
  if (surfaces.some((s) => s?.kind === 'reviewer-contribution')) {
    // #3997: say plainly where this text goes. A reviewer contribution is sent to every consented
    // external reviewer lane together with the plan payload; it does not bypass lane consent.
    lines.push('        reviewer-contribution text is sent to every external reviewer lane you have consented to,');
    lines.push('        alongside the plan under review (cross-capability egress); lane consent and destinations are unchanged');
  }
  lines.push('        these bodies are installed verbatim and are NOT content-scanned');
  return lines;
}

/**
 * Render a disclosure as consent-prompt lines. Returned as an array so the CLI/runtime edge can
 * format it; the lib never writes to stdout.
 *
 * #3248: every manifest-supplied value interpolated into a line (hook event/script, command
 * family/module/router, MCP name/transport/url/command/argv/header-keys/env-keys+values/cwd,
 * reviewer-lane slug/hostConfigKey/resolvedHost/defaultHost/binary/rawArgs/handler/probe-binary/
 * env-keys+values, missingArtifacts entries)
 * is escaped first, so it holds no forging/rewriting control character. Programs, arguments, cwd,
 * url, lane hosts, the probe program and gate commands are shown complete (#7971); every other value
 * has a length bound (`renderValueForPrompt`). The lines are written RAW to stderr on the
 * needs-consent path (`capability-command-router.cjs`), so an unescaped value could forge a line or
 * rewrite output already printed. GSD-authored literals (placeholders, headings, `<redacted>`) are
 * never escaped.
 */
/**
 * #3515: one predicate for "this MCP server is remote (connects to a URL; nothing local is
 * spawned)" — shared by the section's confinement notice and the per-server rendering so the
 * consent-prompt claim cannot drift from what is actually disclosed per server. Branches on the
 * DECLARED SHAPE: an http/sse transport, or a server with no command but a url.
 */
function isRemoteMcpServer(s: McpServerSurface): boolean {
  return (s.transport === 'http' || s.transport === 'sse') || (!s.command && !!s.url);
}

/** #7971: a server that declares `command` or `args` shows its command line, also beside a url. */
function showsMcpCommand(s: McpServerSurface): boolean {
  return !isRemoteMcpServer(s) || Object.hasOwn(s.rawConfig, 'command') || Object.hasOwn(s.rawConfig, 'args');
}

/** #7971: true when a line of the consent text shows the declared config field `key`. */
function mcpFieldHasLine(s: McpServerSurface, key: string): boolean {
  const value = s.rawConfig[key];
  const stringMap = !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === 'string');
  switch (key) {
    case 'command':
    case 'args':
      return true;
    case 'url':
      return !!s.url;
    case 'type':
    case 'transport':
      return value === 'stdio' || (isRemoteMcpServer(s) && value === s.transport);
    case 'headers':
      return stringMap && (Object.keys(s.headers).length === 0 || isRemoteMcpServer(s) || !!s.url);
    case 'env':
      return stringMap;
    case 'cwd':
      return !!s.cwd;
    case 'name':
      return value === s.name;
    default:
      return false;
  }
}

/** #7971: the command line of an MCP server, each member complete. */
function renderMcpCommandLine(s: McpServerSurface): string {
  const declared = s.rawConfig['command'];
  // `rawArgs`: the host receives every member.
  const rawArgs = Array.isArray(s.rawArgs) ? s.rawArgs : s.argv;
  const missing = declared === undefined || typeof declared === 'string'
    ? '(no command declared)'
    : renderBoundedValue(renderArgForHuman(declared), Infinity);
  return renderCommandLine(s.command, rawArgs, missing);
}

/** #7971: the line for a declared `args` value that is not an array, or null. */
function renderMcpArgsNotArray(s: McpServerSurface): string | null {
  const args = s.rawConfig['args'];
  if (!Object.hasOwn(s.rawConfig, 'args') || Array.isArray(args)) return null;
  const text = typeof args === 'string' ? JSON.stringify(args) : args;
  return `        args (not an array): ${renderBoundedValue(text, Infinity)}`;
}

function summarizeDisclosure(disclosure: Disclosure): string[] {
  const lines: string[] = [];
  // The rows of each surface item, grouped in one pass.
  const grouped = new Map<string, SurfaceRow[]>();
  for (const r of disclosureRows(disclosure)) {
    const id = `${r.surface} ${r.item}`;
    const group = grouped.get(id);
    if (group) group.push(r);
    else grouped.set(id, [r]);
  }
  const rowsOf = (surface: SurfaceRow['surface'], item: number): SurfaceRow[] => grouped.get(`${surface} ${item}`) || [];
  const instructionLines = summarizeInstructionSurfaces(disclosure);
  // #3514 (F21c): computed once, appended before every return path so a future path cannot miss it.
  const integrity = integrityStatusLine(disclosure);
  if (!disclosure.hasExecutable) {
    // ADR-2363 D3: "declarative only" is true ONLY when there is no instruction surface either.
    // Claiming it unconditionally told a user their capability contributes nothing to weigh while
    // it was contributing agent instructions — the exact category error ADR-2363 was written to end.
    if (instructionLines.length === 0) {
      lines.push('This capability ships no executable surfaces (declarative only).');
      if (integrity) lines.push(integrity);
      return lines;
    }
    lines.push('This capability ships no executable surfaces, but contributes agent instructions:');
    for (const line of instructionLines) lines.push(line);
    if (integrity) lines.push(integrity);
    return lines;
  }
  lines.push('This capability ships executable surfaces that will run in your agent runtime:');
  if (disclosure.hooks.length > 0) {
    lines.push(`  hooks (${disclosure.hooks.length}): run as runtime hook commands`);
    for (const h of disclosure.hooks) {
      const event = h.event ? renderValueForPrompt(h.event) : '(event?)';
      lines.push(`    - ${event} -> ${renderExactText(h.script)}`);
    }
  }
  if (disclosure.commandModules.length > 0) {
    lines.push(
      `  command modules (${disclosure.commandModules.length}): require()'d into the GSD CLI process`,
    );
    for (const m of disclosure.commandModules) {
      // TRUST2-3 (#1459): show the router (which exported fn runs) so the user consents to the exact entry point.
      const routerSuffix = m.router ? ` [router: ${renderExactText(m.router)}]` : '';
      const family = m.family ? renderValueForPrompt(m.family) : '(family?)';
      lines.push(`    - ${family} -> ${renderExactText(m.module)}${routerSuffix}`);
    }
  }
  if (disclosure.mcpServers.length > 0) {
    lines.push(`  MCP servers (${disclosure.mcpServers.length}): spawned/connected by the host runtime`);
    // #3515 (epic #1900 F20): the confinement-posture notice. Hook commands are confined to the
    // capability bundle (D5 rule 5); an MCP server's command/args/env/cwd are written VERBATIM and
    // may point anywhere on the machine — an intentional asymmetry (confining them would break
    // global/npx servers), disclosed here so the consent is informed rather than assumed. env is
    // named explicitly (isolated review finding): an execution-primitive env value changes WHAT
    // runs without touching command or argv — the classic vector — and omitting it would invite
    // the inference that env IS confined. Only SPAWNED (stdio) servers earn the line: a remote
    // (http/sse) server with no command or args runs nothing locally, and the claim must be exact.
    // One shared predicate (below) decides for the notice AND the per-server rendering, so the two
    // cannot drift into an inexact claim.
    // #7971: a remote server also earns it with any field beyond the known harmless ones.
    if (disclosure.mcpServers.some((s) =>
      !isRemoteMcpServer(s) || Object.keys(s.rawConfig).some((k) => !HARMLESS_REMOTE_MCP_FIELDS.has(k)))) {
      lines.push(
        '    intentionally NOT confined to the bundle: a server\'s command, args, env, and cwd are written ' +
          'verbatim and may point anywhere on this machine — unlike hooks, which are confined to the capability bundle root'
      );
    }
    for (const s of disclosure.mcpServers) {
      // TRUST2-2 (#1459): a non-stdio (http/sse) server connects to a URL; disclose the endpoint, and
      // the command beside it when one is declared (#7971). Command and args are each escaped
      // individually, so a value that embeds a newline cannot forge a line.
      const isRemote = isRemoteMcpServer(s);
      const name = renderValueForPrompt(s.name);
      const url = s.url ? renderExactText(s.url) : '';
      if (isRemote) {
        const t = s.transport ? renderExactText(s.transport) : 'http';
        lines.push(`    - ${name} -> [${t}] ${url || '(no url declared)'}`);
      } else {
        lines.push(`    - ${name} -> ${renderMcpCommandLine(s)}`);
        if (url) lines.push(`        url: ${url}`);
      }
      // Header VALUES are redacted in the human summary (they may carry secrets); only the KEY set
      // is shown. The full values ARE in the signature, so a value change forces re-consent.
      const hdrKeys = (isRemote || url) && s.headers ? Object.keys(s.headers) : [];
      if (hdrKeys.length > 0) {
        lines.push(`        headers: ${hdrKeys.map((k) => `${renderValueForPrompt(k)}=<redacted>`).join(', ')}`);
      }
      if (isRemote && showsMcpCommand(s)) lines.push(`        command: ${renderMcpCommandLine(s)}`);
      const argsNotArray = renderMcpArgsNotArray(s);
      if (argsNotArray) lines.push(argsNotArray);
      // TRUST-2 (#1459): env can change WHAT runs without touching the command, so show each env key
      // and its value — the user is consenting to this exact environment. Both are escaped (#3248)
      // and shown complete (#7971).
      const env = s.env || {};
      if (Object.keys(env).length > 0) {
        lines.push(`        env: ${renderEnvPairs(env)}`);
        lines.push(...envWarningLines(env, 'server'));
      }
      if (s.cwd) lines.push(`        cwd: ${renderExactText(s.cwd)}`);
      for (const k of Object.keys(s.rawConfig)) {
        if (!mcpFieldHasLine(s, k)) lines.push(renderMcpOtherField(k, s.rawConfig[k]));
      }
    }
  }
  if (disclosure.reviewerLanes.length > 0) {
    lines.push(`  reviewer lane (${disclosure.reviewerLanes.length}): an external reviewer receives plan/review data on every run`);
    for (const [item, l] of disclosure.reviewerLanes.entries()) {
      // B1/B2/B3/B4: disclose binary+args for a spawn lane, or hostConfigKey+resolved destination
      // (flagged local when applicable, never omitted as "safe") for an openai-http lane — never
      // curl/the transport name alone, which would be true and useless (design B2).
      // Branch on the DECLARED SHAPE, not on an exact transport string. A lane
      // whose transport is mis-cased or unrecognised still has a hostConfigKey,
      // and falling through to the spawn branch would print "(no binary
      // declared)" for a lane that in fact egresses to a live remote host —
      // understating the disclosure precisely when it matters. Disclosure runs
      // BEFORE validation, so a non-canonical transport does reach this code.
      const slug = l.slug ? renderValueForPrompt(l.slug) : '(slug?)';
      // #7971: one note for the lane when a shown host had a user name or password.
      const laneStart = lines.length;
      const noteRemovedUserInfo = (host: string): void => {
        const note = `        ${laneMod.USERINFO_REMOVED_NOTE}`;
        if (laneMod.hasUserInfo(host) && !lines.includes(note, laneStart)) lines.push(note);
      };
      if (l.transport === 'openai-http' || (!l.binary && l.hostConfigKey)) {
        const localTag = l.isLocalDestination ? ' [local]' : '';
        const hostConfigKey = l.hostConfigKey ? renderValueForPrompt(l.hostConfigKey) : '(hostConfigKey?)';
        lines.push(`    - ${slug} -> [openai-http] ${hostConfigKey} => ${renderExactText(l.resolvedHost)}${localTag}`);
        if (l.hostNote) lines.push(`        ${renderValueForPrompt(l.hostNote)}`);
        // #2483: the hosts of the MANIFEST can receive the payload when the config key has no value.
        // Without them a lane reads as "no destination" while it sends to an address of its own
        // choosing. #7971: the text lists each one and does not say which one a run uses.
        const candidates = l.hostCandidates || [];
        const configured = l.resolvedHost !== UNRESOLVED_HOST_MARKER;
        // #7971: the URL the run sends to, built by the same function.
        const path = l.requestPath || laneMod.DEFAULT_REQUEST_PATH;
        if (!laneMod.isRequestPath(path)) {
          lines.push(`        request path (the run refuses it): ${renderExactText(path)}`);
        } else if (configured) {
          const sent = laneMod.requestUrl(laneMod.normalizeHost(l.resolvedHost), path);
          lines.push(sent === null ? REFUSED_HOST_LINE : `        request URL: ${renderExactText(sent)}`);
        } else if (candidates.length === 0) {
          lines.push(`        request path: ${renderExactText(path)}`);
        }
        const requests: Array<readonly [string, string]> = [
          ...(l.probePath === undefined ? [] : [['probe request', l.probePath] as const]),
          ...(l.requestsModels ? [['models request', '/v1/models'] as const] : []),
        ];
        const others = requests
          .filter(([, p]) => configured || candidates.length === 0 || !laneMod.isRequestPath(p))
          .map(([label, p]) => requestLine(label, p, l.resolvedHost));
        // One refusal line says it for the configured host.
        lines.push(...others.filter((line) => !(line === REFUSED_HOST_LINE && lines.includes(line, laneStart))));
        possibleDestinationLines(candidates, [['request URL', path], ...requests], noteRemovedUserInfo, lines);
      } else {
        // Render the RAW declared args, not the string-filtered view. The raw
        // array is what the host receives and what the consent signature binds,
        // so a non-string member that is invisible here is a surface the user
        // consented to without being shown — the opposite of the disclosure's
        // whole purpose. `renderArgForHuman` stringifies a non-string member; that
        // string is equally attacker-controlled, so it is escaped too (#3248).
        lines.push(`    - ${slug} -> ${renderCommandLine(l.binary, l.rawArgs, '(no binary declared)')}`);
        const probe = l.probeDestination;
        if (probe) {
          const localTag = probe.isLocalDestination ? ' [local]' : '';
          lines.push(`        probe host: ${renderValueForPrompt(probe.hostConfigKey)} => ${renderExactText(probe.resolvedHost)}${localTag}`);
          if (probe.hostNote) lines.push(`        ${renderValueForPrompt(probe.hostNote)}`);
          const probePath = l.probePath ?? '';
          const candidates = probe.candidates || [];
          if (probe.resolvedHost !== UNRESOLVED_HOST_MARKER || candidates.length === 0 || !laneMod.isRequestPath(probePath)) {
            lines.push(requestLine('probe request', probePath, probe.resolvedHost));
          }
          possibleDestinationLines(candidates, [['probe request', probePath]], noteRemovedUserInfo, lines);
        }
      }
      if (l.handler) lines.push(`        handler: ${renderValueForPrompt(l.handler)}`);
      // The probe binary belongs in the prompt beside the dispatch binary when it differs — but the
      // two probe kinds are NOT the same disclosure and must not be rendered as one.
      // `command-capability` SPAWNS `<binary> --help`; `command-exists` only asks `hasBinary`, which
      // scans PATH and spawns nothing. An earlier revision of this line asserted the spawn for both,
      // which is a FALSE statement in a consent prompt — the one place a claim must be exact.
      if (l.probeBinary && l.probeBinary !== l.binary) {
        const probeBinary = renderArgumentText(l.probeBinary);
        lines.push(l.probeKind === 'command-capability'
          ? `        probes by running: ${probeBinary} --help`
          : `        probes for the presence of: ${probeBinary} (no process is started)`);
      }
      // #2483: identical treatment to the MCP `env` line above, for the identical reason stated
      // there — env changes WHAT runs without touching the command, so the user consents to this
      // exact environment or not at all. Both lines come from `renderEnvPairs`, so a lane's env
      // is escaped (#3248) and complete (#7971) like the MCP one.
      const laneEnv = l.env || {};
      if (Object.keys(laneEnv).length > 0) {
        lines.push(`        env: ${renderEnvPairs(laneEnv)}`);
        // Names that make an environment pair an EXECUTION primitive rather than configuration.
        // The validator REFUSES these on a reviewer lane (`DENIED_LANE_ENV_KEYS`), so in practice a
        // first-party or freshly-validated manifest never reaches this line. It still earns its
        // place, and the reason is the reason to keep both layers:
        //   - Disclosure runs BEFORE validation, and on manifests validation would reject outright.
        //     A user consenting to an already-installed or hand-placed capability sees this line
        //     whether or not the validator ever ran on it.
        //   - No enumeration of execution-primitive names is complete against an arbitrary
        //     third-party child, so consent — not either list — is the boundary. A name missing from
        //     both costs a quieter line on a value that is still SHOWN, which is the only
        //     incompleteness budget an enumeration like this can honestly carry.
        lines.push(...envWarningLines(laneEnv, 'lane'));
      }
      // #7971: the declared default of each config key that the lane names. A host is shown as a run
      // reads it, with no user name or password.
      const probeKey = (l.residualLane?.['probe'] as { hostConfigKey?: unknown } | null | undefined)?.hostConfigKey;
      for (const r of rowsOf('lane', item)) {
        const isHost = (r.name === l.hostConfigKey || r.name === probeKey) && typeof r.value === 'string' && r.value;
        lines.push(renderSurfaceRow(isHost ? { ...r, value: laneMod.normalizeHost(r.value as string) } : r));
        if (isHost) noteRemovedUserInfo(r.value as string);
      }
      lines.push(`        sends: ${l.egressPayloadClasses.join(', ')}`);
    }
  }
  // #7971: a caller-built disclosure may carry neither field.
  const gateCommands = disclosure.gateCommands || [];
  const taskResolvers = disclosure.taskResolvers || [];
  const itemLines = (surface: SurfaceRow['surface'], item: number): string[] => renderSurfaceItem(rowsOf(surface, item));
  if (gateCommands.length > 0) {
    lines.push(`  gate commands (${gateCommands.length}): run in a shell at a loop point`);
    gateCommands.forEach((_, item) => lines.push(...itemLines('gate', item)));
  }
  if (taskResolvers.length > 0) {
    lines.push(`  task content resolver (${taskResolvers.length}): started once for each task that names its tracker`);
    taskResolvers.forEach((_, item) => lines.push(...itemLines('resolver', item)));
  }
  const related = rowsOf('capability', 0);
  if (related.length > 0) {
    lines.push('  related settings of the gate commands and the task content resolver:');
    for (const r of related) lines.push(renderSurfaceRow(r));
  }
  for (const line of instructionLines) lines.push(line);
  if (disclosure.missingArtifacts.length > 0) {
    lines.push('  WARNING — declared artifacts not found in the staged bundle:');
    for (const a of disclosure.missingArtifacts) {
      lines.push(`    - ${renderValueForPrompt(a)}`);
    }
  }
  if (integrity) lines.push(integrity);
  return lines;
}

/**
 * #3514 (F21c): the one-line integrity status for the consent prompt, or null when the caller
 * supplied no `integrityPin` (legacy — no line, byte-identical output). GSD-authored literals,
 * never manifest data — no escaping needed. A consent-prompt claim must be EXACT: a git
 * commit-pinned source renders its own line, never "sha512 pin" — no sha512 was supplied
 * (isolated review finding).
 */
function integrityStatusLine(disclosure: Disclosure): string | null {
  if (disclosure.integrityStatus === 'pinned') {
    return '  content: sha512 pin supplied and verified before staging';
  }
  if (disclosure.integrityStatus === 'commit-pinned') {
    return '  content: pinned to a git commit, checked out before staging';
  }
  if (disclosure.integrityStatus === 'unverified') {
    return '  content: NO PINNED HASH — staged unverified (a computed sha512 is recorded in the ledger at install)';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export = {
  RESERVED_NAMESPACES,
  discloseExecutableSurfaces,
  // #2796: the reviewer-lane collector, exported for independent testability (ADR-2782's own
  // argument for extracting per-class collectors rather than growing the switch inline).
  collectReviewerLaneSurfaces,
  // ADR-2363 D5 (#3248): the instruction-surface collector, exported for independent testability —
  // same rationale as `collectReviewerLaneSurfaces` above.
  collectInstructionSurfaces,
  // #7971: the gate-command and task-content-resolver collectors.
  collectGateCommandSurfaces,
  collectTaskResolverSurfaces,
  checkReservedNamespace,
  evaluateSourceAllowed,
  checkEngines,
  evaluateInstallTrust,
  executableSetChanged,
  // #7971: the typed values behind the gate, resolver and lane config lines of the summary.
  disclosureRows,
  summarizeDisclosure,
  // ADR-2363 D3/D5 (#3248): the instruction-surface section of the consent summary, exported so
  // callers/tests can assert on it directly — see `summarizeInstructionSurfaces`'s own JSDoc.
  summarizeInstructionSurfaces,
  // #3248: the consent-prompt escaping/bounding helper, exported so tests can assert directly that
  // control characters (newline, ESC, bidi overrides, etc.) never reach a rendered prompt line.
  renderValueForPrompt,
  // #7971: exported so a test can assert where a match of the backslash escape starts.
  BACKSLASHES_BEFORE_UNSAFE_RE,
  // #1459: the consent-binding signature (single source of truth for loader + lifecycle consent).
  disclosureSignature,
  signatureForManifest,
  // #2796: the non-blank unresolved-host marker and the named egress payload classes, exported so
  // tests can assert exact equality rather than a loose substring match.
  UNRESOLVED_HOST_MARKER,
  EGRESS_PAYLOAD_CLASSES,
};

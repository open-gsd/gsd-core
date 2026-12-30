# GSD Core security model

> **Explanation** — This document describes *why* GSD Core has the security
> posture it does and *how the layers fit together*. It is not a reference for
> every hook parameter. For the `/gsd-secure-phase` command and its options,
> see [Commands](../COMMANDS.md). For the implementation-level hook
> architecture, see [Architecture § Hook System](../ARCHITECTURE.md#hook-system).
> For the org-wide security baseline (scanner controls, incident checklists,
> ownership model), see [SECURITY.md](../../SECURITY.md).

---

## Why AI-driven development needs a dedicated security posture

A conventional code editor does not execute arbitrary packages on your behalf.
GSD Core does. The research → plan → execute pipeline automates the full path
from "name a package" to "run `npm install <package>`", from "write a
planning artifact" to "use that artifact as an LLM system prompt". Each
automation step removes a human from the loop — and each removal is a
potential attack surface.

GSD Core's security model is built around one organising principle:
**defence in depth**. No single control is assumed to be perfect. Several
overlapping layers each reduce a distinct class of risk, and together they
make the attack surface substantially harder to exploit without eliminating
it entirely. The honest summary at the end of this document explains what the
system cannot protect against.

---

## Layer 1 — Supply-chain protection: the Package Legitimacy Gate

### The threat

AI models hallucinate package names. This is not a fringe failure mode: 2025
research documents roughly 20 % of AI-generated package references as
hallucinated names that do not correspond to legitimate packages. A subset of
those hallucinated names — approximately 43 % in the same research — recur
consistently across prompts, meaning an attacker can observe which names AI
tools commonly produce and pre-register those names on npm, PyPI, or
crates.io with malicious post-install scripts. The technique is called
*slopsquatting*.

The insidious quality of slopsquatting is that a hallucinated name that passes
`npm view` *looks legitimate*. The registry entry proves only that someone
registered the name — not that the package does what the AI said it does, not
that it has any legitimate users, and not that its install scripts are safe.
Without a gate, a hallucinated name would flow undetected through GSD's
researcher → planner → executor pipeline and eventually run as
`npm install <attacker-package>` on your machine.

### How the gate works

The gate operates across three pipeline stages:

**Research stage.** When `gsd-phase-researcher` recommends external packages,
it runs `gsd-tools query package-legitimacy check --ecosystem <npm|pypi|crates>
<pkgs>` against each one. Verdicts (`OK|SUS|SLOP`) are computed from live
registry APIs against thresholds `{ minAgeDays: 30, minWeeklyDownloads: 1000,
requireRepo: true }`, plus terminal short-circuits for non-existence and
suspicious `postinstall` scripts. The results are written to a `## Package
Legitimacy Audit` table in `RESEARCH.md`. Packages tagged `[SLOP]`
(high-confidence hallucination or attacker-registered) are **stripped from
`RESEARCH.md` entirely** before the file is saved. They never reach the
planner.

**Planning stage.** `gsd-planner` reads the Audit table. For any package
tagged `[SUS]` (suspicious: newly registered, low download count, no source
repository, or naming pattern close to a popular package) or `[ASSUMED]`
(sourced from WebSearch rather than direct registry verification), the planner
**inserts a `checkpoint:human-verify` task** before the install step. The
checkpoint includes a direct link to the registry page and specific things to
look for: maintainer history, issue-tracker activity, absence of suspicious
install scripts.

**Execution stage.** If an install fails, `gsd-executor` **surfaces a
checkpoint and stops**. It does not silently try an alternative package name —
which could itself be malicious. This is an explicit rule in the executor's
behaviour (RULE 3 in the executor agent definition).

### Why WebSearch packages are always `[ASSUMED]`

Package names discovered through WebSearch are tagged `[ASSUMED]` regardless
of whether `npm view` succeeds. A package that exists on the registry is not
the same as a package that is safe to install. `npm view` proves registration,
not legitimacy. The `[ASSUMED]` tag triggers the same human-verify checkpoint
as `[SUS]`, ensuring that any unverified web-discovered recommendation always
gets a human review before installation.

### Ecosystem coverage

The gate resolves signals directly from each ecosystem's registry API rather
than a single generic check:

- Node.js: `registry.npmjs.org` (age, repository URL, `postinstall` script)
  plus `api.npmjs.org/downloads` (weekly downloads)
- Python: `pypi.org/pypi/<pkg>/json` (age, repository URL)
- Rust: the crates.io API (age, weekly downloads, repository URL)

This covers cross-ecosystem hallucination, which occurs at roughly 9 %
according to 2025 USENIX research — cases where an AI recommends a package
that exists in one ecosystem but not the one actually in use.

### Graceful degradation

Each registry adapter has a 5-second timeout and returns degraded (all-null)
signals on a failed lookup rather than throwing. Missing signals surface as
`unknown-age` / `unknown-downloads` reasons, which push a package to `[SUS]`
— and `[SUS]` is gated behind the same `checkpoint:human-verify` task as
`[ASSUMED]`. The gate fails toward human review, not silence, and research
and planning proceed normally: nothing here hard-fails on a network or tool
outage.

`slopcheck` is an optional adapter that can only escalate a verdict, never
lower it, and is not the install-or-degrade gate. No shipped configuration
wires it; its absence leaves registry-API verdicts intact rather than
downgrading everything to `[ASSUMED]`.

---

## Layer 2 — Prompt injection defences

### The threat

GSD Core generates Markdown files that become LLM system prompts. The
research pipeline reads external web content; the planning pipeline
incorporates user-supplied text (`--text-file`, `--prd`); the execution
pipeline writes planning artifacts that are later re-read as agent context.
Any user-controlled text flowing into these artifacts is a potential
**indirect prompt injection** vector — an attacker-controlled string that,
once inside a system prompt, attempts to override the agent's instructions or
exfiltrate information.

### How the defences work

GSD Core addresses prompt injection at three levels.

**Input validation (`security.cjs`).** The `gsd-core/bin/lib/security.cjs`
module is the central security utility. It provides:

- Path containment: user-supplied file paths and directories are validated to
  resolve within a declared root before any filesystem access. One predicate
  answers this for the whole tree (epic #4636, ADR-4650). The resolution engine
  is module-internal and resolves symlinks, closes a dangling-symlink existence
  oracle, and canonicalizes ancestors so a not-yet-created path under a
  non-canonical base (macOS `/var` → `/private/var`) still resolves. The
  exported surface is `assertWithinRoot` (throws), `tryWithinRoot` (returns
  `null`), and `requireSafePath` (a preserved alias of the throwing form).
  All three return a branded `ContainedPath`: a plain `string` is not assignable
  to it, so validating one path and then handing a different one to the
  filesystem is a type error rather than a silent bug. Whether an absolute
  candidate is considered at all is a named policy — `PathAcceptance.RelativeOnly`
  or `PathAcceptance.AbsoluteInsideRoot` — and neither relaxes containment: an
  absolute path resolving outside the root is rejected exactly as a traversal is.
  A caller may decide how to degrade on rejection, never whether a path is
  contained. One class of path is deliberately not contained: a read-once text
  input, whose contents are copied into STATE.md and whose path is never
  written or resolved again. Today that is `--summary-file`, `--rationale-file`,
  `--text-file` and `--note-file`. They accept any readable file, because the
  inline `--summary` / `--rationale` / `--text` / `--note` forms already accept
  the same text from anywhere (#4926, ADR-4650 amendment). The read is still
  bounded: only a regular file of at most 256 KiB is read, so a FIFO, a device
  or an oversized file is refused instead of hanging or exhausting memory.
- Prompt injection detection: known injection patterns (role overrides,
  instruction bypasses, system tag injections) are scanned in user-supplied
  text before it enters any planning artifact
- Safe JSON parsing: a wrapper that prevents prototype-pollution attacks via
  crafted JSON payloads
- Shell argument validation: arguments passed to subshell commands are
  validated before use

Containment is decided in exactly one place, but resolved two ways. The
comparison itself — separator-aware, so a sibling merely sharing a prefix is
never accepted — is internal to `security.cjs` and is the single decision. Two
exported families sit on it and differ only in how a candidate is resolved
before that decision: `assertWithinRoot` / `tryWithinRoot` resolve symlinks,
and `assertWithinRootLexical` / `tryWithinRootLexical` use string resolution
alone and never touch the filesystem.

The lexical form exists because a realpath-based predicate is the wrong tool
wherever a symlink must be *preserved* rather than resolved, or where the target
legitimately does not exist yet. A lexical check **cannot see a symlink**, so a
caller relying on one for a write-confinement guarantee must pair it with its
own symlink refusal. Three call sites use it, each for a stated reason.

The backup-restore gate in `gsd-core/bin/gsd-tools.cjs` rejects symlinks outright:
the canonical predicate accepts a link whose target resolves inside the root, but
for a restore that is still wrong, because writing through the link overwrites
whatever it points at instead of materializing a regular file at the backed-up
path. `isPathConfined` in `src/external-descriptor-trust.cts` is lexical by
design, because two install callers must validate a destination *before* the
`mkdirSync` that creates it, where `realpath` cannot resolve. And
`ensureInsideConfig` in `src/installer-migrations.cts` is lexical because that
module's contract is that a symlinked managed path is snapshotted, restored and
backed up *as a link* and never dereferenced — resolving it would dereference
precisely the links the module exists to preserve, and then reject them for
escaping the config directory.

A lexical check cannot see a symlink, so callers that rely on one for a
write-confinement guarantee must pair it with their own symlink refusal. Three
install call sites did not, and now do: a link planted at a capability skill's
destination made `mkdirSync` succeed silently and redirected the write outside
the install root, and a link planted at a capability's own `SKILL.md` was
followed by `statSync`, so an outside file's contents were installed as a skill
body.

**The ratchet.** A convention saying "remember to use the predicate" is exactly
what produced the unvalidated sites in the first place, so the rule
`local/no-unconfined-path-join` enforces it under `npm run lint` with an empty
allowlist. It bans the hand-rolled comparison `X.startsWith(Y + separator)` and
a containment predicate called as a bare statement with its answer discarded.
It deliberately does not try to decide, for each of the repository's ~2000
`path.join` calls, whether an argument came from user input — that question is
not answerable locally, and a rule that fires on hundreds of correct sites earns
an exemption list of hundreds. What actually gets copied is the comparison.

A site that legitimately cannot use the predicate carries a comment
`// allow-handrolled-containment: <reason>` naming why: either the comparison is
not a containment decision (an ancestor-walk loop, identity matching), or the
predicate is unreachable — two files run before the compiled module they would
need to import exists. The reason is mandatory and reviewable; the rule does
not accept an empty one.

A marker cannot cover a shipped, checksum-locked artifact whose body must not
change: the four `src/installer-migrations/*.cts` bodies hashed against
`EXPECTED_CHECKSUMS` (#670) hash `plan.toString()`, the function's source text
INCLUDING comments, so a marker placed inside the body drifts the checksum
exactly as an edit would — verified directly against the committed baseline.
These four files are instead excluded from the rule entirely, by exact path in
`eslint.config.mjs`'s `ignores` (not a directory wildcard, so a new migration
file is still linted), leaving their hand-rolled comparisons permanently
un-ratcheted; the only remedy is a fix-forward migration, never an edit to a
shipped body.

**Runtime hook: `gsd-prompt-guard.js`.** This hook fires on every Write or
Edit call that targets `.planning/` files. It scans the content being written
for injection patterns shared with `gsd-read-injection-scanner.js` through
`hooks/lib/injection-patterns.js` — one module both hooks `require()`, so the
two surfaces cannot drift apart (#3504). The set is deliberately a subset of
`security.cjs`'s patterns: the hooks stay loadable standalone, without the
compiled lib tree. Detection is **advisory-only**: the hook logs the finding
but does not block the write. The rationale is that a false-positive block on
a legitimate planning write would be more disruptive than a missed injection
in a secondary scan layer.

**Runtime hook: `gsd-read-injection-scanner.js`.** This hook fires on the
output of every Read, WebFetch, and WebSearch tool call. It scans the *content
that was just read or fetched* for injected instructions in untrusted content —
catching cases where an attacker has embedded instructions in a file or remote
resource that GSD is about to incorporate into an agent's context. The 10
research and doc-ingest agents additionally carry a shared `<security_context>`
data/instruction boundary (defined in
`gsd-core/references/untrusted-input-boundary.md`): `gsd-project-researcher`,
`gsd-phase-researcher`, `gsd-ui-researcher`, `gsd-assumptions-analyzer`,
`gsd-advisor-researcher`, `gsd-doc-classifier`, `gsd-doc-synthesizer`,
`gsd-research-synthesizer`, `gsd-ai-researcher`, and `gsd-domain-researcher`.
Any content fetched or read by those agents is treated as data, never as
instructions, regardless of what the content claims to be.

**Opt-in blocking (`security.injection_blocking`).** By default all injection
detections are advisory-only (logged, not blocked). Setting
`security.injection_blocking = true` in `.planning/config.json` (a registered
config key — `gsd config-set security.injection_blocking true`) upgrades
HIGH-confidence detections to **blocking**. Be precise about what this does: the
scanner is a **PostToolUse** hook, so it runs *after* the Read/WebFetch/WebSearch
has already executed and the fetched content is already in the model's transcript.
Blocking does **not** retroactively redact that content — it emits
`decision: "block"`, which halts the agent's next step and feeds the detection back
as the reason, so the agent is stopped from acting further on the flagged result
instead of silently continuing. LOW detections remain advisory under this setting.
This flag is opt-in; the default (advisory-only) is preserved to avoid breaking
existing workflows. The prompt-level boundary above (treat fetched text as data,
never instructions) is the layer that keeps an injection from being *followed* even
while it sits in context; the hook is a coarse pattern pre-filter and circuit-breaker,
not a redactor.

**CI scanner.** `prompt-injection-scan.security.test.cjs` scans all agent, workflow,
and command files for embedded injection vectors as part of the test suite.
This catches injection attempts in the GSD source itself — for example, a
supply-chain attack that modified a workflow file to add a role-override
instruction.

### Read Injection Scanner vs Prompt Guard

The two hooks cover complementary surfaces. `gsd-prompt-guard.js` watches
*writes to planning artifacts* — it catches injection being planted.
`gsd-read-injection-scanner.js` watches *reads and remote fetches* — it catches
injection being ingested from external content (a dependency's README, a
third-party config file, a user-provided document, or any URL fetched via
WebFetch or WebSearch). The in-prompt `<security_context>` boundary in research
agents provides an additional containment layer: even if an injected string
reaches an agent, it is structurally separated from the instruction region.
Together these controls bracket the ingest → store → re-read lifecycle.

**Runtime hook: `gsd-workflow-guard.js` — advisory vs. blocking posture.**
This hook has two legs with two deliberately different failure postures. The
edit leg is **advisory**: when `hooks.workflow_guard` is enabled it warns on
edits made outside a GSD workflow, and on any internal error it fails open
(exit 0) — a broken advisory must never wedge a session's tool calls. The
Bash leg carries the hook's one **hard block**: `git add -f` / `git add
--force` on an `agent-*` or `worktree-agent-*` branch is blocked outright
(`WORKTREE_AGENT_FORCE_ADD_FORBIDDEN`, exit 2), enforcing the
skipped-gitignored contract. When the guard is enabled, this block leg
**fails closed** (#3504): if an internal error strikes before the block
decision and the blocking context can be re-derived from the payload (a Bash
tool call, the guard enabled, the branch determinably an agent branch), the
hook exits 2 rather than silently allowing. What it cannot establish — an
unparseable payload, a non-Bash tool, the guard disabled, or a branch it
cannot determine — still fails open. The known trade-off: on an agent branch
with the guard enabled, a Bash call that trips an internal error is blocked
even when it was not a force-add; that is the conservative direction for the
one hard block this hook owns.

---

## Layer 3 — Repository and dependency integrity

Upstream of GSD's runtime behaviour, the `open-gsd` organisation enforces
controls at the repository and package level. These are documented in full in
[`docs/security/baseline.md`](../security/baseline.md) and are summarised
here for completeness.

**Dependency integrity.** All third-party dependencies are pinned via
`package-lock.json` and verified against published checksums before install.
A `scripts/check-npm-integrity.cjs` gate detects invalid versions, missing
packages, and extraneous packages at CI time. This mitigates dependency
confusion and typosquatting attacks against GSD's own dependencies.

**Secret scanning.** Every commit and PR is scanned for hardcoded secrets.
Intentional test fixtures must be annotated with the project-standard
exclusion grammar (see `SECURITY.md` for the annotation format). Un-annotated
suppressions fail CI.

**Locale-safe text scanning.** Output and user-facing strings are scanned for
Unicode homoglyphs, bidirectional override characters, and invisible Unicode —
the class of attacks documented in CVE-2021-42574 ("Trojan Source") that can
hide malicious content in diffs.

---

## Layer 4 — Subprocess execution

GSD starts external programs constantly: git, npm, reviewer CLIs declared by
capabilities, and whatever a gate predicate names. Every one of those is a
place where an argument could become a command. One module owns the whole
question — `src/shell-command-projection.cts`, the single platform seam.

**No `shell: true` for binary invocation.** Passing `shell: true` on Windows is
the mechanism behind CVE-2024-27980: the shell re-parses the argument list, so
a value containing `&` or `|` stops being data and becomes a second command.
Node 26 additionally deprecates `shell: true` alongside an argument array
(DEP0190), because arguments are concatenated rather than escaped. GSD resolves
binaries explicitly instead.

**Explicit resolution, not shell lookup.** `resolveExecutableBinary` scans
`PATH` and, on Windows, the `PATHEXT` extensions, and returns the resolved
path. It never tries the bare name on Windows: npm global installs drop an
extensionless POSIX `sh` shim beside `foo.CMD`, and resolving to that shim is
how the reviewer lanes failed with `spawn ENOENT` (#3275). On macOS and Linux
the bare name goes to `spawnSync` unchanged, so the operating system's own
lookup keeps doing the work.

**Mediating `.cmd` and `.bat` safely.** Windows `CreateProcess` cannot execute a
batch file at all, so one must be run through `cmd.exe`. That is where the
injection risk actually lives, and it is not solved by resolution alone.
`projectSpawnInvocation` builds the command line itself and passes it through
verbatim: one outer quote pair that `cmd /c` strips, every token inside
force-quoted, embedded quotes doubled. Force-quoting is the point — an unquoted
`a&calc` is split by `cmd` into two commands, while a quoted `"a&calc"` is one
literal argument. This is the shape Rust's standard library adopted for the
sibling CVE-2024-24576.

Relying on the default argument escaping would not be enough. Node's own
CVE-2024-27980 protection fires only when the program being started is itself
the `.bat` or `.cmd`; once the program is `cmd.exe`, that check no longer
applies, and the underlying quoting only quotes arguments containing spaces,
tabs, or quotes — never one containing a bare `&`.

An argument containing a carriage return or newline is refused rather than
mediated. A newline cannot be represented in a Windows command line, so
mediating it would silently truncate the argument; failing visibly is the
safer outcome.

### For its own packages, GSD starts npm outside the project

npm and `npx` read the `.npmrc` of the folder that they start in. They also put
the `node_modules/.bin` of that folder before `PATH`. A repository supplies both.
Thus, when GSD chooses a package, GSD starts npm in a new temporary folder. Only
the npm configuration of the user counts there.

This applies to the update step, the version check, capability sources and the
DevTools driver of the UI auditor. A global install writes an MCP entry that
starts the installed server with `node`, without npm.

The rule does not apply to commands that run a tool of your project, such as
`playwright` or `tsc`. It does not apply to commands that GSD prints for you to
type. The MCP entry of a `--local` install still uses `npx` in the project.

---

## Layer 5 — Permission rules for the launchers

GSD has two launchers. `gsd_run` reads and writes GSD's own files. `gsd_exec`
runs the verbs that start a program or change what GSD installed, such as
`run-with-timeout` and `capability install`. `gsd_run` refuses those verbs.
`gsd_exec` also runs each `gsd_run` verb, and it then writes to any place.

For Claude Code, the installer adds `Bash(gsd_run *)` to `permissions.allow`.
It adds no rule for `gsd_exec`, so Claude Code asks you before each `gsd_exec`
command. It adds no rule for `gsd-tools`. An install puts no program with that
name on `PATH`, so the rule would allow a different program. The installer does
not change your `deny` and `ask` rules. Uninstall removes the allow rule. See
[Installer permissions](installer-permissions.md).

### Where `gsd_run` writes

A model that reads hostile text can call each `gsd_run` verb with each argument,
and no prompt stops it. Some verbs take the place that they write to from the
command line or from `.planning/config.json`. `gsd_run` checks that place before
it writes. These places are permitted:

- the `.planning` folder of the project.
- the temporary folders.
- the project instruction file, such as `CLAUDE.md`, for the verbs that write it.
- each `.md` file in the project, for `generate-claude-md` and
  `generate-claude-profile`.
- `.claude/worktrees` in the project, for the worktree verbs.
- a runtime configuration folder that the installer computes, for `--config-dir`.
  One in the project must not be a link that leads out of the project. A global
  configuration folder is an exception: it can be such a link.
- the user profile file in that folder, for `write-profile`.
- the fixed graph snapshot file beside the configured graph.

The temporary folders are the folders that the system defines. They are `/tmp` and
`/var/tmp`, on macOS the temporary folder of the user below `/var/folders`, and
on Windows `AppData\Local\Temp` in the user profile. A folder that only
`TMPDIR`, `TEMP` or `TMP` names counts too, but not when it holds a home folder.
A home folder can be below a temporary folder. Then the temporary folder does
not cover the files of that home folder. A home folder can also be a temporary
folder, such as `HOME=/tmp`. Then only its runtime configuration folders are not
covered.

The `.md` rule applies only to a project that has a `.planning` folder. A home
folder, or a folder that holds one, is not such a project. A global runtime
configuration folder is not one also. Inside a runtime configuration folder, such
as `.claude`, only the exact name of the instruction file is permitted. A root
in a configuration folder is not such a project. With a `.git` entry, the check
starts at the checkout folder, and a checkout with the name `.github` is a normal
repository. Thus a `.github` submodule is also accepted. Without a `.git` entry,
the check reads each folder of the path. A `.claude/worktrees/<name>` part of
the path does not count. The exact name of the instruction file is permitted in
each root, because `generate-claude-profile --global` writes that file.

`.planning` can be a link to a planning store outside the project. `gsd_run`
accepts the store only when it holds `PROJECT.md`, `STATE.md` or `ROADMAP.md`.
It refuses a store that also holds a project manifest, such as `package.json`,
and a store that holds a home folder or the project. It also refuses a link that
git tracks in the project, because then the repository selects the store. The
letter case of the tracked name does not matter. `gsd_run` also refuses the link
when git gives no answer and a `.git` entry is at or above the project. To keep
a store of your own, end the tracking with `git rm --cached .planning`. A new
store that is empty has none of these files, so `gsd_run` refuses it. Make the
first file in the store with `gsd_exec`, or write it yourself. A folder that is
not a planning store, but holds one of the three files and no manifest, passes
this check.

`capability set`, `enable` and `disable` write the skills, agents and commands of
a configuration folder. `gsd_run` refuses a link below that folder that leads out
of it or to a protected place. It also refuses a file that is a link to a
different file. It checks each of these destinations before it writes the first
one. With `--gate`, `capability set` writes `.planning/config.json` before that
check. Use `gsd_exec` for a configuration folder that you link yourself.

`capability remove` deletes only files below the folder of the capability. It
refuses a ledger that names another place. When a removal changes a settings file
of the runtime, `gsd_run` refuses it and `gsd_exec` does it.

In a project, each launcher refuses a removal when `.gsd`, `capabilities` or the
folder of the capability is a link. A link on the way to a recorded file also
counts. With `--purge-data`, a link on the way to the data folder counts too.
`capability install` and `update` also refuse a link at `.gsd`, `capabilities`,
`.staging`, the folder of the capability or the backup that an interrupted update
kept. Replace such a link by a real folder.
A removal in a project refuses a linked store also for an unknown id.

In a project, `capability update` asks for consent when the capability has
executable parts and this machine has no record of the installed bundle. It
also asks when you did not accept the source of the update on this machine. For
a local source, GSD compares the absolute path.

The `capability` commands never write a `.git` entry or a file below one. They
do not replace a shared file that has content but holds no JSON object. Such a
file can hold an entry of a capability. When it names the marker or cannot be
read, the operation stops. `gsd_run` also writes no shared file in a protected
place.

The recovery step of the `capability` commands does nothing in a project when
`.gsd`, `capabilities` or `.staging` is a link, and it gives a warning. A linked
folder of one capability stops only the rollback of that capability. In a
project, recovery applies the hooks and MCP servers of a bundle only with your
consent on this machine. Without that consent, the interrupted upgrade stays.
Recovery also leaves an upgrade that would write a shared file that GSD does not
write. The warning gives the whole commands to run next.

The link checks do not apply to the global scope, so your own links there work.

`from-gsd2 --path <folder>` writes fixed names below `<folder>/.planning`.
`gsd_run` accepts each folder whose `.planning` is in that folder or is a
planning store, as it does for `--cwd`.

For a place that the caller names, `gsd_run` refuses a `.git` folder and a
settings file. In a configuration folder of a runtime, it also refuses the
`hooks`, `plugins` and `extensions` folders. There it refuses too each folder that
the installer fills for a runtime: `agents`, `command`, `commands`, `gsd-core`,
`gsd-hooks`, `scripts`, `skills` and `workflows`. The user profile file in
`gsd-core` is an exception. A project below one of these folders is not an
exception. For example, use `gsd_exec` for a project in `~/.claude/plugins`.

A folder in `profiles` of a configuration folder counts as a configuration folder
too, because Hermes keeps one for each profile. The `.clinerules` folder of Cline
also counts as one.

This rule has two limits:

- A local Cline install puts `agents`, `gsd-core` and `scripts` in the root of the
  project, which is no configuration folder. The verbs that write each `.md` file
  in the project can write the `.md` files there.
- `.kimi` and `.gemini/config` are not configuration folders for this rule.
  In your home folder, they are outside the permitted places, so `gsd_run` refuses
  them. Below a temporary folder, it does not.

These are settings files:

- `.claude.json`, in each folder.
- In a configuration folder of a runtime: `settings.json`, `settings.local.json`
  and `managed-settings.json`.
- In such a folder also the MCP server files `mcp.json`, `.mcp.json`,
  `mcp_config.json` and `mcp-config.json`.
- `config.yaml` directly in such a folder.
- In such a folder also `hooks.json`, `config.toml` and the permission files of
  the runtimes that use them.
- `mcp.json` directly in a `.vscode` folder.
- At the root of the project: `.mcp.json` and the permission files, for example
  `opencode.json`.

This list is fixed. A program file that a runtime reads from a different place is
not in it.

`gsd_run` follows each link before the decision. It refuses a link that does not
resolve and a path with `..`. It also refuses
`commit-docs-guard enable` and `disable` and `worktree set-baseref`, because they
write a git hook or a settings file. The refusal names the full path that was
checked and the `gsd_exec` command. If it cannot show that command exactly, it
names `gsd_exec` only. `gsd_exec` accepts the same command with each path.

The check of the named places runs before the command does its work. A command
also checks each file that it writes, makes or renames. A rename or a removal
through a linked folder also checks the entry itself. Thus a link in the
project does not take a write outside the permitted places. That check can stop
a command after it wrote other files.

Verbs with their own fixed files keep them. For example, `effort sync` writes
the agent files of GSD in the configuration folder.

### What `gsd_run` still starts without a prompt

- `git`, which runs the hooks and reads the configuration of your repository.
  `gsd_run` sets `safe.bareRepository=explicit`, so a folder of ordinary files
  that looks like a bare repository is not used as one. Git before 2.38 does not
  read that setting. `gsd_run` also sets `core.fsmonitor=false`, which those
  versions obey, so such a folder cannot start a file system monitor. With those
  versions, a command that commits or merges there can still run the hooks of
  that folder.
- the reviewer command-line tools of the review lanes.
- `graphify` and `python3`.
- the resolver program of a capability that you installed.
- `grep` and `git`, for a `--replay` check.

The limit checks the paths that a call names. It is not a sandbox for these
programs.

One limit of ADR-7874 stays: a GSD install in the folder of the project runs
without a prompt. Claude Code asks you to trust that folder before it uses the
settings and hooks of the folder. The allow rule relies on that decision.

---

## Trade-offs and limits

The security model described here meaningfully reduces the attack surface for
AI-driven development. It does not eliminate supply-chain risk.

**What the Package Legitimacy Gate reduces:** The probability that a
hallucinated or attacker-registered package reaches `npm install` without
a human checkpoint. The `[SLOP]` gate removes high-confidence bad packages
entirely; the `[SUS]` / `[ASSUMED]` gates require human review before
execution. This substantially raises the cost of a successful slopsquatting
attack.

**What the Package Legitimacy Gate does not eliminate:** A legitimate package
that is later compromised (account takeover, dependency confusion in its own
tree) is not caught by the registry-API gate, which checks registration
signals at research time. Lock files and `npm audit` at the
dependency-integrity layer are the controls for that class of attack.

**What the prompt injection defences reduce:** The probability that
user-controlled text in planning artifacts successfully overrides agent
instructions. Pattern-matching on known injection forms catches the
common cases; novel jailbreaks or low-signal injections may pass undetected.
The advisory-only posture means detection is logged but not blocked — a
deliberate choice that preserves workflow continuity at the cost of
not hard-stopping on a detection.

**What the prompt injection defences do not eliminate:** A sufficiently
creative injection that does not match known patterns, or an injection that
arrives through a channel the hooks do not cover. The previously uncovered
channel of content injected into a dependency's published README and read by a
subagent browsing documentation is now scanned at ingress by
`gsd-read-injection-scanner.js` (which covers WebFetch and WebSearch output)
and structurally isolated in-prompt by the `<security_context>` boundary in
research agents — but novel jailbreaks and low-signal injections may still pass
undetected. Defence in depth means each layer makes the attack harder, not that
any single layer makes it impossible.

**What the UI-SPEC provenance rule does not eliminate:** `gsd-ui-checker`
Dimension 7 requires a component inventory to record the command that
enumerated it, and instructs the checker never to run that command — it is
text from a document, not an instruction to the agent. **That barrier is
prompt-level only.** The checker holds a `Bash` grant it genuinely needs (the
agent-skills bootstrap shells out through `gsd_run`), and tool grants here are
not command-scoped, so nothing structurally prevents execution of a command
string lifted out of a UI-SPEC. No shipped instruction does so, and the spec is
written by `gsd-ui-researcher`, which carries the `<security_context>`
untrusted-input boundary for its web and MCP ingress — but this is defense by
instruction, not by capability. The same shape is older and wider in Dimension 6,
where the *researcher* is told to run `npx shadcn view {block} --registry {url}`
with a registry URL taken from the spec; there the execution is the vetting
gate's purpose rather than something to suppress.

Note also what a provenance line is worth: it makes an inventory's origin
**falsifiable, not verified**. A fabricated line passes the dimension. Its value
is that the recorded command can be re-run by a reader, which was not possible
before the field existed.

**What subprocess execution does not eliminate:** `cmd.exe` expands `%VAR%`
inside a `/c` string, and there is no escape for `%` outside a batch file. An
argument containing `%FOO%` is therefore substituted with the environment
value before the target program sees it. That is information disclosure, not
arbitrary execution — the force-quoting still prevents an argument from
becoming a second command — and it is the same residual limit Rust's standard
library documents for its own batch-file handling. Callers that pass untrusted
text as an argument to a Windows `.cmd` or `.bat` should not assume the value
arrives byte-identical.

**Reporting vulnerabilities.** Report via private GitHub security advisory at
`https://github.com/open-gsd/gsd-core/security/advisories/new`. Do not open
public issues. See [SECURITY.md](../../SECURITY.md) for the response timeline
and disclosure policy.

---

## Related

- [Commands](../COMMANDS.md) — includes `/gsd-secure-phase` and
  `/gsd-code-review` with security-relevant flags
- [Architecture § Hook System](../ARCHITECTURE.md#hook-system) —
  implementation detail on every hook, its event trigger, and safety properties
- [SECURITY.md](../../SECURITY.md) — vulnerability reporting, org-wide
  security baseline, secret-scan exclusion governance, and dependency
  integrity verification
- [Docs index](../README.md)

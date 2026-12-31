# ADR-4909: Shipped workflow bodies are a compiled artifact — two generated manifests and one extractor

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-11-08 |
| **Issue** | [#4909](https://github.com/open-gsd/gsd-core/issues/4909) (epic); this ADR is Phase 0, [#6050](https://github.com/open-gsd/gsd-core/issues/6050) |
| **Supersedes** | — |
| **Amends** | [ADR-0002](0002-command-contract-validation-module.md) — its per-file `@`-ref rule and its reachability rule move into the extractor defined here |
| **Amended by** | [ADR-7874](7874-workflow-run-context.md) — the shell that this ADR checks moves into verbs; when that is complete, R4 reads each block on its own |
| **Constrained by** | [ADR-3473](3473-enforcement-by-construction.md) (failure is a value; `NamedArgSpec`), [ADR-2719](2719-emitted-artifact-attribution.md) (emitted-artifact attribution), [ADR-456](456-test-rigor-architecture.md) (exemptions cite an issue) |

> **Status note.** Accepted with Phase 5 ([#6055](https://github.com/open-gsd/gsd-core/issues/6055)), which removed the subsumed scans. The merged phases are listed under [Ratification](#ratification-2026-12-26). The scan table under **Context** describes the tree as it was on the date above.

## Context

The bodies under `gsd-core/workflows/`, `agents/`, `commands/` and `skills/` are executable shell and addressable references that a model runs at runtime. They are the largest executable surface in the product, and nothing compiles them against the surfaces they call.

Validation exists, but it is split per surface and written by hand. Each scan owns one directory or one spelling:

| Scan | Owns | Blind to |
|---|---|---|
| `scripts/lint-command-contract.cjs` (ADR-0002) | `commands/gsd/*.md` frontmatter, `<execution_context>` `@`-refs, workflow reachability | `agents/`; the shell inside workflows |
| `scripts/check-contract-drift.cjs` | `@~/.claude/gsd-core/references/…` includes | the bare `@gsd-core/references/…` spelling (#4841) |
| `scripts/lint-workflow-shellcheck.cjs` | shell correctness | contract correctness: an unassigned variable is valid shell |
| `scripts/lint-portable-grep.cjs`, `scripts/lint-portable-timeout.cjs` | `grep -P`, GNU `timeout` | every other command (`find`, #4805) |
| `scripts/lint-phase-arg-assignment.cjs` (#4831) | `${PHASE_ARG}` only | every other variable |
| `tests/check-predicate-dispatch-phase-flags-4483.test.cjs` | a hand-written table of five `check predicate` call sites | every other verb's inputs |
| `tests/runtime-command-form.test.cjs` (#5372) | colon-form strings in named `bin/lib` surfaces | any surface not named |
| `tests/plugin-manifest.test.cjs` (#5362, #5504) | the plugin's live load: after #5362, #5504 found the nested `commands/gsd/` still scanned, and `commands` is now `[]` so workflows register once through `skills`, and a test runs the real Claude Code loader to confirm it | install-path collisions (#4855); a second surface added later is caught only when that slow live test runs |

The thirteen issues absorbed by #4909 were each fixed where they were reported. Several of those fixes added another per-surface scan (the last four rows above). The defect class is unchanged: the next unassigned variable that is not `PHASE_ARG`, the next omitted flag on a verb that is not `check predicate`, and the next dangling reference in a third spelling will all pass.

### A premise in the epic, corrected

The epic says `gsd-tools` "already knows its verbs and flags". That is half true.

- **Verbs** are declared, in `src/command-aliases.cts` (`*_COMMAND_ALIASES`, checked by `check:alias-drift`).
- **Flags** are not declared anywhere central. `src/command-arg-projection.cts` defines `NamedArgSpec` (`valueFlags`, `booleanFlags`, `optionalValueFlags`, `positionals`) and a strict `parseNamedArgs`, but each router passes its spec inline at the call site. Many handlers bypass it with a local `flag(name)` closure (for example `gsd-core/bin/gsd-tools.cjs:1649` and `src/worktree-safety.cts` at lines 2009, 2291, 2852, 2969 and 3022). `NamedArgSpec` has no notion of a *required* input.

So a CLI surface manifest cannot be generated from what exists. The declarations have to be created first.

## Decision

### D1. One flag-declaration seam: `NamedArgSpec`, lifted into a registry

1. `NamedArgSpec` gains `requiredFlags?: string[]`. Its members must be a subset of `valueFlags`. A missing or empty required value is an `InvalidArgs` result, never a silent `null`.
2. Specs move from inline call-site literals into an exported registry keyed by canonical verb (the same `canonical` key `command-aliases.cts` uses). A router reads its spec from the registry; it does not restate it.
3. Global flags (`--cwd`, `--ws`, `--raw`) are declared once, as a global entry, not per verb. `--json` is not global: a verb takes it only if its entry declares it, either as a flag of its own (which changes the output of most such verbs) or in `ignoredFlags`. The latter is one closed list in the registry: verbs that ignored it before their flags were declared, their output being JSON anyway. They drop it after the subcommand, and leave it where it sits before the subcommand or in the value slot of a value flag, so an ignored `--json` never changes what the rest of the call means. `state patch`, which reads bare pairs, is not on the list.
4. A verb whose result depends on the active workstream declares `workstreamScoped: true`. This is a property of the verb, not a required flag: `--ws` stays optional on the CLI, because a session with no workstream is valid. Rule R3b (D4) uses it to enforce forwarding at call sites that hold a workstream (#4772).
5. No handler parses a flag outside this seam. Each ad-hoc `flag(name)` closure is migrated. **Hyrum's Law:** before strict validation reaches a verb, every flag that verb reads today is declared, so the declared surface equals the observed surface. Only flags nobody reads become rejections.

### D2. CLI surface manifest — generated, committed, `--check`ed

`scripts/gen-cli-surface-manifest.cjs --write|--check` emits the manifest from the D1 registry plus `command-aliases.cts`. It follows the same pattern as `gen-capability-registry` and `gen-loop-host-contract`. Per verb, the manifest records:

```json
{ "verb": "check.predicate", "aliases": ["check predicate"],
  "positionals": 0,
  "flags": { "predicate": "value", "phase-dir": "value", "phase-number": "value",
             "phase-req-ids": "value", "raw": "boolean" },
  "required": ["predicate"] }
```

`--check` runs in `lint:generated-sync`. A parity test drives real dispatch to prove that the CLI accepts and rejects exactly what the manifest declares, in both directions.

### D3. Post-install tree manifest — per runtime × profile × scope × prefix mode, `--check`ed

`scripts/gen-install-manifest.cjs --write|--check` produces one cell per combination of:
- runtime;
- profile (`core`, `standard`, `full`);
- scope (`global`, `local`);
- prefix mode: the form `computePathPrefix` (`src/runtime-artifact-conversion.cts:3454`) gives `@`-refs, which is home-relative for global and absolute or project-relative (`--relative-includes`) for local. Converters spell the config dir differently within one install: `~/`, `$HOME/` or the absolute home, and, for Copilot and Antigravity local, relative to the project in both modes. These are spellings of one root. A reader of the manifest (R5, #6053) therefore runs the installer's own rewrite on a reference, reads `~/`, `$HOME/` and `<HOME>/` as one root and a relative path from `<PROJECT_ROOT>`, and only then looks the path up. It also maps the runtime's real config dir name to `<CONFIG_DIR>`: for a local install `_localIncludeDirName(runtime)` (`src/runtime-artifact-conversion.cts`; `.github/`, `.agents/`, `.codex/`), for a global one `getDefaultGlobalConfigDir(runtime)` (`src/runtime-homes.cts`; `.config/opencode/`). A home reference in a local install (Codex keeps `@$HOME/.codex/` there) points at the home and not at the project, so it does not resolve in that cell.

Each cell is the set of every path an installed artifact can address, and names the prefix `computePathPrefix` gives `@`-refs in each mode, not every spelling a converter writes. The prefix mode changes only that prefix, not the path set.

The committed file, `docs/INSTALL-MANIFEST.json`, lists paths in groups: each group names the runtime/scope/profile cells that write its paths and the condition under which they do (`null` when always). Read a cell through `expandCell(manifest, { runtime, scope, profile, prefixMode })`, not through the layout of the file.

- **Machine-independent by construction.** The committed manifest never holds a real home directory, checkout path, or project root. The generator calls the rewrite with fixed symbolic inputs: `homeDir = "<HOME>"`, `projectRoot = "<PROJECT_ROOT>"`, and a config dir that lies under one of them, `<HOME>/<CONFIG_DIR>` for a global install and `<PROJECT_ROOT>/<CONFIG_DIR>` for a local one (the project root itself where a runtime installs there). A file in the config dir is stored as `<CONFIG_DIR>/…`. Every path is stored with those tokens, so `--check` produces the same bytes on every machine and OS. The extractor (R5) applies the same symbolic inputs when it maps a source `@`-ref, so the lookup compares token form with token form.
- **`computePathPrefix` becomes a public export.** It was exported only as `_computePathPrefix`, for tests. Phase 2 (#7472) promoted it to a public export of `src/runtime-artifact-conversion.cts`, because the manifest generator and the extractor both depend on it.
- **Source of truth: the installer's plan, not a walk.** The installer already plans runtime artifacts through `createRuntimeArtifactInstallPlan` (`src/runtime-artifact-install-plan.cts:182`), which returns `{ items: [{ kind, sourceDir, destDir }] }`. Phase 2 extends that plan to cover every file the installer writes (the `gsd-core/` payload and hooks included), and the installer's copy step consumes the plan. The manifest is generated from the plan, so the installer and the manifest cannot disagree by construction.
- **Only files of the repository are listed.** The plan copies whole directories, so the generator refuses (exit 2) a planned source in the checkout that git neither tracks nor the build makes from a tracked file.
- **The real install stays as an end-to-end parity check.** `buildInstallTree` (`tests/helpers/install-shared.cjs`) walks a real install, and `tests/fixtures/install-tree/*.json` stays as that test's evidence. Phase 2 adds an assertion that, for the cells the fixtures cover, the walked tree equals the planned tree. A divergence is a planner bug, not a manifest to regenerate.
- **Conflicts are found at generation time, and generation fails on them.** `--write` writes nothing and `--check` exits 1.
  - `path_collision`: two entries of one cell install to one destination and cannot both. Their bytes or transform differ, or one is not a plain copy, or the destinations differ only in case or Unicode form. Two copies of equal bytes under one transform are one file, not a collision. The executable bit is compared in install order: a later entry that adds it settles the mode (`hooks/lib/*.js` is written from `hooks/dist` and then, as 0755, from `hooks/lib`), and a later entry without it collides.
  - `duplicate_registration`: one name is registered twice. Two forms exist. Two agent files in one installed agents directory carry one frontmatter `name` (#4855); a `.compact.md` rendering beside its canonical file counts on Claude only, because other runtimes keep both on purpose (#4782). Or one component is reachable twice through the Claude Code plugin surface (#4860). The install plan does not cover that surface, so the generator reads `.claude-plugin/plugin.json` as a second input. It resolves `commands`, `skills` and `agents` as Claude Code does: a declared `commands` or `agents` replaces the default directory, a declared `skills` adds to it, and an absent key means the default directory is scanned.
  - `invalid_component`: the plugin manifest cannot be read, or a component path it declares is missing, leaves the package, or has a form Claude Code does not take.

### D4. One extractor over every authored surface

`scripts/lint-shipped-contract.cjs` scans `gsd-core/workflows/`, `gsd-core/references/`, `agents/`, `commands/` and `skills/`. It tokenizes with `tests/helpers/shipped-command-scan.cjs`, the tokenizer the `--files` and `commit_docs` guards already share, promoted to `scripts/lib/`. It does not get a second tokenizer.

| Rule | Resolves | Against | Violation |
|---|---|---|---|
| R1 | `gsd_run <verb>` / `gsd-tools <verb>` | D2 manifest | `unknown_verb` |
| R2 | each `--flag` on that call | D2 manifest for the verb | `unknown_flag` |
| R3 | the verb's `needs` groups (one member of each) and its `callSiteFlags`, with the value each call-site flag gets | D2 manifest; a call-site flag takes the quoted variable named like it, a `{…}` or `<…>` placeholder, or one command substitution | `missing_required_input` |
| R3b | a call to a `workstreamScoped` verb in a file that holds a workstream, and every call that expands `$GSD_WS`; a call whose own prefix sets `GSD_WORKSTREAM` or `GSD_SESSION_KEY` to a value with text of its own chooses its workstream and is not `missing_workstream_forward` (the CLI reads `--ws`, then `GSD_WORKSTREAM`, then the pointer the session key selects); a command in inline code that expands `$GSD_WS` starts with `: "${GSD_WS?}"` or assigns it first, else `unbound_workstream_forward`; in a file that holds a workstream such a command that calls a `workstreamScoped` verb with an argument of its own and passes no workstream is `missing_workstream_forward`, with the exemptions a fence has, and a verb without arguments is a mention that is not judged | D2 manifest | `missing_workstream_forward`, `unbound_workstream_forward`, `unsplit_workstream_forward`, `unstripped_workstream_forward`, `workstream_sentence_missing`, `placeholder_in_call` |
| R4 | each `${VAR}` / `$VAR` read, and each assignment of `PHASE_ARG` | an assignment earlier in the same file, a declared binding form, the declared ambient set, or a guarded or declared-optional read (amendment below); the derivation forms for `PHASE_ARG` | `unassigned_variable`, `noncanonical_binding` |
| R5 | each `@`-ref, in any spelling | D3 manifest, for **every** cell | `dangling_ref` (names the cell) |
| R6 | each named template or reference file (`…/templates/x.md`, `references/x.md`) | D3 manifest | `dangling_file` |
| R7 | each command name and its flags | the declared shipped-shell table | `disallowed_command`, `disallowed_flag`, `unguarded_setopt` |
| R8 | each `commands/` or `skills/` template that takes arguments (its body contains `$ARGUMENTS` or its frontmatter declares `argument-hint`, the same predicate the existing test uses), every `$ARGUMENTS` in it, the shape of the labeled block, and any body instruction that parses arguments, which must name the `<arguments>` block | the one labeled `<arguments>$ARGUMENTS</arguments>` block as the first content after frontmatter (CRLF normalized to LF before the split), followed by the standing data note; a template that takes no arguments carries no block (#4780, #5145) | `unlabeled_arguments`, `malformed_arguments_block`, `unlabeled_argument_parse` |
| R9 | each `gsd-core/workflows/*.md` | reachability from a `commands/`, `agents/` or `skills/` loader, transitively through `gsd-core/**` (ADR-0002 rule 6, moved here) | `unreachable_workflow` |

- **R2/R3 call forms.** `--flag value` and `--flag=value` are the same flag. A flag inside a conditional expansion (`${GSD_WS:+--ws=${GSD_WS##* }}`) is checked by name under R2. Under R3 and R3b it counts as passed, because the author has bound the flag to a variable and made it conditional on purpose. A flag name built at runtime is a known limit. A flag before the verb that is not a global flag is `unknown_flag`, and passes no input to the verb.
- **R3 inputs.** A verb's `needs` is a list of groups; a call passes at least one member of each. A member is a flag name, or `<N>` for at least N positional words. The manifest holds one group per required flag, followed by the groups the verb declares for refusals its handler makes in words of its own. The parser does not read either declaration. `callSiteFlags` lists flags a shipped call must pass although the CLI accepts the call without them. A call that passes a whole argument list (`"$@"`, `$ARGS`, `$ARGUMENTS`) is not judged under R3. A flag variable (`$WAVE_PARAM`, `$MVP_FLAG_ARG`) is not a positional word, and hides only the groups made of flags. `${X:+$X}` and `${X:-}` are read as `$X`.
- **R3b.** A file holds a workstream when it assigns `GSD_WS`, binds it in prose through a declared binding form, reads `--ws` from its arguments, passes `--ws` on a call, or writes `$GSD_WS` or `{GSD_WS}` anywhere. `${GSD_WS}` is the shell's expansion, not the placeholder. Then every call to a `workstreamScoped` verb in that file forwards it, or it is `missing_workstream_forward`. A file that holds none is not affected, so single-workstream sessions keep working. Every verb is declared in one of two lists, dependent or independent. A verb is dependent when its handler reads anything of the workstream, its config included. The config read that every routed command makes to decide whether to write its audit trace does not count; so a workstream that alone sets `audit.enabled` gets no trace for a call without `--ws`. Known limit: a file that names no workstream but is loaded by one that has one is not seen.
- **R3b forms.** One form for shipped calls: `${GSD_WS:+--ws=${GSD_WS##* }}`, each as an argument of its own. `##*[[:space:]]` in place of `##* `, a literal `--ws <name>` and a variable the fence assigns from a value that starts with a `GSD_WS` expansion are allowed too. `GSD_WS` holds `--ws <name>`, so a form that passes it whole (`--ws=$GSD_WS`, `--ws "$GSD_WS"`, also through another name) is `unstripped_workstream_forward`: the name would be `--ws <name>` and the call always fails. `${GSD_WS:+$GSD_WS}`, `$GSD_WS`, `"${GSD_WS}"` and `${GSD_WS:+--ws $GSD_WS}` are `unsplit_workstream_forward`: zsh passes them as one word. A fence that expands `GSD_WS` either sets it from a value at the top level of this block (for a condition: `GSD_WS="${N:+--ws $N}"`) or has a guard before the first use, else it is `unbound_workstream_forward`, for any verb; the last value the fence gives the variable before the call decides, so `GSD_WS=""` after a guard leaves it unbound; a value that only reads `GSD_WS` again changes nothing, and `${GSD_WS:=}` and `${GSD_WS=}` set nothing. The guard is `: "${GSD_WS?}"`, or a test for unset that exits (`[[ -z "${GSD_WS+x}" ]]` then `exit`). It runs in the shell of the block: at the top level, not in `$( )`, a pipe, a subshell, a function, a condition or after `&&`, not behind `!`, not in single quotes or after `\`, not after an assignment that sets the variable to nothing, and before the calls on its line. Another name, as in `${W:+--ws=$W}`, counts only when the fence assigns it at the top level of this block from a `GSD_WS` that is set; the forms that are loud when empty (`--ws "$W"`, `--ws=$W`) need no assignment. A file with a guard holds the declared sentence, data in `scripts/lib/shipped-bindings.cjs`, else it is `workstream_sentence_missing`. The sentence counts only as a whole sentence in prose: not in frontmatter, a fence, indented code, an HTML comment or a longer sentence. `{GSD_WS}` stays where one text fills another, such as a prompt; as an argument of a launcher call, or assigned to `GSD_WS` in a shell fence, it is `placeholder_in_call`. The CLI refuses an argument that is exactly `{GSD_WS}` and is not the value of a flag that takes one; the values of optional and list flags are refused too.
- **Effect without a workstream.** The assignment is `GSD_WS=""`. A model that forgets it gets an error from the guard instead of a silent run on the root project. A workflow with no workstream yet, such as `new-project.md`, carries no expansion. Limits: an interactive shell that is fed line by line prints the guard's error and goes on, and so does `bash -ic` (measured: `bash -i` and `zsh -i` on stdin, `bash -ic`; `-c`, `eval`, sourcing and scripts on stdin stop). Capability fragments are not read by this check, and one of them, `capture-problems.md`, sets and forwards the variable itself.
- **R4 binding forms.** `scripts/lib/shipped-bindings.cjs` owns `CANONICAL_FORMS`, the declared table of derivation forms (#4831), keyed by form, not by variable name. The ambient set (`HOME` and runtime-provided variables) is declared data. `ARGUMENTS` is resolved by R8, not treated as ambient. `${VAR:-default}` and `${VAR-default}` are guarded reads and are not violations, except for `PHASE_ARG`: an empty phase reads like a missing one.
- **R4, `PHASE_ARG`.** Every assignment of it that the shell reader finds stands on a line that is one of `CANONICAL_FORMS` (one written before a command counts too), or is `QUOTE_FORM` (the quote-strip line, which gives no value by itself), both in `scripts/lib/shipped-bindings.cjs`.
- **R4, other shells.** A script for a child shell (`-c`, a heredoc, a here-string) reads what it sets, what is exported (`export`, `declare -x`, `set -a`; `export -n` and `declare +x` take an export back, `unset` does not) or what is passed as a prefix. `eval` and `trap` read the block's own variables.
- **R4 amendment (#7474).** `${VAR:+word}`, `${VAR:?message}` and `${VAR:=value}` are guarded reads too, as are their forms without the colon. A variable that a user or a runtime may or may not set is declared data (the `OPTIONAL` table of `scripts/lib/shipped-bindings.cjs`): a text reads it in a `[ -n … ]`, `[ -z … ]` or `[[ … ]]` test, and freely after such a test in the same fence. The reason `unguarded_setopt` (a `shopt` followed by an unguarded `setopt`) belongs to R7, not to R4.
- **R5 mapping.** R5 and R6 read the trees that the D5 check installs, so each path has already been through the installer's own rewrite, and nothing restates it. The rules are `scripts/installed-refs.cjs`, run by `scripts/lint-install-rewrite.cjs`; a finding names the installed file, the line, the path and every cell in which it is missing. A lean profile is read where the D5 check installs it, and every full tree is also compared with the manifest's `standard` and `core` paths: a text a leaner profile holds and whose file it lacks is named for that profile.
- **R5 and R6 spellings.** Judged: `~/`, `$HOME/`, `./`, `${…_SKILL_DIR}/`, an absolute path into the install, and a relative path. A relative `@`-ref is read from the project, as the host reads it, so a bare `@gsd-core/references/x.md` is a finding (#4841). A relative named file is found by convention: in the gsd-core payload, the config directory, the file's own directory or the project; a template named by its file name alone before the word `template` also in the payload's `templates/`; a `*-prompt.md` named by its file name alone is judged without that word (#4783). In an `<execution_context>` block every line that starts with `@` is a pointer that runs to the next blank and names a file inside the install; the opening tag starts its line, with only comments and the first pointer after it, and a closing tag closes the block whatever follows it. Elsewhere a pointer also ends at a quote, a backtick or a square bracket and is whole there; one that `(`, `)`, `|`, `,`, `;` or a backslash ends and that goes on right after it (`tdd.md,nope`, `tdd.md)x`) is `dangling_ref`. The gsd-tools path after `node` is a named file. Only a GSD path is judged: one that holds `gsd`, or starts with `references/`, `templates/`, `contexts/` or `workflows/`. A path the home form of which the same text also names is one of two places it looks in.
- **R5 and R6, not judged.** Outside an execution context: a path that holds another variable, a `{placeholder}`, a `<placeholder>` or a glob, and `.planning/**` (no execution context of any install names one). Outside an execution context also: a path the same text writes (a redirect, or a verb such as write or save, with a few words before `to`, `as` or `in`, on one line, not after "never", "not", "don't" or "cannot"). Anywhere: a path in inline code on a line, or under a heading, that says it is an example; a line with `# gsd-scan-ignore: #NNN`. Known limits: a path in a language other than the installed texts (hooks, runtime code), and a file name alone that neither ends in `-prompt.md` nor stands before the word `template`.
- **R4 scope.** "Upstream" means earlier in the same file, across fenced blocks, because the model carries values between blocks. Block-local resolution is recorded as a known limit (below), not adopted.
- **R5 per runtime.** A reference that resolves on one runtime and not on another is a violation that names the failing runtime. The epic singles out this case. It cannot be expressed without D3.
- **R7 table — a departure from the epic's wording.** The epic says "every shell builtin against the agent-shell allowlist". No such allowlist exists in this repository; it lives in each user's agent settings, which GSD cannot read. R7 therefore checks against a GSD-owned shipped-shell table that declares the permitted external commands and, per command, its banned flags. It absorbs `lint-portable-grep` (`grep -P`) and `lint-portable-timeout` as two of its rows, and adds `find` (#4805).
- **Mentions are not calls.** A `gsd_run` command in inline code that has an argument is judged; a bare verb is a mention. An ellipsis that stands alone leaves the call to R3b only; `--flag ...` leaves out only that value. A call-site flag takes the variable in double quotes, a `{…}`/`<…>` placeholder or one command substitution, outside shell fences also an ellipsis; such a verb is judged wherever a text writes it with a flag, also in prose and other fences, and a bare mention is not. A single-quoted `'$(gsd_run …)'` and `{placeholder}` notation without `$` are not resolved.
- **Escape.** The only escape is the existing per-line `# gsd-scan-ignore: #NNN` declaration. **Goodhart's Law:** there are no allowlist files and no baseline. A finding in the current tree is fixed in the phase that introduces the rule.
- **Positive controls.** Every rule has a fixture under `tests/fixtures/shipped-contract/` that is proven to drive the check red, and a failing-first regression for each absorbed issue it covers.
- **`secure-phase.md` / `validate-phase.md`.** #4831 fixed both files: each now assigns `PHASE_ARG` at line 25, so as authored today they correctly pass. The epic's item "fail the check as authored today" is met by a fixture carrying their pre-#4831 shape, which must drive R4 red. This reading is recorded on #4909 ([comment](https://github.com/open-gsd/gsd-core/issues/4909#issuecomment-6727951092)).

`--check` runs in `lint:ci` and in `lint:generated-sync`.

### D5. The install rewrite is a one-way generator with `--check`

After D3 generation, every emitted artifact is checked for unregistered command forms for its runtime, such as `/gsd:<cmd>` on a `slash-hyphen` runtime. Compiled `gsd-core/bin/lib` is in scope (#4859). Its user-facing command strings are read through a typed surface the runtime already exposes, not by grepping compiled source. The colon form stays the canonical authoring token. This rule asserts that the rewrite is complete; it does not change the token.

**Amendment (#6054).** Four points that D5 left open are decided as follows.

1. A runtime descriptor declares one of three command styles: `slash-hyphen` (`/gsd-<cmd>`), `shell-var` (`$gsd-<cmd>`) and `skill-slash` (`/skill:gsd-<cmd>`, the form pi and kimi register). One rewrite, `rewriteCommandForms`, turns the authoring token into the runtime's form in installed text; it names only known commands, so the `gsd:` marks that tools parse keep their colon. The codex, kimi and pi converters also accept `/gsd-<cmd>` in an input text, for known names and with path boundaries. A `*` may be a glob, so directly behind one (quoted or not) that hyphen form converts only between exactly two stars (`**/gsd-<cmd>**`); the colon form converts behind any star. The check reports an unconverted name behind a star, and a converted one behind a star of a path. Runtime code formats commands when it runs, and data that holds a command holds the authoring token or a `{cmd:<name>}` token.
2. The Runtime Surface corpus (`gsd-core/agents`, `gsd-core/commands`) keeps the authoring token, because `/gsd:surface` re-stages from it. The check leaves it out by the install plan's list of corpus trees, then re-stages one tree per runtime from it and reads the result.
3. The check is `scripts/lint-install-rewrite.cjs`, run by `npm run lint:installs`, which `lint:ci` calls and CI runs in the `lint-installs` job (#7539). Its first half installs every installable runtime, global and local, reads every installed text, and compares the written paths with `docs/INSTALL-MANIFEST.json`. These installs take the full profile. A lean profile is not always a subset of it (some runtimes write skills for `core` and `standard` that `full` does not), so where the manifest lists a `standard` path that `full` lacks, or a `core` path that both lack, that profile is installed and read too. Paths are compared, not contents: a file that a lean profile writes at a path `full` also writes is not read in the lean form. Re-staging and the installed `gsd-tools` are checked on the full installs. Its second half renders the typed compiled surfaces (capability texts, smart-entry menu, health advice, advertised next command) per runtime. It has no allowlist and no baseline: the changelog, the runtime code copied verbatim and the installer's migration journal are left out by kind, each with its reason in the script. It checks command names and their form, not the flags of a registered command, and not a `gsd:<name>` without its slash that names no command.
4. A command literal in `src/` or `hooks/` is a finding of the ESLint rule `local/no-literal-command-form`.

### D6. Subsumed scans are deleted, not kept beside the extractor

Each scan below was deleted once the extractor or the installed check carried its rule, each with a fixture. Corrected on 2026-12-26 to what was deleted:

| Deleted | Replaced by | What stays, and why |
|---|---|---|
| `scripts/lint-phase-arg-assignment.cjs` and the lint half of its test | R4 (`unassigned_variable`, `noncanonical_binding`) | The runtime derivation tests and the pins of shipped lines, in `tests/phase-arg-derivation.test.cjs`: they run the shipped lines. |
| the report of an unfollowed reference include in `scripts/check-contract-drift.cjs` | R5 | The follower and its containment check: the marker checks read the included text. |
| `<execution_context>` `@`-ref existence and workflow reachability in `scripts/lint-command-contract.cjs` | R5, R9 | Name, description, `allowed-tools` and the trailing-prose rule: they are format rules, not reference rules. |
| `scripts/lint-portable-grep.cjs`, `scripts/lint-portable-timeout.cjs` and their tests | R7 | The behaviour tests of `run-with-timeout`. |
| the call-site table of the #4483 text contract | R3, R4 | A contract of presence only, `predicate-gate-dispatch-4483`: no rule of the extractor can see that a call was removed. |
| the static template tests of `tests/command-arguments-block.test.cjs` | R8 | The rest of the file, which tests runtime behaviour: skills, install converters, the quoted-heredoc paths and the round trips. |
| the missing-template test of #4783 | R6 | The placeholder and #6118 tests, in `tests/execute-phase-continuation-prompt.test.cjs`: they are about content. |
| `tests/runtime-command-form.test.cjs` (deleted by #6054) | D5 | Its behaviour rows, in `tests/command-form-output.test.cjs`. |
| nothing from `tests/plugin-manifest.test.cjs` | D3 `duplicate_registration` adds the generation-time conflict | The live-loader registers-once test, as end-to-end evidence. |

Keeping a scan beside the extractor is the defect this ADR closes. Two copies that agree today are the same defect as two that disagree.

### D7. Phase ownership

Each "Done when" item of #4909 has exactly one **owner**: the phase whose merge marks the item met. Earlier phases may **contribute** parts the owner relies on. The owner verifies the whole item.

| #4909 "Done when" | Owner | Contributes |
|---|---|---|
| CLI surface manifest exists and is `--check`ed | P1 [#6051](https://github.com/open-gsd/gsd-core/issues/6051) | — |
| Every flag-taking verb declares its required inputs; a call site omitting one fails the check | P3 [#6053](https://github.com/open-gsd/gsd-core/issues/6053) (R3, R3b) | P1 (the declarations) |
| Post-install tree manifest per runtime and profile, `--check`ed | P2 [#6052](https://github.com/open-gsd/gsd-core/issues/6052) | — |
| Two artifacts cannot install to one path; duplicate registration is a generation conflict | P2 [#6052](https://github.com/open-gsd/gsd-core/issues/6052) | — |
| One extractor across `workflows/`, `agents/`, `commands/`, `skills/` | P3 [#6053](https://github.com/open-gsd/gsd-core/issues/6053) | — |
| No unrewritten command form in any shipped artifact, `bin/lib` included | P4 [#6054](https://github.com/open-gsd/gsd-core/issues/6054) | — |
| Every rule has a positive control | P5 [#6055](https://github.com/open-gsd/gsd-core/issues/6055) (final audit across all rules) | P2 (D3 conflicts), P3 (R1–R9), P4 (D5) |
| `secure-phase.md` / `validate-phase.md` fail the check (pre-#4831 fixture) | P3 [#6053](https://github.com/open-gsd/gsd-core/issues/6053) | — |
| Failing-first regression per absorbed issue | P5 [#6055](https://github.com/open-gsd/gsd-core/issues/6055) (final audit) | P2 (#4855, #4860), P3 (#4777, #4772, #4483, #4841, #4783, #4805, #4780), P4 (#4859) |
| Subsumed per-surface scans are deleted | P5 [#6055](https://github.com/open-gsd/gsd-core/issues/6055) | — |

#4838, #4776 and #4790 cannot be expressed through the seam. Under the epic's own rule they are recorded as a comment on #4909 ([comment](https://github.com/open-gsd/gsd-core/issues/4909#issuecomment-6727951092)) and dropped from the failing-first item. Each keeps the regression test its own fix shipped with.

Order: P0 → {P1, P2} → P3 (needs both manifests) and P4 (needs P2) → P5.

## Consequences

- A workflow body does not ship until it resolves. Adding a verb, a flag, an `@`-ref, or a shell command to shipped text is checked against a declared contract at lint time.
- Phase 1 makes flag validation strict for every verb. A flag a script passes that no handler reads becomes an `InvalidArgs` result. This is a user-visible `Changed` for those callers and needs its changeset and docs.
- The installer's plan (`createRuntimeArtifactInstallPlan`, extended) becomes the source of a committed manifest. An installer change that moves a path moves the manifest in the same diff, which `--check` enforces.
- The number of lint scripts goes down.

## Known limits

- The extractor is a token scanner, not a shell interpreter. `eval`, a verb name built at runtime, a one-line shell function body and backslash line continuations are not modeled. This is the same residual `tests/helpers/planning-add-guard.cjs` documents.
- R4 resolves across fenced blocks in one file. At runtime each fenced block can be a separate shell, so a value set in an earlier block may be empty later. R4 proves that a value is *assigned upstream*, not that it *survives* to the read.
- A script that reaches a shell through a pipe or `source <(…)` is not read, and a `set -a` in a subshell or an `if` counts as one that runs.
- In a shell fence the reader's verdict on a `grep` it parsed counts; the `grep -P` text pattern covers what it does not read.
- R7 is GSD's portability contract. It cannot reproduce a particular user's agent-shell allowlist.
- A flag name or verb built at runtime (`gsd_run "$VERB"`) is not resolved by R1–R3b.
- Cortex decision recall (`recall_decision`) was unavailable when this ADR was written, so no recorded decision was checked against it.

## Alternatives considered

1. **Fix each symptom where it was reported, and add a scan per symptom.** This is what happened, and it is why the defect class persists. Rejected by the epic.
2. **Infer flags from handler source (an AST walk over `flag(name)` closures).** A typo in a handler would become the contract, and a flag read through indirection would be invisible. Rejected: declare first, then generate.
3. **Run a real install per runtime × profile inside `lint:ci`.** Correct but too slow for a lint step. Rejected in favor of a committed manifest generated from the installer's plan, with `--check`. A real install still runs once per fixture cell in the test suite, as a parity check on the plan (D3).
4. **Resolve `${VAR}` per fenced block.** Stricter than the epic and wrong about how the model carries values between blocks. It would flag the dominant `INIT=$(…)`-then-`jq` pattern. Recorded as a known limit instead.
5. **A baseline file of tolerated findings.** It gives a ratchet that can be gamed and a second copy of the truth. Rejected; findings are fixed in the phase that introduces the rule.

## Ratification (2026-12-26)

Status moves to `Accepted` with Phase 5. The phases of [#4909](https://github.com/open-gsd/gsd-core/issues/4909):

| Phase | Issue | Pull request |
|---|---|---|
| 0, this ADR | [#6050](https://github.com/open-gsd/gsd-core/issues/6050) | [#6064](https://github.com/open-gsd/gsd-core/pull/6064) |
| 1, CLI surface manifest | [#6051](https://github.com/open-gsd/gsd-core/issues/6051), in slices [#6088](https://github.com/open-gsd/gsd-core/issues/6088), [#6089](https://github.com/open-gsd/gsd-core/issues/6089), [#6090](https://github.com/open-gsd/gsd-core/issues/6090) | [#7491](https://github.com/open-gsd/gsd-core/pull/7491), [#7509](https://github.com/open-gsd/gsd-core/pull/7509), [#7572](https://github.com/open-gsd/gsd-core/pull/7572) |
| 2, install tree manifest | [#6052](https://github.com/open-gsd/gsd-core/issues/6052), with [#7472](https://github.com/open-gsd/gsd-core/issues/7472) | [#7489](https://github.com/open-gsd/gsd-core/pull/7489), [#7574](https://github.com/open-gsd/gsd-core/pull/7574) |
| 3, one extractor | [#6053](https://github.com/open-gsd/gsd-core/issues/6053), with [#7473](https://github.com/open-gsd/gsd-core/issues/7473) and [#7474](https://github.com/open-gsd/gsd-core/issues/7474) | [#7484](https://github.com/open-gsd/gsd-core/pull/7484), [#7651](https://github.com/open-gsd/gsd-core/pull/7651), [#7727](https://github.com/open-gsd/gsd-core/pull/7727) |
| 4, install rewrite | [#6054](https://github.com/open-gsd/gsd-core/issues/6054) | [#7676](https://github.com/open-gsd/gsd-core/pull/7676) |
| 5, subsumed scans removed | [#6055](https://github.com/open-gsd/gsd-core/issues/6055) | [#7774](https://github.com/open-gsd/gsd-core/pull/7774) |

The D6 table states what was deleted and what stays.

## Amendment (2026-12-29): corrected limits and records, and what #7854 changed

**Known limits.** `eval` and `trap` scripts, one-line function bodies and backslash line continuations are read; the first item under Known limits names them as unmodeled and is wrong there. The extractor is still a token scanner, not a shell interpreter, and the other limits stand.

**Where R5 and R6 run.** They are rules of the D4 table, judged on the installed trees by `npm run lint:installs`, not by `scripts/lint-shipped-contract.cjs`. R5 reports a pointer only when its target is missing: one with a `.` or `..` segment that leads to an installed file is not reported.

**Ratification.** Phase 1 also includes [#6087](https://github.com/open-gsd/gsd-core/issues/6087) (Phase 1a), pull request [#6100](https://github.com/open-gsd/gsd-core/pull/6100).

**Tests that stay beside the rules** (D6), because no rule reports their case:

- `tests/shipped-reference-cites.test.cjs`, that every reference pointer in `agents/` is one whole name: R5 passes a pointer with a `.` or `..` segment that leads to an installed file. And that no pointer there reaches its file through a directory link out of `references/`, names a second file with its trailing punctuation too, or dangles or has the bare form in backticks on a "For example" line: R5 follows such a link, reads the punctuation as the sentence's and skips the example.
- `tests/command-contract.test.cjs`, that every workflow path a command names exists: R6 does not report a parent-relative path such as `execute-phase/steps/x.md`.
- `tests/phase-arg-derivation.test.cjs`, that the named workflows assign `PHASE_ARG` in a canonical form: R4 does not report that a file lost its line, and it reads shell fences only.

**R2 and R3: the CLI's own parser is the judge.** `scripts/shipped-calls.cjs` turns the words of a shipped call into the argument lists the shell can make of them and gives each to `parseNamedArgs` with the verb's entry of `CLI_SURFACE`. It no longer restates what a flag is or which words a verb takes. What follows from that:

- `--flag=value` passes only where the CLI takes that form; D4 calls the two forms the same flag.
- A quoted word is one word. An unquoted variable is one case for each value the file assigns to it; a value the file does not spell out is one neutral word. Of an unquoted command substitution, the words of each `echo` that is not piped or redirected are judged.
- An unquoted word whose value the lint cannot read may pass any number of words: an expansion without a literal value in the file, an assigned value that holds an expansion or a substitution, a substitution that holds a command other than `echo`, `test`, `true`, `:`, an assignment or a shell keyword (`case` is one), and a substitution with a piped `echo` or one redirected elsewhere than to stderr (`>&2` puts nothing out). Where a `case` in a substitution writes its patterns as `(a)`, the flags its echoes put out are still checked; after `a)` they are not seen. Of such a call R2 reports unknown flags and a flag given twice, not surplus words or a missing value. A bundle (`"$@"`, `$ARGS`) still hides what it holds.
- A flag the verb's entry does not declare is `unknown_flag` also where the CLI ignores it. The exceptions are verbs with open field names or third-party flags, the stored value of `config-set`, and words the parser takes as values.
- R3 counts a required flag as passed where the call writes it, also inside `${X:+…}` or `${X+…}`. Beside a flag variable (a name ending in `_FLAG`, `_FLAGS`, `_PARAM`, `_PARAMS` or `_FLAG_ARG`) it does not ask for a flag that no positional word can replace, and beside a bundle it asks for nothing. A flag held by any other variable, or echoed by a substitution, does not count.
- Limit: an unquoted variable or conditional that holds several words is judged as bash splits it. zsh passes it as one word, and that call is not judged.
- `surplus_word` (R2) is a word the verb does not take, `refused_call` (R2) a flag given twice that the verb takes once. A flag without its value is `missing_required_input` (R3).
- In prose without backticks, surplus words are not judged: the sentence goes on after the call.

**D6: the scan that was left.** `tests/helpers/shipped-verb-calls.cjs` judged `gsd-tools` calls in the texts that R1 to R3 read. It now judges only `docs/` and `capabilities/`, and takes its verbs from `CLI_SURFACE` instead of a list of its own. One test asks it about the other shipped texts too, only whether a command is called at all. The scan of query names in `tests/documented-query-registry.test.cjs` is deleted, as R1 reads the same folders. So that nothing that scan read is lost, R1 alone also judges the name after `gsd_run query`, or another spelling of the launcher with `query`, where no command reader read the call: every name in a fence, a code span or `<code>`, and in plain prose (strings there included) only a name with a dot, without a second word. This replaces, for R1 only, "a bare verb is a mention" above. A family name without a subcommand is known there. A placeholder (`<verb>`, `$VERB`, `{verb}`, `…`, `init.<workflow>`) is no name. Not read: a launcher with a global flag whose value stands apart before `query` (`--cwd "$P" query`), a quoted name in a call no command reader read, a name on the next line of a wrapped code span, and a backticked name without a launcher. A file name after `query` in plain prose (`query output.json`) is read as a verb.

## Amendment (2026-12-30): R1 also reports `wrong_launcher` (#7875)

R1 has a second violation, `wrong_launcher`. The CLI registry names the launcher of each verb. A shipped call that names a different launcher is a finding. A verb that may never write a target needs `gsd_exec`. `gsd_exec` may also run a verb whose write targets the registry declares. R1 also reads `gsd_exec` and `gsd-exec.cjs` calls.

# Declare a flag on a gsd-tools command

Use this when you add a flag to a `gsd-tools` command, or add a new command, whose router lives in `gsd-core/bin/gsd-tools.cjs` or in a `src/*-command-router.cts` file. Every flag is declared in one registry, and the router reads it from there ([ADR-4909](../adr/4909-shipped-surface-contract-seam.md) D1). If a command is still listed under `undeclared` in [`CLI-SURFACE-MANIFEST.json`](../CLI-SURFACE-MANIFEST.json), its router parses its own flags until its migration issue lands. Leave such a command alone.

## 1. Declare the flag

Open `src/cli-surface.cts` and find the command's entry in `CLI_SURFACE`. The key is the canonical name: `state.update`, `milestone.complete`, `commit`. Add the flag to the list for its kind:

| The flag… | Add it to |
| --- | --- |
| takes one value | `valueFlags` |
| is a switch | `booleanFlags` |
| is a switch callers already pass that changes nothing | `ignoredFlags`: the command accepts it and does not list it as accepted; after the subcommand, outside the value slot of a value flag, it is dropped before the command reads its arguments. For `--json`, the commands that ignored it before their flags were declared are one closed list at the end of `src/cli-surface.cts`; do not add a new command to it |
| must be given | `requiredFlags`, as well as `valueFlags` |
| must have a value whenever it is passed | `nonEmptyFlags`, as well as `valueFlags` (`emptyValueFlags` / `emptyEqFlags` let a literal empty `''` / `--name=` through; `emptyEqFlags` alone, without `nonEmptyFlags`, reads `--name=` as `''` and never refuses the flag) |
| takes text that may itself start with `--` | `verbatimFlags`, as well as `valueFlags` (not with `eqFlags`, `optionalValueFlags`, `singleFlags` or `repeatableFlags`): the next token is the value, whatever it starts with |
| may also be written `--name=value` | `eqFlags`, as well as `valueFlags` |
| may be passed several times | `repeatableFlags`, as well as `valueFlags` |
| may be passed only once | `singleFlags`, as well as `valueFlags` (not with `repeatableFlags`) |
| takes several words up to the next flag | `listFlags` or `multiwordFlags` (see [the flag kinds](../CLI-TOOLS.md#command-flags-and-the-cli-surface-manifest)) |
| must have a value on every occurrence, not only the one that is read | `everyValueFlags`, as well as `valueFlags` and `nonEmptyFlags` |

Then say where the command's positional words may stand, with `positionals`:

- Set `interleavedPositionals: true` when the words and the flags may come in any order, as in the core families (`init`, `state`, `phase`, `roadmap` and the rest). `positionals` is then the most words, the verb tokens included, and every flag-shaped token is checked, even in a word's place.
- Leave it out when the command owns its first `positionals` slots. Those slots are not checked.

Use `everyValueFlags` when a later occurrence must not be empty either, as with the `init` verbs' `--phase` and `verification fingerprint --files`.

A repeated flag normally keeps its first occurrence and ignores the rest. `singleFlags` is the exception: a second occurrence (`--name <value>`, a bare `--name`, or `--name=<value>` when the flag is also in `eqFlags`), even with the same value, is rejected with reason `usage` (`--name given more than once`). Use it when a repeat most likely means a mistake, as with `find-phase --milestone`.

A `repeatableFlags` flag surfaces every value, so a handler can also take the last one. Add it to `emptyValueFlags` to keep a literal empty value, and to `bareEmptyFlags` to see an occurrence without a value as `''`.

List a flag in `requiredFlags` only when the command cannot run without it. A requirement that depends on other flags, such as "exactly one of `--phase` and `--plan`", stays a check in the handler.

## 2. Read it in the router

The router parses the arguments before any filesystem, git or subprocess work (after reading the subcommand):

```js
const flags = parseNamedArgsOrExit(args, specFor('milestone.complete'), error);
```

When the command also takes words (`interleavedPositionals`), read both at once:

```js
const { flags, words } = readVerbArgs(args, 'roadmap.get-phase', error);
```

`words` holds the positional words after the family and subcommand. Pass a fourth argument when the command starts earlier or later (the default is `2`). For a command that takes its phase as a word or as `--phase`, use `phaseArg(args, specFor(verb))`, which refuses two different phases.

Then read the value from `flags` (`flags['dry-run']`, `flags.name`). Do not read `args` for a flag. The ESLint rule `local/named-args-spec-from-registry` rejects `args.indexOf('--x')`, `args.includes('--x')`, `tok === '--x'` and inline specs in `gsd-tools.cjs` and in the `src/*.cts` routers and handlers that `eslint.config.mjs` lists for the rule.

## 3. Regenerate the manifest

```bash
npm run build:lib
npm run gen:cli-surface-manifest
```

Commit `docs/CLI-SURFACE-MANIFEST.json` with the change. `npm run lint:generated-sync` fails while it is stale. `tests/cli-surface-parity.test.cjs` then runs the real command and checks three things:
- it accepts each declared flag;
- it rejects an undeclared one;
- it rejects a missing required one.

## Adding a new command

Add the router to `HOST_COMMAND_ROUTERS` and its entry to `CLI_SURFACE`. The parity test fails for a dispatchable command that is in neither `CLI_SURFACE` nor `UNDECLARED_VERBS`. `UNDECLARED_VERBS` may only shrink, so a new command must be declared.

`REFUSED_VERBS` is for a name a router knows and refuses on purpose, such as `phase scaffold`, which lives under the top-level `scaffold` command. Add a name there only when the router answers it with an error and never runs it; it needs no `CLI_SURFACE` entry.

# Declare a flag on a gsd-tools command

Use this when you add a flag to a `gsd-tools` command, or add a new command. Every flag is declared in one registry, and the router reads it from there ([ADR-4909](../adr/4909-shipped-surface-contract-seam.md) D1).

## 1. Declare the flag

Open `src/cli-surface.cts` and find the command's entry in `CLI_SURFACE`. The key is the canonical name: `state.update`, `milestone.complete`, `commit`. Add the flag to the list for its kind:

| The flag… | Add it to |
| --- | --- |
| takes one value | `valueFlags` |
| is a switch | `booleanFlags` |
| is a switch callers already pass that changes nothing | `ignoredFlags`: the command accepts it and does not list it as accepted; after the subcommand, outside the value slot of a value flag, it is dropped before the command reads its arguments. For `--json`, the commands that ignored it before their flags were declared are one closed list at the end of `src/cli-surface.cts`; do not add a new command to it |
| must be given | `requiredFlags`, as well as `valueFlags` |
| must have a value whenever it is passed | `nonEmptyFlags`, as well as `valueFlags` (`emptyValueFlags` / `emptyEqFlags` let a literal empty `''` / `--name=` through; `emptyEqFlags` alone, without `nonEmptyFlags`, reads `--name=` as `''` and never refuses the flag; list such a name in `loneEmptyEqFlags` too) |
| takes text that may itself start with `--` | `verbatimFlags`, as well as `valueFlags` (not with `eqFlags`, `optionalValueFlags`, `singleFlags` or `repeatableFlags`): the next token is the value, whatever it starts with |
| may also be written `--name=value` | `eqFlags`, as well as `valueFlags` |
| may be passed several times | `repeatableFlags`, as well as `valueFlags` |
| may be passed only once | `singleFlags`, as well as `valueFlags` (not with `repeatableFlags`) |
| is refused by the handler, in words of its own, when it is missing | the `NEEDS` table, not `requiredFlags`: see [Declare what a call must pass](#declare-what-a-call-must-pass) |
| takes several words up to the next flag | `listFlags` or `multiwordFlags` (see [the flag kinds](../CLI-TOOLS.md#command-flags-and-the-cli-surface-manifest)) |
| must have a value on every occurrence, not only the one that is read | `everyValueFlags`, as well as `valueFlags` and `nonEmptyFlags` |

A command whose flags are the caller's own field names, as `state patch`, sets `openFields` with `positionals: 'rest'`.

Then say where the command's positional words may stand, with `positionals`:

- Set `interleavedPositionals: true` when the words and the flags may come in any order, as in the core families (`init`, `state`, `phase`, `roadmap` and the rest). `positionals` is then the most words, the verb tokens included, and every flag-shaped token is checked, even in a word's place.
- Leave it out when the command owns its first `positionals` slots. Those slots are not checked.
- Set `positionals: 'rest'` when every remaining token belongs to the command (`agent classify-failure`, `run-with-timeout`).
- Set `freePositionals: true` as well when any number of words is accepted but a flag among them is still checked (`requirements mark-complete`).

Use `everyValueFlags` when a later occurrence must not be empty either, as with the `init` verbs' `--phase` and `verification fingerprint --files`.

A repeated flag normally keeps its first occurrence and ignores the rest. `singleFlags` is the exception: a second occurrence (`--name <value>`, a bare `--name`, or `--name=<value>` when the flag is also in `eqFlags`), even with the same value, is rejected with reason `usage` (`--name given more than once`). Use it when a repeat most likely means a mistake, as with `find-phase --milestone`.

A `repeatableFlags` flag surfaces every value, so a handler can also take the last one. Add it to `emptyValueFlags` to keep a literal empty value, and to `bareEmptyFlags` to see an occurrence without a value as `''`.

List a flag in `requiredFlags` only when the command cannot run without it. A requirement that depends on other flags, such as "exactly one of `--phase` and `--plan`", stays a check in the handler.

### Declare what a call must pass

If the handler refuses a call for a missing input, add the command to the `NEEDS` table in `src/cli-surface.cts`. An entry is a list of groups, and a call passes at least one member of each: a flag name, or `<N>` for at least N positional words. `[['<1>', 'phase']]` means a phase as a word or as `--phase`. Do not repeat `requiredFlags` there. The lint reads these groups; the parser does not.

If the command reads the active workstream, add it to the workstream-scoped list in the same file.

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

A handler that reports refusals itself calls `readHandlerFlags(args, verb)`, where `args` are the tokens after the verb; it returns `{ flags }` or `{ refusal }`.

Then read the value from `flags` (`flags['dry-run']`, `flags.name`). Do not read `args` for a flag. The ESLint rule `local/named-args-spec-from-registry` rejects `args.indexOf('--x')`, `args.includes('--x')`, `args.includes(name)`, `args.slice(2).includes(name)`, `args.some(a => a === name)`, `tok === '--x'` (also with the flag name held in a `const`, or in a property of a `const` object, or destructured from a `const` list) and inline specs in `gsd-tools.cjs`, in every `src/**/*.cts` file and in the hand-written capability and profile routers. A read that is not a `gsd-tools` flag, such as another program's command line, carries an `eslint-disable-next-line` comment that names an issue and gives the reason. A whole function that parses another command line may use the block form instead: `/* eslint-disable local/named-args-spec-from-registry -- #N: reason */` before it and `/* eslint-enable local/named-args-spec-from-registry */` after it.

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

Add the router to `HOST_COMMAND_ROUTERS` and its entry to `CLI_SURFACE`. The parity test fails for a dispatchable command that has no entry in `CLI_SURFACE`, and for a sub-command without one that the router names when it refuses an unknown sub-command (its `Available:` text, or its usage line). An entry for a parent does not cover a sub-command beside its declared ones, and a command that has declared sub-commands but names none fails the test.

`REFUSED_VERBS` is for a name a router knows and refuses on purpose, such as `phase scaffold`, which lives under the top-level `scaffold` command. Add a name there only when the router answers it with an error and never runs it; it needs no `CLI_SURFACE` entry.

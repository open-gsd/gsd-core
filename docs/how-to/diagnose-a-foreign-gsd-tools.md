# How to diagnose which `gsd-tools` is running

Two packages publish a binary called `gsd-tools`: this one, and the predecessor
`get-shit-done-cc`. They answer some of the same verb names with **different** behavior.
This guide tells you which one you have and how to fix a bad resolution.

Use it when:

- a workflow behaves unlike its documentation,
- a workflow shell block stops with `gsd_run: command not found`,
- or you simply want to confirm which tool a project is running against.

## Why this matters

[#3129](https://github.com/open-gsd/gsd-core/issues/3129) is the worked example.
`phases.clear` **archives** your phase directories under this package and **deletes** them
under the predecessor. Both print success-shaped output, and `.planning/` is gitignored by
default, so the difference is invisible until the directories are gone.

Shipped workflows never call `gsd-tools` by name. They call `gsd_run`, which only this
package publishes (#3129). One lookup is different. When `/gsd-update` finds no `gsd-tools.cjs`
in the install folders, it uses the path of the `gsd-tools` on `PATH` to read the installed
version. On Claude Code, the `SessionStart` PATH hook puts the
`gsd-core/bin` of the install on `PATH`. The sections below confirm your setup.

## Ask the tool what it is

```bash
gsd-tools runtime-identity
```

A healthy GSD runtime prints:

```json
{
  "packageName": "@opengsd/gsd-core",
  "version": "1.12.0"
}
```

Three other outcomes are possible, and they mean different things:

| What you see | What it means |
|---|---|
| The JSON above | This is our tool. Nothing to do. |
| A usage screen mentioning `gsd-sdk`, exit 1 | This is the **predecessor's** binary. See [A different package owns it](#a-different-package-owns-it). |
| `Error: Unknown command: runtime-identity` | This is our tool, but **older than the verb**. See [It is an old gsd-core](#it-is-an-old-gsd-core). |
| Nothing runs at all | Nothing named `gsd-tools` is on your `PATH`. That is fine — workflows do not need it. |

Then find out which package owns the file:

```bash
readlink -f "$(command -v gsd-tools)"
```

## A different package owns it

The resolved path contains `get-shit-done-cc`, or the identity probe printed a `gsd-sdk`
usage screen.

Workflows will not reach it — they resolve `gsd_run`, which that package does not publish —
so this is no longer dangerous. It is still worth resolving, because *you* invoking
`gsd-tools` by hand will reach the wrong tool.

If you no longer use the predecessor:

```bash
npm uninstall -g get-shit-done-cc
```

If you need both installed, put this package's bin directory first on `PATH`:

```bash
export PATH="$(npm prefix -g)/bin:$PATH"
```

Re-run `gsd-tools runtime-identity` and confirm it reports `@opengsd/gsd-core`.

## It is an old gsd-core

The resolved path is inside `@opengsd/gsd-core`, but `runtime-identity` is not a known
command. That version predates the verb. Nothing is wrong beyond being out of date:

```bash
npm install -g @opengsd/gsd-core@latest
```

Workflows do not check the identity of `gsd_run`. The name itself belongs to this package.

## A workflow says `gsd_run: command not found`

No `gsd_run` is on the `PATH` of the shell block. On Claude Code, start a new session, so
that the `SessionStart` hook can run. Then confirm the binary is present:

```bash
command -v gsd_run
```

An installation that predates the `gsd_run` binary
([#381](https://github.com/open-gsd/gsd-core/issues/381)) has no launcher. Upgrade it:

```bash
npm install -g @opengsd/gsd-core@latest
```

## Tell "not installed" apart from "wrong one installed"

These two look similar and have opposite fixes:

```bash
command -v gsd_run   || echo "gsd_run:   NOT FOUND"
command -v gsd-tools || echo "gsd-tools: NOT FOUND"
```

- **`gsd_run` found** — workflows run this package's tools, whatever `gsd-tools` says.
- **`gsd_run` missing, `gsd-tools` present** — the likely collision case. Run
  `readlink -f "$(command -v gsd-tools)"` and follow the matching section above.
- **Both missing** — the shell has no GSD launcher on `PATH`. On Claude Code, start a new
  session.

## Related

- [Runtime identity](../FEATURES.md#168-runtime-identity) — why workflows call `gsd_run`
- [`runtime-identity`](../COMMANDS.md#runtime-identity) — the verb's exact output
- [#3129](https://github.com/open-gsd/gsd-core/issues/3129) — the incident this prevents

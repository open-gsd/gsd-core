# How to import a capability from a URL

This guide is for GSD users who want to install a published capability — from a git repository, an npm package, a tarball, or a local path. It covers running the install command, understanding the pre-install summary, consenting to executable surfaces, verifying integrity, and choosing a scope.

Before installing a third-party capability, read [Capability trust model](../explanation/capability-trust-model.md) to understand how GSD treats external code.

---

## Run the install command

The `install` subcommand accepts several source spec forms. Use whichever matches how the capability was published.

**Git repository at a tag:**

```bash
gsd_exec capability install https://github.com/some-org/gsd-cap-example.git#v1.0.0
```

**Git repository pinned to a commit SHA (fully reproducible):**

Use a complete 40- or 64-hex object ID. The server must permit fetching that object
under its unadvertised-object policy; a refusal fails the typed pin without fallback.

```bash
gsd_exec capability install https://github.com/some-org/gsd-cap-example.git#sha:0123456789abcdef0123456789abcdef01234567
```

**npm package:**

```bash
gsd_exec capability install npm:@some-org/gsd-cap-example@1.0.0
```

**Tarball at an HTTPS URL:**

```bash
gsd_exec capability install https://example.com/releases/gsd-cap-example-1.0.0.tgz
```

**Local path (for testing a capability you are developing):**

```bash
gsd_exec capability install ./path/to/capability
```

---

## Read the pre-install summary

The CLI asks no question. It fetches the capability and prints a summary of its surfaces. If the capability has an executable surface and you did not give `--yes`, the install stops with exit status 1. Nothing is installed.

The summary of a capability with one hook and one gate command looks like this:

```
Error: This capability declares executable surfaces and needs your consent before install:
  This capability ships executable surfaces that will run in your agent runtime:
    hooks (1): run as runtime hook commands
      - PostToolUse -> hooks/post-tool.js
    gate commands (1): run in a shell at a loop point
      - ship:pre -> node .gsd/capabilities/my-cap/checks/pre-ship.js "$GSD_GATE_PHASE_DIR"
    content: NO PINNED HASH — staged unverified (a computed sha512 is recorded in the ledger at install)
Re-run with --yes to grant consent and install.
```

The same summary is also printed to standard output as JSON. The executable surfaces are hooks, command modules, MCP servers, reviewer lanes, gate commands, and task content resolvers. These surfaces run on your machine. Review them carefully.

---

## Consent to executable surfaces

If you trust the source and accept each line of the summary, run the command again with `--yes`:

```bash
gsd_exec capability install <spec> --scope project --yes
```

The gate command in the example above has a path in the project. Thus the capability needs the project scope. The default scope is global. For a capability with no such path, you can omit `--scope project`.

The run with `--yes` gets the source again, and the source can change between the two runs. Pin the source before the first run:

- For a Git repository, use a commit: `<url>.git#sha:<commit>`, with the complete commit ID.
- For a tarball or an npm package, give `--integrity sha512-<hash>` in the two runs.

If you do not trust the source, do nothing more.

A capability with no executable surface (for example, only skills and prompt fragments) installs without `--yes`.

After the install, `gsd_exec capability update` can find a version that adds or changes an executable surface. The update then stops and prints the summary. Run it again with `--yes` to accept the change.
A project update also stops when the consent record of this machine does not cover it, or when you did not accept the source.
It prints each reason before the summary.

---

## Verify integrity (recommended for tarballs)

If the capability author has published an `sha512` integrity hash, pass it with `--integrity` to verify the download before extraction:

```bash
gsd_exec capability install https://example.com/releases/gsd-cap-example-1.0.0.tgz \
  --integrity sha512-AbCdEf...
```

If the computed hash does not match the value you provide, GSD aborts the install. Nothing is written to disk. This protects against a tampered or corrupted download.

For Git and npm installs, the hosting platform provides its own transport-layer assurance. The `--integrity` flag is most important for tarball URLs hosted outside a verified registry.

---

## Choose a scope

Use `--scope project` to install the capability for the current project only. The files land in `.gsd/capabilities/<id>/` relative to the project root. The ledger entry goes into `.gsd-capabilities.json` at the project root.

```bash
gsd_exec capability install <spec> --scope project
```

Use `--scope global` (the default) to install for all your projects on this machine. The files land in `~/.gsd/capabilities/<id>/` and the ledger is `~/.gsd-capabilities.json`. If `GSD_HOME` is set, it replaces `~` in both paths.

```bash
gsd_exec capability install <spec> --scope global
```

If one capability `id` is installed in both scopes, GSD loads the global one and skips the project one with a warning. Use project scope when the capability is specific to one codebase.

---

## Handle a version mismatch

If the capability's `engines.gsd` requirement is not satisfied by your installed GSD version, the install will be blocked:

```
Error: capability install blocked: capability requires engines.gsd ">=99.0.0" but host is 1.26.0 (compatVersions offers 0.9.0 for this host)
```

In this case, upgrade GSD with `gsd update` and try again, or install an older version. The last part of the message is there only if the capability publishes a `compatVersions` entry for your GSD. GSD does not install that version itself. Run `install` again with the source of that version, for example its Git tag.

---

## Handle a blocked install (strict_known_registries)

Your organisation can set `capabilities.strict_known_registries` in your GSD config to a list of permitted sources. GSD then refuses an install from each other source. The message names the setting. With a list that has entries, a source outside the list gives this message:

```
Error: capability install blocked: source host "github.com" is not in capabilities.strict_known_registries
```

With an empty list, GSD refuses each external source, and the message is:

```
Error: capability install blocked: capabilities.strict_known_registries is [] — all external capability installs are disabled. Install from a local path, or add an allowed host to the list.
```

To install the capability, either ask your administrator to add the source to the allowlist, or install from an approved source.

---

## Install from a script

In a script or CI job, pass `--yes` when you know the surfaces of the capability. Use it only when you are certain about what you are installing.

```bash
gsd_exec capability install <spec> --yes
```

---

## Confirm the installation

After a successful install, verify the capability is active:

```bash
gsd capability list
```

The output shows each installed capability, its version, scope, and enabled status. If the capability did not activate as expected, check that your GSD version satisfies `engines.gsd` and that the capability is not disabled.

---

## A worked example: projects-sync

[`projects-sync`](https://github.com/The-Artificer-of-Ciphers-LLC/projects-sync-capability) is a reference third-party capability — it mirrors a project's `.planning/ROADMAP.md` to GitHub Issues, Milestones, and Projects v2. Install it the same way as any URL spec:

```bash
gsd_exec capability install https://github.com/The-Artificer-of-Ciphers-LLC/projects-sync-capability.git#v0.1.0 --scope project
gsd-tools config-set projects-sync.enabled true   # opt-in, default off
gsd-tools projects-sync status                     # dry run
```

It is a `role: feature` capability that registers an `execute:pre` step and a `ship:post` contribution (both `onError: skip`) and contributes the `projects-sync` command family — a concrete model for the manifest shape, hook registration, and command-router conventions described in [Develop a capability](./develop-a-capability.md).

---

## Next steps

- [Version and update a capability](./version-a-capability.md) — check for updates with `gsd capability outdated` and apply them with `gsd_exec capability update`.
- [Remove a capability](./remove-a-capability.md) — uninstall with `gsd capability remove`, including the `--purge-data` option.
- [Capability trust model](../explanation/capability-trust-model.md) — the full explanation of how GSD handles trust for first-party and third-party capabilities.
- [Capability manifest](../reference/capability-manifest.md) — field reference for `capability.json`.

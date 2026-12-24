# Community-maintained ports listed in the runtime install guide

**Source:** [#7101](https://github.com/open-gsd/gsd-core/issues/7101)
**Decision:** wontfix — closed as filed; redirected to the EoS Registry
**Date:** 2026-12-12

## Proposal summary

The reporter asked to add a section for DeepSeek Harness (dsh) to `docs/how-to/install-on-your-runtime.md` and its zh-CN translation. GSD Core has no installer path for dsh. The section would point readers to **dsh-gsd**, a community-maintained, out-of-tree dsh plugin bundle that ports the `gsd-*` skills, the workflow engine and the guard/lifecycle hooks onto dsh's own hook events. The section would be labelled "community port, outside the supported-runtime matrix". The request changes no installer code and no capability descriptor.

## Why GSD does not own this

- **The install guide documents the supported runtimes and their own installer paths.** `docs/how-to/install-on-your-runtime.md` is the how-to for runtimes GSD Core installs into. A bundle that is maintained elsewhere, with its own install steps and release cycle, is outside that matrix. Listing it there makes the guide vouch for steps GSD does not test or ship.
- **A non-endorsing catalog for community host integrations already exists.** The EoS Registry (`docs/registries/eos.json`, rendered as `docs/registries/eos-registry.md`) lists out-of-tree host integrations such as `gsd-cursor`, `gsd-omp`, `gsd-qoder` and `gsd-reasonix` without endorsing them. Its entry schema (`docs/registries/README.md`, "EoS entries") requires the ADR-1239 `protocolVersion` the integration implements, among other fields. A community port gets its listing there, through a registry-entry docs PR.
- **Same route as earlier out-of-tree host requests.** [`eos-registry-not-in-tree-runtime.md`](./eos-registry-not-in-tree-runtime.md), [`crush-runtime-in-core.md`](./crush-runtime-in-core.md) and [`zoo-runtime-in-core.md`](./zoo-runtime-in-core.md) send new host integrations to the EoS Registry, not into core surfaces.

The proposal got this right, and it is not a ground for rejection: it framed dsh-gsd as community-maintained and outside the supported matrix, asked for no installer or descriptor change, and aimed to keep users from copying `agents/` or `commands/` files by hand.

## What this does NOT cover

This entry denies **adding a community-maintained, out-of-tree port to the per-runtime install guide** (or its translations). It does not deny:

- **An EoS Registry entry for dsh-gsd** (or any other community port) that meets the registry schema. That is the intended route.
- **First-party support for a new runtime** proposed as an in-tree installer path. That is a separate decision with its own entries above.
- **Fixes to the install guide's existing content**, including the zh-CN translation's stale Node.js prerequisite the reporter noticed. That is a translation fix.
- **A generic pointer from the install guide to the EoS Registry** that names no individual port.

## Re-open criteria

- GSD Core ships an installer path for the runtime. It then belongs in the guide as a supported runtime, not as a community port.
- Or the maintainers decide that the install guide carries a non-endorsing "community ports" section generated from the EoS Registry, so the registry stays the single source and the guide only renders it.

## Related

- [`eos-registry-not-in-tree-runtime.md`](./eos-registry-not-in-tree-runtime.md): new host runtimes go to the EoS Registry
- [`crush-runtime-in-core.md`](./crush-runtime-in-core.md), [`zoo-runtime-in-core.md`](./zoo-runtime-in-core.md): earlier host requests redirected the same way
- [`docs/registries/README.md`](../docs/registries/README.md): EoS entry schema and submission process
- [#7101](https://github.com/open-gsd/gsd-core/issues/7101): the issue this was decided on

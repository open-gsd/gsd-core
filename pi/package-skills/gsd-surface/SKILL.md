---
name: gsd-surface
description: "Toggle which skills are surfaced — apply a profile, list, or disable a cluster without reinstall"
---
Invoke this Pi skill with `/skill:gsd-surface`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Manage the runtime skill surface without reinstall. Reads/writes `__GSD_PI_ENGINE_ROOT__/.gsd-surface.json`
(sibling to `__GSD_PI_ENGINE_ROOT__/.gsd-profile`) and re-stages the active skills directory in place.
Skill dirs live at `__GSD_PI_ENGINE_ROOT__/skills/gsd-*/`.

Sub-commands: list · status · profile · disable · enable · reset
</objective>

## Setup

Run this first, once per invocation. Every snippet below reuses the values it defines
(`runtime`, `scope`, `runtimeConfigDir`, `layout`, `manifest`, `CLUSTERS`, `registry`); none of them is
defined anywhere else. Stop when it throws: an empty manifest means the install source is missing, and
`applySurface` refuses to run on one (nothing is staged, copied, pruned or written).

```js
// surface-setup
const path = require('node:path');
const os = require('node:os');
const runtime = 'claude';
const scope = 'global';
const runtimeConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const { applySurface, listSurface, readSurface } = require(runtimeConfigDir + '/gsd-core/bin/lib/surface.cjs');
const { CLUSTERS } = require(runtimeConfigDir + '/gsd-core/bin/lib/clusters.cjs');
const { loadSkillsManifest, readActiveProfile } = require(runtimeConfigDir + '/gsd-core/bin/lib/install-profiles.cjs');
const { resolveRuntimeArtifactLayout, findInstallSourceRoot } = require(runtimeConfigDir + '/gsd-core/bin/lib/runtime-artifact-layout.cjs');
const registry = require(runtimeConfigDir + '/gsd-core/bin/lib/capability-registry.cjs');
const manifest = loadSkillsManifest(findInstallSourceRoot(runtimeConfigDir));
if (manifest.size === 0) throw new Error('No skill manifest found for ' + runtimeConfigDir + '; run `npm i -g @opengsd/gsd-core` to reinstall GSD.');
const layout = resolveRuntimeArtifactLayout(runtime, runtimeConfigDir, scope);
```

---

## Sub-command routing

Parse the first token of the `<arguments>` block:

| Token | Action |
|---|---|
| `list` | Show enabled + disabled clusters and skills |
| `status` | Alias for `list` plus token cost summary |
| `profile <name>` | Write `baseProfile` and re-stage |
| `profile <n1>,<n2>` | Composed profiles (comma-separated, no spaces) |
| `disable <cluster>` | Add cluster to `disabledClusters`, re-stage |
| `enable <cluster>` | Remove cluster from `disabledClusters`, re-stage |
| `reset` | Delete `.gsd-surface.json`, return to install-time profile |
| *(none)* | Treat as `list` |

---

## list / status

After Setup, call `listSurface` (from the engine module at
`${runtimeConfigDir}/gsd-core/bin/lib/surface.cjs`):

```js
const { enabled, disabled, tokenCost } = listSurface(runtimeConfigDir, manifest, CLUSTERS, registry);
```

Display:

```
Enabled (N skills, ~T tokens):
  core_loop:   new-project  discuss-phase  plan-phase  execute-phase  help  update
  audit_review: …
  …

Disabled:
  utility:  health  stats  settings  …

Token cost: ~T (budget cap ~500 tokens for 200k context @ 1%)
```

For `status` also append:

```
Base profile:   standard  (from .gsd-surface.json)
Install profile: standard  (from .gsd-profile)
```

---

## Mutation protocol

Derive the next `surfaceState` in memory and pass it to `applySurface` as
`opts.surfaceState`. Do not call `writeSurface` first: `applySurface` stages all
artifact kinds before mutation and publishes the candidate state only after
materialization succeeds. Pass `null` to reset to the install-time profile.

---

## profile \<name\>

1. Read current surface; if there is none, seed from the install profile. `name` is the profile the user typed:
```js
const surfaceState = readSurface(runtimeConfigDir) ?? {
  baseProfile: readActiveProfile(runtimeConfigDir) || 'full',
  disabledClusters: [],
  explicitAdds: [],
  explicitRemoves: [],
};
surfaceState.baseProfile = name;
```
2. Keep the new state in memory; do not write it directly.
3. Re-apply (the layout and manifest come from Setup):
```js
applySurface(runtimeConfigDir, layout, manifest, CLUSTERS, registry, { surfaceState });
```
4. Confirm: "Surface updated to profile `<name>`. N skills enabled."

---

## disable \<cluster\>

Valid cluster names: `core_loop`, `audit_review`, `milestone`, `research_ideate`,
`workspace_state`, `docs`, `ui`, `ai_eval`, `ns_meta`, `utility`.

1. Validate cluster name against `Object.keys(CLUSTERS)`.
2. Read or initialize surface state, then add the cluster to `surfaceState.disabledClusters` (deduplicate). `cluster` is the name the user typed:
```js
const surfaceState = readSurface(runtimeConfigDir) ?? {
  baseProfile: readActiveProfile(runtimeConfigDir) || 'full',
  disabledClusters: [],
  explicitAdds: [],
  explicitRemoves: [],
};
if (!surfaceState.disabledClusters.includes(cluster)) surfaceState.disabledClusters.push(cluster);
```
3. Apply the in-memory candidate:
```js
applySurface(runtimeConfigDir, layout, manifest, CLUSTERS, registry, { surfaceState });
```
4. Confirm: "Disabled cluster `<cluster>`. N skills removed from surface."

---

## enable \<cluster\>

1. Read surface state; if null, nothing to enable — print "No surface delta active."
2. Remove the cluster from `surfaceState.disabledClusters`. `cluster` is the name the user typed:
```js
const surfaceState = readSurface(runtimeConfigDir); // null: nothing to enable, stop
surfaceState.disabledClusters = surfaceState.disabledClusters.filter((c) => c !== cluster);
```
3. Apply the in-memory candidate:
```js
applySurface(runtimeConfigDir, layout, manifest, CLUSTERS, registry, { surfaceState });
```
4. Confirm: "Enabled cluster `<cluster>`. N skills added back to surface."

---

## reset

1. Check if `.gsd-surface.json` exists.
2. Do not delete it directly.
3. Re-apply with `{ surfaceState: null }`; the state file is removed only after
   the install-time profile materializes successfully:
```js
applySurface(runtimeConfigDir, layout, manifest, CLUSTERS, registry, { surfaceState: null });
```
4. Confirm: "Surface reset to install-time profile `<name>`."

---

## runtimeConfigDir resolution

The `runtimeConfigDir` for `applySurface` is the **base Claude config directory**
(`__GSD_PI_ENGINE_ROOT__`), NOT the skills sub-directory (`__GSD_PI_ENGINE_ROOT__/skills`).

This matches `installRuntimeArtifacts` and `uninstallRuntimeArtifacts`, which also
receive `__GSD_PI_ENGINE_ROOT__` as `configDir`. The skill dirs themselves live at
`__GSD_PI_ENGINE_ROOT__/skills/gsd-*/` because the `claude global` layout has `destSubpath =
'skills'` — they are derived from `configDir`, not the root for it.

```bash
# Claude Code — global install
RUNTIME_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-__GSD_PI_ENGINE_ROOT__}"
SCOPE="global"

# Artifact destinations are derived from runtime layout
# via resolveRuntimeArtifactLayout(runtime, RUNTIME_CONFIG_DIR, SCOPE)
# then applySurface(RUNTIME_CONFIG_DIR, layout, manifest, CLUSTERS)
```

The Setup snippet above resolves the same value as `process.env.CLAUDE_CONFIG_DIR || __GSD_PI_ENGINE_ROOT__`.

Surface state is stored at `${RUNTIME_CONFIG_DIR}/.gsd-surface.json`
(i.e. `__GSD_PI_ENGINE_ROOT__/.gsd-surface.json`).

All paths can be overridden by reading the `CLAUDE_CONFIG_DIR` env var if set.

---

## Error handling

- Unknown cluster name → list valid cluster names, exit without writing.
- Unknown profile name → list known profiles (`core`, `standard`, `full`), exit.
- Setup throws (no skill manifest, or `applySurface` refuses an empty one) → stop; nothing was changed. Missing `surface.cjs` → prompt: "Run `npm i -g @opengsd/gsd-core` to reinstall GSD."

<execution_context>
Surface state file: `__GSD_PI_ENGINE_ROOT__/.gsd-surface.json`
Install profile marker: `__GSD_PI_ENGINE_ROOT__/.gsd-profile`
Skill dirs: `__GSD_PI_ENGINE_ROOT__/skills/gsd-*/`
Engine module: `__GSD_PI_ENGINE_ROOT__/gsd-core/bin/lib/surface.cjs`
Cluster definitions: `__GSD_PI_ENGINE_ROOT__/gsd-core/bin/lib/clusters.cjs`
</execution_context>

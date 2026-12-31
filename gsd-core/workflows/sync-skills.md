@~/.claude/gsd-core/references/response-language-directive.md

# sync-skills — Cross-Runtime GSD Skill Sync

**Command:** `/gsd:update --sync`

Check the managed `gsd-*` skills of one runtime. The command supports identity sync only, where the source and each destination are the same runtime.

<required_reading>
@~/.claude/gsd-core/references/run-context.md
</required_reading>

---

## Arguments

| Flag | Required | Default | Description |
|------|----------|---------|-------------|
| `--from <runtime>` | Yes | *(none)* | Source runtime |
| `--to <runtime>` | Yes | *(none)* | Destination runtime. **Must equal `--from`**, so the value `all` is refused too. Cross-runtime sync is refused (#3025: skill content and layout are runtime-specific and produced by the installer's per-runtime converters). Use the installer for a different runtime. |
| `--dry-run` | No | *on by default* | Preview. It cannot be used together with `--apply`. |
| `--apply` | No | *off* | Apply |

**Supported runtime names:** `antigravity`, `augment`, `claude`, `cline`, `codebuddy`, `codex`, `copilot`, `cursor`, `grok`, `hermes`. Also `kilo`, `kimi`, `kimi-code`, `opencode`, `pi`, `qwen`, `trae`, `windsurf`, `zcode` — the full capability registry runtime set.

The set is `runtimes` of `gsd-core/bin/lib/capability-registry.cjs`, plus `grok`, without `vscode`.

`grok` is a live `~/.agents`-layout branch of `getGlobalConfigDir`, and `GROK_AGENTS_HOME` overrides it. `vscode` has no skills root (#2103).

---

## Step 1: Start the run

This is the only call that reads the arguments. The verb refuses an unknown flag (#7696).

```bash
gsd_run run start sync-skills --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

Keep `run` as `{run}`. A failed call stops the workflow.

---

## Step 2: Check the sync

```bash
gsd_run skills-sync --run {run}
```

The verb checks the runtime ids, refuses a cross-runtime pair and resolves each skills root. An id must be lowercase letters, digits and hyphens, so a hostile value cannot run a command. It reads the skills-root table of the shipped `gsd-tools` binary, because installed trees have no installer entry point (#3024).

Show the output. For identity sync it is `All destinations are up to date. No changes needed.` No file is written, with or without `--apply`.

---

## Step 3: End the run

```bash
gsd_run run end --run {run}
```

---

## Limitations

- **Cross-runtime sync is refused** (#3025). A verbatim copy damages the destination, and some runtimes share the skills root of another runtime. To install skills for a different runtime, run the GSD installer for that runtime: `npx -y @opengsd/gsd-core@latest --global --<runtime>`. `grok` has no installer flag, because it shares the `codex` skills root.
- Cross-project skills (`.agents/skills/`) are out of scope. Only global runtime skills roots are checked.
- Bidirectional sync is not supported. Choose one source with `--from`.

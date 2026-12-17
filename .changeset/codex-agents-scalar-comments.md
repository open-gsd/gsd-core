---
type: Fixed
pr: 0
---
**Comments above your own `[agents]` settings in Codex `config.toml` survive install, update and uninstall** — a `# note` line between two of your `[agents]` scalars (for example above `interrupt_message`) was dropped every time GSD rewrote the managed block, even though the scalar itself was kept; each comment run is now kept directly above the setting it describes. A comment above a setting GSD drops (`max_depth`, an unknown key, or a multiline-string value) is dropped with it; any other comment inside the `[agents]` table stays. Install also no longer mangles a `$&`, `$'` or `$1` inside a comment or value.

---
type: Fixed
pr: 7344
---
**Comments above your own `[agents]` settings in Codex `config.toml` survive install, update and uninstall** — a `# note` line between two of your `[agents]` settings (for example above `interrupt_message`) was dropped every time GSD rewrote the managed block, even though the setting itself was kept. Each comment now stays directly above the setting it describes. When install rewrites the table, a comment above a setting GSD drops (`max_depth`, an unknown key or a multiline-string value) goes with that setting. A comment after the last `[agents]` setting is kept in the file, but install moves it out of the table to the user part of the file. Install also no longer mangles a `$&`, `$'` or `$1` inside a comment or value.

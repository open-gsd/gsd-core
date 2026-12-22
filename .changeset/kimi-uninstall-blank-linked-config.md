---
type: Fixed
pr: 7258
---
**A Kimi uninstall now leaves a symlinked `config.toml` alone when its target is empty or holds only whitespace** — such a file has no GSD block to strip, but the uninstall treated it as GSD-only: without `GSD_ALLOW_SYMLINKED_DEST` it exited 1 with a symlink refusal, and with it the target was rewritten on every run (a whitespace-only target was emptied). Because an opted-in uninstall over a GSD-only linked target leaves exactly this empty file behind, every later uninstall without the opt-in failed. A linked `config.toml` with no GSD block is now never resolved or written; a regular blank file is still removed as before.

---
type: Fixed
pr: 7068
---
**Windsurf install and uninstall refuse up front when `hooks.json` sits in a directory GSD cannot write to** — with `GSD_ALLOW_SYMLINKED_DEST=1` and a link into a read-only directory (a Nix home-manager layout, for example), the uninstall removed the agents and profile marker and then died with an uncaught `EACCES`; it now names the directory, prints "Nothing was uninstalled." and exits 1, and the install refuses before it writes anything. (#6524)

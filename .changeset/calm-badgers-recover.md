---
type: Security
pr: 0
---
**Capability recovery stays in the capability store of its scope** — `gsd capability` commands run a recovery step for interrupted operations. That step now removes nothing and rolls nothing back when `.gsd`, `.gsd/capabilities` or `.gsd/capabilities/.staging` is a link. A warning names the link. These link checks apply to a project, and a link in the global scope works as before. In a project, `capability install`, `update` and `remove` also refuse a link in the store. Recovery applies the hooks and MCP servers of a project bundle only with the consent of this machine. Under `gsd_run` it changes no settings file. In a project, `update` asks for consent when this machine has no record of the installed bundle. No command writes a `.git` entry, or replaces a shared file that holds no JSON object. (#7875)

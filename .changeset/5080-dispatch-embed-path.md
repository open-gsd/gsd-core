---
type: Added
pr: 7169
---
**`/gsd-execute-phase` can deliver the executor's procedure files and the sequential root-pin guard by path (`workflow.dispatch_embed: "path"`)** — the dispatch prompt lists the `<execution_context>` files by absolute path for the executor to Read in full instead of copying their contents in, and the bound root-pin guard is written once per run to the checkout's git dir, with each sequential `<project_root_pin>` block holding one line that runs it and halts with FATAL unless the file exits 0 and prints its ok line, which the bound guard prints from the pinned checkout or an immediate submodule of it, as the inline guard allows. The default, `"inline"`, keeps inlining both. (#5080)

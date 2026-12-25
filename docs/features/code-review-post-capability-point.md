---
id: 5745
title: Code-Review Post Loop Point
group: v1.26.0 Features
---

**Purpose:** A capability can act once the code review is recorded, for example to file a ticket for each open finding. Before, no loop point existed after `<NN>-REVIEW-DISPOSITION.md` was written.

**Seam:** The loop point `code-review:post` runs after the disposition step writes the ledger. Both callers of that step, the phase verification gate and the `/gsd-code-review` fix run, inherit it. The point sits between `verify:post` and `ship:pre`, so a `ship:pre` step may consume the ledger.

**Requirements:**
- REQ-CODE-REVIEW-POST-01: `loop render-hooks code-review:post --raw` resolves; the point is part of the generated host contract.
- REQ-CODE-REVIEW-POST-02: The point renders once per ledger write. An unchanged, skipped or refused run renders nothing.
- REQ-CODE-REVIEW-POST-03: Only `step` hooks run there. A failing hook records a warning and never blocks the phase.
- REQ-CODE-REVIEW-POST-04: A capability declaring a hook at `code-review:post` must declare an `engines.gsd` range that excludes cores older than 1.26.0; the registry build enforces it.

**Out of scope:** `gate` and `contribution` hooks at the point, and changes to the ledger format.

See [ADR-857](../adr/857-capability-system.md) and the [capability manifest reference](../reference/capability-manifest.md#valid-point-values).

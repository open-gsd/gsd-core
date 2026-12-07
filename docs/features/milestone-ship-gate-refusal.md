---
id: 5482
title: Milestone Close Ship-Gate Refusal
group: v1.23.0 Features
---

**Command:** `gsd-tools milestone complete <version> --confirm`, `--dry-run --check-gates`; `/gsd-complete-milestone`, `/gsd-audit-milestone`

**Purpose:** A milestone close cannot be undone, so it re-checks blocking `ship:pre` predicate gates before it writes anything (`/gsd-ship` alone enforces `security`, `broken-windows` and `check.query` gates).

**Requirements:**
- REQ-SHIPGATE-01: `--confirm` runs each active capability's blocking `ship:pre` `check.predicate` gate, except `security` and `broken-windows`, once per milestone phase and refuses with `milestone_gate_blocked` while one blocks; `--force` does not bypass it.
- REQ-SHIPGATE-02: Plain `--dry-run` runs no gate command and reports no gate result; `--dry-run --check-gates` runs the gates and reports `would_refuse` and `gate_warnings`.
- REQ-SHIPGATE-03: `/gsd-complete-milestone` (preflight) and `/gsd-audit-milestone` (step 5.6) pass `--check-gates`.

See [CLI tools](CLI-TOOLS.md) and [json-errors](json-errors.md).

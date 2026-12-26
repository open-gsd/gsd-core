Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

# UAT file format (`create_uat_file`)

```markdown
---
status: testing
phase: XX-name
source: [list of SUMMARY.md files]
started: [ISO timestamp]
updated: [ISO timestamp]
---

## Current Test
<!-- OVERWRITE each test - shows where we are -->

number: 1
name: [first test name]
expected: |
  [what user should observe]
awaiting: user response

## Tests

### 1. [Test Name]
expected: [observable behavior]
result: [pending]

### 2. [Test Name]
expected: [observable behavior]
result: [pending]

...

**Coverage auto-passed entries (#1602):** for each `auto_passed[]` entry from `uat classify-coverage`, write a Tests entry pre-resolved as automated — these are NOT presented to the user:

```
### N. [coverage description]
expected: [coverage description]
result: pass
source: automated
coverage_id: [D-id]
```

The `source: automated` marker is additive — existing consumers that read only `result:` are unaffected.

## Summary

total: [N]
passed: 0
issues: 0
pending: [N]
skipped: 0
blocked: 0

## Gaps

[none yet]
```

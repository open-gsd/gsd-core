# Decimal Phase Calculation

Calculate the next decimal phase number for urgent insertions.

## Using gsd-tools

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
# Get next decimal phase after phase 6
gsd_run query phase.next-decimal 6 ${GSD_WS:+--ws=${GSD_WS##* }}
```

Output:
```json
{
  "found": true,
  "base_phase": "06",
  "next": "06.1",
  "existing": []
}
```

With existing decimals:
```json
{
  "found": true,
  "base_phase": "06",
  "next": "06.3",
  "existing": ["06.1", "06.2"]
}
```

## Extract Values

Set `AFTER_PHASE` to the phase to insert after, only if it matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, else stop.

```bash
: "${GSD_WS?}"
DECIMAL_PHASE=$(gsd_run query phase.next-decimal "${AFTER_PHASE}" ${GSD_WS:+--ws=${GSD_WS##* }} --pick next) || exit
BASE_PHASE=$(gsd_run query phase.next-decimal "${AFTER_PHASE}" ${GSD_WS:+--ws=${GSD_WS##* }} --pick base_phase) || exit
```

Or with --raw flag:
```bash
: "${GSD_WS?}"
DECIMAL_PHASE=$(gsd_run query phase.next-decimal "${AFTER_PHASE}" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
# Returns just: 06.1
```

## Examples

| Existing Phases | Next Phase |
|-----------------|------------|
| 06 only | 06.1 |
| 06, 06.1 | 06.2 |
| 06, 06.1, 06.2 | 06.3 |
| 06, 06.1, 06.3 (gap) | 06.4 |

## Directory Naming

Decimal phase directories use the full decimal number. Set `DESCRIPTION` to the new phase's description, single-quoted, each `'` written `'\''`:

```bash
: "${GSD_WS?}"
SLUG=$(gsd_run query generate-slug " $DESCRIPTION" --raw) || exit
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root) || exit
: "${PLANNING_ROOT:?}"
PHASE_DIR="${PLANNING_ROOT}/phases/${DECIMAL_PHASE}-${SLUG}"
mkdir -p "$PHASE_DIR"
```

Example: `.planning/phases/06.1-fix-critical-auth-bug/`

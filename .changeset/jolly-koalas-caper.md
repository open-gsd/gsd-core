---
type: Fixed
pr: 7002
---
**`state prune --keep-recent` takes a whole number >= 0** — `0` now keeps no recent phase instead of silently becoming 3, and a negative, fractional, non-numeric, empty, repeated or unsafe-integer value is refused as a usage error instead of being coerced (a negative value used to move the cutoff past the current phase and archive its entries). Leading zeros are allowed, the `--keep-recent=K` form is refused as an unknown flag, and the error echoes at most 64 UTF-16 code units of the refused value. The default of 3 is unchanged.

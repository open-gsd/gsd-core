---
type: Fixed
pr: 7763
---
**`validate` no longer reports false findings when `config.json` has one non-UTF-8 byte** — the planning snapshot used the strict writer reader, so a single latin1 byte nulled the whole config while the loader still applied it. The snapshot now keeps the parsed value the loader sees and reports the encoding problem separately through E005.

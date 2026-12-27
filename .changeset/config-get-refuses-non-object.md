---
type: Fixed
pr: 0
---
**`config-get <key>` refuses a `config.json` that is not a JSON object** — a file holding an array, string or other non-object value now fails with the same parse error as `config-get --all` and `config-set`, instead of answering the key from schema defaults as if it were not set. A read error now names the file path escaped, as the other config commands do. (#7766)

---
type: Fixed
pr: 0
---
**`roadmap upgrade` no longer replaces a `config.json` it could not read** — with a syntax error such as a trailing comma, `--apply` exited 0 and left a `config.json` holding only `phase_id_convention`, losing every setting; a file that cannot be read, does not parse or is not a JSON object (a leading BOM included) is now refused before anything changes, and a dry run fails on it too. `config-set`, `config-set-model-profile` and `capability set --gate` now refuse a `config.json` that holds an array, a string, a number or `null`, which they answered with success while losing the key, or with a TypeError.

---
type: Fixed
pr: 7078
---
**`gsd-tools --pick` prints an object, or an array of objects, as compact JSON** — it printed the literal `[object Object]` (or a comma list of it) at exit 0, so the caller got no usable value; scalars and arrays of scalars print as before. (#6712)

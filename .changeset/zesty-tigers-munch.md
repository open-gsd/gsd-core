---
type: Changed
pr: 7850
---
**Standardized `gsd-*` skill prose to ASD-STE100 Simplified Technical English and added CI STE lint** — rewrote all 73 command sources under `commands/gsd/` (and regenerated plugin and Pi skills) to ASD-STE100 Issue 9, added `scripts/lint-ste.cjs` (`npm run lint:ste`) to CI, and documented the STE requirement for all English Markdown and agent skill updates.

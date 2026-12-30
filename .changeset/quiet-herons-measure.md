---
type: Changed
pr: 0
---
**The STE lint now follows section 8 of ASD-STE100 Issue 9** — `npm run lint:ste` reads sentences across lines, counts words as the standard does, rejects semicolons, warns about procedural steps over 20 words, and exits 2 when it cannot read the base ref. (#7903)

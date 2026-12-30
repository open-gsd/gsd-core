---
type: Changed
pr: 7911
---
**The STE lint now follows section 8 of ASD-STE100 Issue 9**. `npm run lint:ste` reads sentences across lines and counts words as the standard does. It rejects semicolons and warns about procedural steps over 20 words. It exits 2 when it cannot read the base ref. (#7903)

---
type: Fixed
pr: 7513
---
**Notes you add to a review disposition ledger are no longer deleted** — recording dispositions rebuilt `<NN>-REVIEW-DISPOSITION.md` from the table rows alone, so any other text was lost without a message, and a row quoted in such a note could decide a finding. Text outside the generated part is now kept; a finding row below the legend is a note and is named on the console; a ledger that is not UTF-8, or a link at its path, is left as it is. (#7394)

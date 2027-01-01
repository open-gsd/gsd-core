---
type: Fixed
pr: 7986
---
**`gsd-tools refactor evaluate` analyzes the changed files of a project below its git root** — such a project got `refactor_file_unreadable` for each changed file. Git gave paths from the top of the checkout. The evaluation now reads paths from the project root and leaves out changes outside the project. (#7875)

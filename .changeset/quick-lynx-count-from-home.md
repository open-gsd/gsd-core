---
type: Fixed
pr: 7986
---
**`gsd-tools refactor evaluate` analyzes the changed files of a project in a subfolder of its git checkout** — such a project got `refactor_file_unreadable` for each changed file, because the paths started at the top of the checkout. The evaluation now reads the paths from the project root and leaves out changes outside the project. (#7875)

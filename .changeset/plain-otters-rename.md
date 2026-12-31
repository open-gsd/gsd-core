---
type: Fixed
pr: 8084
---
**GSD refuses names and settings that shell commands cannot carry** — some characters broke the workflow commands that used such a value. These are a backtick, a quotation mark, an apostrophe, a backslash, a line break and a dollar sign. GSD now stops for a phase folder name, a branch value or `project_code` that has one. It also stops for a base branch with a character that git does not permit in a branch name, such as a colon or a space. The message names the value. To correct the error, rename the folder or change the setting. The graph path and the MemPalace wing now go through shell variables. A workflow now stops when GSD gives no base branch. It does not use a different branch. A failed merge or checkout now stops the milestone merge. A conflict only in planning files does not stop it when `commit_docs` is `false` and the base has each of these files. GSD now pushes a branch as a full ref. A name that starts with `+` does not force a push. (#7976)

## 7.5 Reset-phase safety (only when `--reset-phase-numbers`)

From the caller: `phase_archive_path`, `phases_dir`. Write these values into each block that reads them.

If `--reset-phase-numbers` is active:

1. Set starting phase number to `1` for the upcoming roadmap.
2. If `phase_dir_count > 0`, archive the old phase directories before roadmapping so new `01-*` / `02-*` directories cannot collide with stale milestone directories.

If `phase_dir_count > 0` and `phase_archive_path` is available:

```bash
mkdir -p "${phase_archive_path}"
if [ ! -L "${phases_dir:?}" ]; then
  (shopt -s nullglob dotglob 2>/dev/null || setopt NULL_GLOB GLOB_DOTS
  for d in "${phases_dir}"/*/; do
    case "$d" in (*/.removing-*/|*/.removed-*/) continue ;; esac
    [ -L "${d%/}" ] || mv "${d%/}" "${phase_archive_path:?}/"
  done)
fi
```

Then verify `${phases_dir}` no longer contains old milestone directories before continuing.

If `phase_dir_count > 0` but `phase_archive_path` is missing:
- Stop and explain that reset numbering is unsafe without a completed milestone archive target.
- Tell the user to complete/archive the previous milestone first, then rerun `/gsd:new-milestone --reset-phase-numbers ${GSD_WS}`.

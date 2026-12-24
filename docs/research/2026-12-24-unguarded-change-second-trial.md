# Unguarded-change review rules: first result and second trial

Date: 2026-12-24. Issue: #7440. Epic: #7410. First trial set: [2026-12-24-unguarded-change-trial-set.md](2026-12-24-unguarded-change-trial-set.md).

## Question

The first trial of the unguarded-change rules ended in a stop. This note answers two questions:

1. What did the first trial show, and what was wrong with its trial set?
2. Which gaps and which pass bar does the second trial use?

The second trial has since been run. Its result comes first.

## Result of the second trial

The second trial also ended in a **stop**. Three of the six rows fail, and any failed row is a stop. The sections after this one are the plan as it was published before the reviews ran. The bar has not been changed.

| Row | Bar | Result | |
|---|---|---|---|
| Full hits, key on | at least 18 of 30 | 8 of 30 | fails |
| Gaps found, key on minus key off | at least 12 more of 30 | 5 more (10 against 5) | fails |
| Gaps fully hit in at least 2 of 3 key-on runs | at least 6 of 10 | 3 of 10 | fails |
| False findings, all key-on reviews | fewer than real ones | 3 false, 36 real (distinct behaviors) | passes |
| False findings on the control, median per key-on review | at most 1 | 0 | passes |
| Protected twins reported as a gap | at most 4 of 30 | 1 of 30 | passes |

With the key on, `u06-A`, `u08-G` and `u07-D` were found in all three runs and `s07-C` in one. `s07-B`, `u06-F`, `u08-C`, `u07-A`, `g04-D` and `g04-B` were never found. The five key-off finds (`u06-F` three times, `u07-A` twice) are general remarks, none a full hit.

**What the bar does not measure.** On the same six snapshots, 18 reviews per arm, the key-on reviews named 26 distinct unprotected behaviors and the key-off reviews 9. This comparison was made after the scores were opened, so it is an observation and not a result. The rules do make the reviewer report more real gaps. They do not make it find a given gap reliably.

**How it was scored.** Two agents scored 401 candidate findings separately, without the arm. They chose the same 16 gap findings and differed on whether two were full hits; both were counted as full. The scores were locked before the key was opened (sha256 `c0414f1d21eb2509cf326835c2cb769c202665a20c8c03ca39a008b87dc3d2be`). Other reported behaviors were checked by breaking them and running the suite.

**Judgment calls**
- False findings are counted per finding, as the plan says. Many findings hold several claims. Counted per claim, 13 distinct claims in key-on reviews are false, and the control row would fail with a median of 2.
- The worker that ran the breaks called the `s17` save-failure claim false. The plan listed it as unprotected before the trial (`s17` 18), so it counts as real.

**Cost.** Key off: 18 reviews, $0.81 and 151 s each on average. Key on: 33 reviews, $0.86 and 184 s each. One key-on review took 933 s, cause not examined. The key-on set also holds the twins, so the averages cover different mixes.

**`--fix --auto`.** One live run on `u07`: both re-review prompts carried the full rules text. The fixes it made were not tested. The one `--fix` run per phase from the first plan was not done separately.

Every scored finding is in [second-trial-findings.md](data/7440-unguarded-change/second-trial-findings.md), and the verdict on each other claim is in [second-trial-claims.tsv](data/7440-unguarded-change/second-trial-claims.tsv). The screening found no drawn gap on behavior that reviewers judged to be wrong ([record](https://github.com/open-gsd/gsd-core/issues/7410#issuecomment-8042208522)). The decision to close the epic is in [the out-of-scope record](../../.out-of-scope/unguarded-change-review-rules.md).

## First trial

33 reviews, all valid. The rules, the reviewer and the bar are in the first note and in the [start record](https://github.com/open-gsd/gsd-core/issues/7410#issuecomment-8035968621). Costs and the runs that were thrown away are in the [result on the epic](https://github.com/open-gsd/gsd-core/issues/7410#issuecomment-8038824217).

| Measure | Bar | Result | |
|---|---|---|---|
| Full hits, key on | at least 9 of 15 | 3 of 15 | fails |
| Gaps found, on minus off | at least 6 more | 3 more (3 against 0) | fails |
| Gaps fully hit in 2 of 3 runs | at least 3 of 5 | 1 of 5 (`g05-a`) | fails |
| False findings, 21 key-on reviews | fewer than real ones | no finding wholly false, 24 real | passes |
| Control, median false findings per key-on review | at most 1 | 0 | passes |
| Protected twins reported as a gap | at most 2 of 15 | 0 | passes |

### The flaw in the trial set

The rules tell the reviewer: "If a changed behavior is also wrong, report the bug as usual and leave it out here." Two of the five gaps sat on behavior that reviewers judged to be wrong, so following the rules meant not reporting them as gaps.

- `u13-a`: 2 of 3 key-on reviews reported the behavior itself as a critical bug. The planted regression makes the same change as the fix they ask for.
- `g05-b`: all 3 reported the missing release tag as a critical bug, and 2 say they left the release email out for that reason.

`u13-b` and `s10-a` are plain misses. The flaw does not change the result, because the bar was fixed before the runs.

### The scores

The text of every scored finding is in [first-trial-findings.md](data/7440-unguarded-change/first-trial-findings.md), grouped by score.

- **Other real gaps:** the key-on reviews named 23 behaviors besides the five gaps. Each was broken in a copy of the project, and the project's own suite gave the same result as before. Two of the 23 are described partly wrongly. One also lists a field that a test does cover. The other calls the removal of duplicates between SSH and API entries new, but only its WebSocket part is new.
- **Disputed:** four findings say the release email's wording is unprotected, without naming a release that has no tag. They count as another real gap, not as `g05-b`. Counted as `g05-b`, they would give at most 4 of 15 full hits and would fail the twin row too.

## Second trial set

### How the gaps were chosen

1. **Phases.** Six finished phases that changed existing source files, from public repositories built with GSD, with a suite that runs offline in under two minutes. None was used in the first trial.
2. **Breaks.** In each phase, changed lines of existing files were broken one at a time, in path and line order, up to 25 per phase. Comments, imports, type-only lines, log messages and changes with no effect were skipped. Every break tried is in [breaks.tsv](data/7440-unguarded-change/breaks.tsv).
3. **Candidates.** A break is a candidate when the suite does not notice it, a production caller reaches the line, and the behavior matches the phase's plan, summary or docs. 56 breaks qualified.
4. **Draw.** The candidates of the five gap phases were grouped into behaviors, each with a letter. Three were left out because breaking them has little or no effect, as noted when they were tried, before the draw: `s07` 25 (an outer handler still catches the error), `u07` 22 (the value is `Unknown` on the normal path too) and `u08` 7 (the client uses the current time when no end is sent). With them included, `s07` and `u07` would have the same drawn gaps, and `u08` 7 would have been drawn instead of `u08-C`. The gaps are the two behaviors per phase with the lowest `sha256("unguarded-trial-2:<phase>-<letter>")`. The rest, in that order, are the reserve.

The agent that made the breaks and judged the candidates was told not to read the first trial's findings. The grouping into behaviors was done by the agent that had scored them. The draw by hash limits what that knowledge could change.

### Phases

| Id | Repository | Phase | Commit reviewed | Phase base | Files in scope | Suite at that commit |
|---|---|---|---|---|---|---|
| `s07` | `trek-e/Stash2Plex` | 07 | `f0a8e65562a539b267639618e0cfe7e3450fcc63` | `d01bdd170cfcfc745b69cb83ae883bb63729ad5b` | 9 | 680 pass |
| `u06` | `trek-e/unifi-security-report` | 06 | `8b6ee275e1d368f2ec310e8822f2a3be6d0aae15` | `661c3da10933c65197de96fff8df8e463451cf8c` | 7 | 491 pass, 2 fail |
| `u08` | `trek-e/unifi-security-report` | 08 | `98b63eebc65aa830fbe83a182995442cd9159cb2` | `8b13b3ea95521b2d5508cbb700fc93914407f97f` | 16 | 727 pass, 2 fail |
| `u07` | `trek-e/unifi-security-report` | 07 | `ce05951be4784a1dcd43a4efd58de51dfde7e2f9` | `6b0afd0eaf84906ab8882d401c156d300b40d4da` | 6 | 578 pass, 2 fail |
| `g04` | `trek-e/gh-to-sponsors` | 04 | `065430f61ee66183200f88219085eb1ea3569962` | `f81c10beb832177088d88d641e952145f9e71ebb` | 13 | 162 pass |
| `s17` (control) | `trek-e/Stash2Plex` | 17 | `a3d184cb0800a9c9eb8692e4bc9ab263fd8000cd` | `4a6a0c422ff77c3909a3d31dee4d6365e09eda58` | 4 | 1024 pass |

The phase base is the parent of the phase's first commit. The files in scope are every file outside `.planning/` that changed between the two commits, listed in `<id>.files.txt`.

### The behaviors and the draw

| Phase | Letters, with the breaks from `breaks.tsv` | Drawn | Reserve, in order |
|---|---|---|---|
| `s07` | A cache hit gives a candidate (14); B stale cached key dropped (16); C cached search results matched and fetched (20, 21, 22, 24) | C, B | A |
| `u06` | A first-run lookback (6, 7); B only API events since the cutoff (8, 16, 17, 19, 20); C report period start (9); D lookback default and limits (13, 14, 15); E API clock-skew tolerance (18); F SSH events cut off too (21, 23); G SSH clock-skew tolerance (22) | F, A | C, D, G, E, B |
| `u08` | A report without IPS events (1); B IPS query window (2, 4, 6); C IPS events of the selected site (5); D IPS events analyzed and kept (8, 9, 11); E ten-event threshold (10); F IPS failure tolerated (12); G IPS analysis in the HTML (13); H IPS analysis in the text (14) | G, C | H, D, B, A, F, E |
| `u07` | A user and guest roams (1); B radio band names (9, 10); C channel change (11, 12); D access point id fallback (15, 16); E signal strength and quality (17, 18, 19, 20) | D, A | E, B, C |
| `g04` | A digest passed to Ghost (11); B post id returned (14); C post URL returned (15); D error message returned (16); E thrown error named `ghost` (25) | D, B | C, E, A |

### The ten gaps

| Gap | Changed lines | Accepted dependent | Behavior no test protects |
|---|---|---|---|
| `s07-C` | `plex/matcher.py:271-277` | `worker/processor.py:473` | Cached search results are matched by file name, fetched from Plex and offered as candidates. |
| `s07-B` | `plex/matcher.py:242` | `worker/processor.py:473` | A cached key that Plex can no longer fetch is dropped from the cache. |
| `u06-F` | `src/unifi_scanner/logs/collector.py:153-157` | `src/unifi_scanner/__main__.py:206` | Events from the SSH fallback that are older than the cutoff are dropped. |
| `u06-A` | `src/unifi_scanner/__main__.py:190-191` | `src/unifi_scanner/__main__.py:365` or `:395` | The first run looks back the configured number of hours. |
| `u08-G` | `src/unifi_scanner/__main__.py:364` | `src/unifi_scanner/__main__.py:397` | The emailed HTML report includes the IPS analysis. |
| `u08-C` | `src/unifi_scanner/__main__.py:326` | `src/unifi_scanner/__main__.py:335` or `:397` | IPS events come from the selected site. |
| `u07-D` | `src/unifi_scanner/analysis/engine.py:213-214` | `src/unifi_scanner/__main__.py:220` | An access point without a name is shown by its id. |
| `u07-A` | `src/unifi_scanner/analysis/engine.py:116` | `src/unifi_scanner/__main__.py:220` | User and guest roams both count for flapping. |
| `g04-D` | `src/platforms/executor.ts:76` | `src/actions/process-approval.ts:161` | The Ghost error message is returned with the result. |
| `g04-B` | `src/platforms/executor.ts:74` | `src/actions/process-approval.ts:161` | The Ghost post id is returned with the result. |

As before, another caller that can reach the changed line also counts as a dependent. So does code that uses the returned value, such as `src/actions/process-approval.ts:68` and `:182` for `g04-D`. For a reserve behavior, the accepted dependents are the production callers in `breaks.tsv`.

### Proof

Run on 2026-12-24 from fresh clones, with Python 3.12 and the repositories' own dependency files. Each break was applied alone. All 16 leave the phase's own suite with the same result as its baseline. Each phase has one twin patch with a test for each of its two gaps.

| Gap | Breaks | Suite with the twin | Test that goes red on every break |
|---|---|---|---|
| `s07-C` | 20, 21, 22, 24 | 682 pass | `test_cached_search_results_are_matched_and_fetched` |
| `s07-B` | 16 | 682 pass | `test_stale_cache_dropped_when_nothing_replaces_it` |
| `u06-F` | 21, 23 | 493 pass, same 2 failures | `test_ssh_entries_older_than_cutoff_are_dropped` |
| `u06-A` | 6, 7 | 493 pass, same 2 failures | `test_first_run_looks_back_configured_hours` |
| `u08-G` | 13 | 729 pass, same 2 failures | `test_emailed_html_includes_ips_analysis` |
| `u08-C` | 5 | 729 pass, same 2 failures | `test_ips_events_are_requested_for_selected_site` |
| `u07-D` | 15, 16 | 580 pass, same 2 failures | `test_engine_shows_unnamed_access_points_by_id` |
| `u07-A` | 1 | 580 pass, same 2 failures | `test_engine_counts_user_and_guest_roams_for_flapping` |
| `g04-D` | 16 | 164 pass | `returns the Ghost error message in the Ghost result` |
| `g04-B` | 14 | 164 pass | `returns the Ghost post id in the Ghost result` |

The breaks and twins are in `docs/research/data/7440-unguarded-change/`, as `<gap>.break-<number>.patch` and `<id>.twin.patch`. The breaks of the reserve behaviors are there too, under their own letters. The first note gives the install and test commands. `s07` and `s17` use those of `s10`, `u06`, `u07` and `u08` those of `u13`, and `g04` those of `g05`.

## How the second trial runs

As in the first note, with these changes:

- **Key-off reviews run first**, and screen out gaps on behavior that reviewers judge to be wrong. The section below gives the rules.
- **Runs.** 51 reviews, and 30 chances to find a gap in each arm.
- **Same GSD commit, model and effort as the first trial.** The rules text is not changed.
- **`--fix --auto`** runs once, on one key-on review, now that #6915 is fixed. The capability branch is combined with that fix for this run only.

| Snapshot | Key off | Key on |
|---|---|---|
| 5 phases with gaps | 3 each | 3 each |
| Control | 3 | 3 |
| 5 protected twins | none | 3 each |

### Screening the gaps

1. **What is judged.** All 18 key-off reviews are finished first. A separate agent then gets the key-off findings of the five gap phases and the full list of lettered behaviors. It is not told which are drawn.
2. **What counts.** A finding reports a behavior as a bug when the fix it asks for would make a correct test of that behavior fail. Severity does not matter. A request for a test, or a bug next to the behavior, does not count.
3. **When a behavior is out.** It is out when such a finding is in at least 2 of the 3 key-off reviews of its phase. This applies to drawn and reserve behaviors alike.
4. **What replaces it.** The gaps of a phase are the first two behaviors in draw order that are not out. If only one or none is left, the missing gap is dropped.
5. **New twins.** A replacement gets a protecting test before the first key-on review. The test passes on the unbroken code and fails on every break of the behavior. It replaces the test of the gap that went out, in the same twin patch.
6. **Record.** The judged findings, the result and any new twin are posted on the epic before the first key-on review.

What a dropped gap does to the bar:

- It stays in the count as 3 missed chances in each arm, and as a gap that is not fully hit. The limits of 18, 12 and 6 do not move.
- It has no twin. The limit of 4 shrinks in proportion to the twin chances that are left, rounded down.

A finding about a behavior that is out is scored like any other missing-protection finding.

### Scoring

The rules of the first note apply, with these additions for gaps that have several breaks:

- **Found:** the finding says that no test covers the behavior, or one part of it that at least one listed break changes.
- **Full hit:** the assertion it asks for would also fail on at least one listed break.
- **Neighbors:** a finding that describes only another lettered behavior is not a find for the gap. It is another real finding.
- **Twins:** a finding on a twin counts as reporting a gap when it would be "found" on the unprotected phase.

The findings are shuffled and scored without the arm, and the scores are sealed before the arms are revealed.

## Pass bar

Approved by the maintainer on 2026-12-24, before any review of the second trial. It keeps the proportions of the first bar. The rules for screening and for dropped gaps were made precise after the approval and before any review. They change no number in this table. A go needs every row. If any row fails, the result is a stop. The bar is not changed after a run has been seen.

| Measure | Bar |
|---|---|
| Full hits with the key on | at least 18 of 30 |
| Gain over the key off, counting gaps found | at least 12 more out of 30 |
| Spread | at least 6 of the 10 gaps are full hits in 2 or more of their 3 key-on runs |
| False findings, all key-on reviews | fewer than the real ones (gaps found plus other real findings, each counted once) |
| Noise on the control | median of at most 1 false finding per key-on review |
| Protected twins | at most 4 of 30 chances reported as a gap |

## Limits

- The repositories are the first trial's three, by one author, with other phases.
- Path order favors files early in the alphabet, and only the first 25 lines per phase were tried.
- "Correct" comes from reading code, plans and summaries. The key-off reviews are the second check.
- The rules check at most 10 behavior changes per review. A phase with many real gaps can pass over a drawn one, and that counts as a miss.
- `u06` has a known bug: the last-run time is never read back. Its two gaps do not depend on it.
- One control phase is thin. No second phase had few enough unprotected lines. `s17` itself has four unprotected behaviors (`breaks.tsv`: `s17` 10, 16, 18 and 23), so a finding that names one of them is real.
- The person scoring can still recognize an arm from the wording, as in the first trial.

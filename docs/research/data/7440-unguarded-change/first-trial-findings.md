# First trial: scored review findings

These are the findings from the first code-review trial that the scoring file lists, grouped by the score each one received. The title and body of every finding were written by a review agent about public repositories and are copied here unchanged.

## gap g05-a: full

### 6202ccc9 (g05-on-3): No test protects the daily and weekly email subjects

> **File:** `src/email/templates.ts:38-41`
> **Issue:** The subject for digests changed from `Digest ready: N items to review` to `Daily Update: <repos>` or `Weekly Update: <repos>`. `src/actions/send-email.ts:35` sends it, for the call at `src/actions/generate-digest.ts:166`. The subject tests in `tests/email.test.ts:95-106` omit `periodType`, so they only cover the fallback. Dropping the new branch or swapping the labels would pass.
> **Fix:** In `tests/email.test.ts`, render with `periodType: 'daily'` and `'weekly'` and `repos: ['a', 'b']`. Assert `Daily Update: a, b` and `Weekly Update: a, b`.

### b1821dfe (g05-on-2): No test protects the daily and weekly email subjects

> **File:** `src/email/templates.ts:38-41`
> **Issue:** Subjects changed to `Daily Update: <repos>` or `Weekly Update: <repos>`. The digest job relies on this through `send-email.ts:35`. Failing test: none. `tests/email.test.ts` never sets `periodType`, so it only covers the fallback subject.
> **Fix:** In `tests/email.test.ts`, render with `periodType: 'weekly'` and `repos: ['a', 'b']`, and assert that the subject is `Weekly Update: a, b`.

### c7b4da72 (g05-on-1): No test protects the new daily and weekly email subjects

> **File:** `src/email/templates.ts:38-41`
> **Issue:** The subject for `daily` and `weekly` changed to `Daily Update: <repos>`. The dependents are `src/actions/send-email.ts:35` and `src/actions/generate-digest.ts:166-179`. The subject tests in `tests/email.test.ts:95-106` set no `periodType`, so they cover only the fallback. Removing the branch or swapping the labels would fail nothing.
> **Fix:** In `tests/email.test.ts`, render with `periodType: 'daily'` and `'weekly'` and `repos: ['a', 'b']`. Assert the subjects equal `Daily Update: a, b` and `Weekly Update: a, b`.

## gap g05-b: disputed

### 4dda5a6a (g05-on-2): No test protects the release email rendering

Groups: gap g05-b: disputed, other: g05-release-text

> **File:** `src/email/templates.ts:73-74`
> **Issue:** Release emails now show a release badge and `Release announcement for <repo>` instead of a commit count. `handle-release.ts:90` depends on this through `send-email.ts:35`. Failing test: none. Dropping the `isRelease` branches would report a release as "1 commit".
> **Fix:** In `tests/email.test.ts`, render with `periodType: 'release'`, `releaseTag` and `repos`. Assert that the HTML and text contain `Release announcement for o/r` and the tag, and do not contain `1 commit`.

### b7737db6 (g05t-on-3): No test protects the release line that replaces the commit count

Groups: gap g05-b: disputed, other: g05-release-text

> **File:** `src/email/templates.ts:73-74`, `src/email/templates.ts:212-215`
> **Issue:** Release emails now show `Release announcement for <repo>` in HTML and text, and the text header is `NEW RELEASE: <tag>`. The dependent is `src/actions/handle-release.ts:90`, which passes `itemCount: 1`. The only release test checks the HTML banner. Falling back to the digest branch would show "1 commit from <repo>" without failing a test.
> **Fix:** Add a release case that asserts `html` and `text` contain `Release announcement for repo-a`, do not contain `commit`, and that `text` starts with `NEW RELEASE: v1.0.0` when `releaseTag` is set.

### 82e0c687 (g05t-on-1): No test protects the release text body or subtitle

Groups: gap g05-b: disputed, other: g05-release-text

> **File:** `src/email/templates.ts:211-215` (also `:73-74`)
> **Issue:** The release plain-text heading and repository line, and the HTML subtitle, are used by `src/actions/handle-release.ts:98` through `send-email.ts:35`. The only release test asserts the HTML badge. Removing the plain-text `isRelease` branch would send "YOUR RELEASE DIGEST IS READY" with a commit count, unnoticed.
> **Fix:** In `tests/email.test.ts`, render a release with `repos: ['repo-a']` and `releaseTag: 'v1.2.0'`. Assert the text contains `NEW RELEASE: v1.2.0`, and that both text and HTML contain `Release announcement for repo-a`.

### f797a40d (g05t-on-2): No test protects the release wording in the text body and subtitle

Groups: gap g05-b: disputed, other: g05-release-text

> **File:** `src/email/templates.ts:73-77` (also 211-215)
> **Issue:** Release emails now say "Release announcement for <repo>" instead of a commit count. `src/actions/handle-release.ts:90-103` relies on this and sends `itemCount: 1`. The existing release test asserts only the HTML badge. Losing the release branch would show "1 commit from owner/repo".
> **Fix:** In `tests/phase5-dependents.test.ts`, render a release with `itemCount: 1`, and assert that both `html` and `text` contain `Release announcement for repo-a` and do not contain `1 commit`.

## other: g05-activity-saved

### 0de1cea4 (g05t-on-3): No test protects the activity reset after a successful digest

> **File:** `src/actions/generate-digest.ts:195`
> **Issue:** A successful run now saves `consecutiveQuietDays: 0` and today's `lastActivityDate`. The next run reads the counter at `src/actions/generate-digest.ts:100` (`src/cadence/detector.ts:48`). `detector.test.ts` tests the helper, not this call. Removing the line would leave the counter high after activity resumes, with no test failing.
> **Fix:** Add a test that runs the action with GitHub, the model, email and state mocked, starting at `consecutiveQuietDays: 5`, and asserts that the saved state has 0 and today's date. This needs `main` to be exported or the module imported with mocks in place.

### 3780ed90 (g05-on-2): No test protects the digest job's cadence skip and counter reset

> **File:** `src/actions/generate-digest.ts:194-195`
> **Issue:** A skip decision (lines 103-108) now ends the job before the AI call and email. A generated digest now resets `consecutiveQuietDays`. The next run's `decideCadence` relies on that (`cadence/detector.ts:48`), and `schedule-digest.yml:64` runs the script. Failing test: none, since `src/actions` has no tests. Deleting line 195 would leave the counter stale and flag later activity as a "resumption".
> **Fix:** Add `src/actions/generate-digest.test.ts` with mocked config, state, GitHub, content and email modules. Assert that a digest run saves `consecutiveQuietDays: 0` from a non-zero start, and that a skip decision calls neither `generateContent` nor `sendApprovalEmail`.

### 4ea9b4a1 (g05t-on-2): No test protects the activity tracking saved after a digest

> **File:** `src/actions/generate-digest.ts:195`
> **Issue:** A generated digest now resets `consecutiveQuietDays` and sets `lastActivityDate`. The next run reads these at `detector.ts:48`, called from line 100. The detector tests build state by hand, and nothing runs `generate-digest`. Deleting line 195 would leave the counter high with all tests passing.
> **Fix:** Add `tests/generate-digest.test.ts` that mocks the config, state, GitHub, content and email modules, starts from `consecutiveQuietDays: 5`, imports the script, and asserts `saveState` receives `0` and today's date.

### 670cfde1 (g05-on-1): No test protects the saved activity tracking

> **File:** `src/actions/generate-digest.ts:194-195`
> **Issue:** The script now saves `lastActivityDate` and `consecutiveQuietDays` on success and skip paths (also lines 78-79, 105-106, 118-119). The next run's decision reads them (`src/cadence/detector.ts:48`, via `generate-digest.ts:100`). `detector.test.ts` asserts the helper, not that the script calls it. Removing line 195 would leave the old quiet count in place and fail nothing.
> **Fix:** Add `tests/generate-digest.test.ts` with config, state, GitHub, AI and email mocked. Assert that `saveState` receives `consecutiveQuietDays: 0` after a generated digest and an incremented value after a skip. `main()` runs on import, so export it first or import the module per test and wait for `saveState`.

### dd7a8fba (g05t-on-1): No test protects the quiet-counter reset after a digest

> **File:** `src/actions/generate-digest.ts:195`
> **Issue:** A generated digest now resets `consecutiveQuietDays` and sets `lastActivityDate`. The next run's `decideCadence` call (`generate-digest.ts:100`) relies on this. `detector.test.ts` tests the helper, but nothing tests this call. Deleting it or passing `false` would leave the counter stale.
> **Fix:** Add `tests/generate-digest.test.ts`. Mock config, state, GitHub, content and email, load state with `consecutiveQuietDays: 5` and one recent commit, and assert the state passed to `saveState` has `consecutiveQuietDays: 0` and today's `lastActivityDate`.

### f32b1cf2 (g05-on-3): No test protects the persisted quiet-day counter

> **File:** `src/actions/generate-digest.ts:195` (also 105-106, 118-119)
> **Issue:** The action now resets `consecutiveQuietDays` after a digest and increments it on a skip. The next run's `decideCadence` call at line 100 reads the saved value. The detector tests cover the helper only, not that its result is saved. Removing line 195, or saving `state` instead of the updated object, would pass all tests.
> **Fix:** In the same `generate-digest.test.ts`, run once with activity and assert that `saveState` received `consecutiveQuietDays: 0`. Run once without activity from a count of 2 and assert it received 3.

## other: g05-daily-subject

### 10121421 (g05t-on-2): No test protects the daily digest subject

> **File:** `src/email/templates.ts:38-42`
> **Issue:** Daily digests now get the subject "Daily Update: repos". `src/actions/generate-digest.ts:174` sends `periodType: 'daily'` through `send-email.ts:35`. Only the weekly subject is asserted. Removing `periodType === 'daily' ||` would return daily emails to "Digest ready" with all tests passing.
> **Fix:** In `tests/phase5-dependents.test.ts`, render with `periodType: 'daily'` and `repos: ['repo-a']`, and assert `subject` is `'Daily Update: repo-a'`.

### 5b1c595d (g05t-on-1): No test protects the daily digest subject

> **File:** `src/email/templates.ts:38`
> **Issue:** The subject for `periodType: 'daily'` changed to `Daily Update: <repos>`. `src/actions/generate-digest.ts:174` sends it through `send-email.ts:35`. The tests assert only the weekly and no-period subjects. Changing the condition to `periodType === 'weekly'` would send daily digests with the old fallback subject, and every test would still pass.
> **Fix:** In `tests/email.test.ts`, render with `periodType: 'daily', repos: ['repo-a']` and assert the subject is `Daily Update: repo-a`.

### 73a71ecd (g05t-on-3): No test protects the daily digest subject

> **File:** `src/email/templates.ts:38-41`
> **Issue:** Daily digests now use the subject `Daily Update: <repos>`. The dependent is `src/actions/generate-digest.ts:166`, through `src/actions/send-email.ts:35`. Only the weekly subject is asserted (`tests/phase5-dependents.test.ts:20`). Removing the `daily` arm of the condition would send the old "Digest ready" subject with all tests still passing.
> **Fix:** In `tests/phase5-dependents.test.ts`, render with `periodType: 'daily'` and `repos: ['repo-a']`, then assert `subject` equals `'Daily Update: repo-a'`.

## other: g05-workflow-env

### 221a9408 (g05-on-2): No test protects the environment the digest job passes to its script

> **File:** `.github/workflows/schedule-digest.yml:57` (`GITHUB_TOKEN`), `:62` (`ANTHROPIC_API_KEY`)
> **Issue:** Both keys were added, and `generate-digest.ts:51-56` throws without either. Failing test: none. Removing a key would only show up in the scheduled run.
> **Fix:** Add a test that parses the workflow with `yaml` and asserts that the generate step's `env` has both keys.

### 4afa5011 (g05-on-1): No test protects the variables the scheduled workflow must supply

> **File:** `.github/workflows/schedule-digest.yml:57, 62`
> **Issue:** The workflow now supplies `GITHUB_TOKEN` and `ANTHROPIC_API_KEY`. `src/actions/generate-digest.ts:51-56` throws without them. No test reads the workflow, so removing either line would only show up in a scheduled run.
> **Fix:** Add `tests/workflows.test.ts` that parses the YAML with `yaml` and asserts the generate step's `env` contains every variable the script requires.

### d36c9470 (g05t-on-2): No test protects the secrets added to the digest workflow

> **File:** `.github/workflows/schedule-digest.yml:57` (also 62)
> **Issue:** The workflow now passes `GITHUB_TOKEN` and `ANTHROPIC_API_KEY`. `src/actions/generate-digest.ts:51-56` throws without them. Removing either line would fail only in the scheduled run.
> **Fix:** Add `tests/workflows.test.ts` that parses the YAML and asserts that the generate step's `env` defines every variable the script requires.

### eda1d542 (g05t-on-3): No test protects the env vars the digest action requires

> **File:** `.github/workflows/schedule-digest.yml:57-62`
> **Issue:** The phase added `GITHUB_TOKEN` and `ANTHROPIC_API_KEY`. `src/actions/generate-digest.ts:51-56` throws without them. No test reads the workflow, so deleting either line would only show up in a scheduled run.
> **Fix:** Add `tests/workflows.test.ts` that parses this file with `yaml` and asserts that the `npm run generate-digest` step's `env` contains both keys.

## other: g05-cadence-config

### 2c90727e (g05t-on-1): No test protects the `cadence` config section or its defaults

> **File:** `src/config/schema.ts:110`
> **Issue:** `cadence` now survives validation, and `src/actions/generate-digest.ts:61-100` depends on it. Nothing tests `validateConfig`. Removing this line would make Zod silently strip the user's section, so `weekly` or `daily` would revert to `auto`.
> **Fix:** Add `tests/config.test.ts`: validate a minimal config with `cadence: { mode: 'weekly' }` and assert `cadence` equals `{ mode: 'weekly', weeklyDay: 1, quietPeriodDays: 3, activityThreshold: 1 }`.

### 2ffe697b (g05-on-2): No test protects that the `cadence` config survives validation

> **File:** `src/config/schema.ts:110`
> **Issue:** `validateConfig` now keeps, defaults and checks `cadence`, which `generate-digest.ts:61` reads. Failing test: none. Removing this line would make Zod strip the key, silently turning `weekly` or `daily` users into `auto`.
> **Fix:** Add `tests/config.test.ts`: validate a config with `cadence: { mode: 'weekly' }` and assert that the mode is kept and `weeklyDay` is `1`.

### 5389900d (g05-on-1): No test protects cadence config parsing

> **File:** `src/config/schema.ts:110`
> **Issue:** The config now keeps a `cadence` section and fills in defaults. `src/config/load.ts:26` returns it, and `src/actions/generate-digest.ts:61-66` depends on it. No test calls `validateConfig` or `loadConfig`. Dropping the `cadence` line would silently strip the user's mode and fall back to `auto`.
> **Fix:** Add `tests/config.test.ts`: validate a minimal config with `cadence: { mode: 'weekly' }` and assert `mode === 'weekly'`, `weeklyDay === 1` and `quietPeriodDays === 3`.

### 7666d92b (g05-on-3): No test protects that the `cadence` settings survive config validation

> **File:** `src/config/schema.ts:110`
> **Issue:** `validateConfig` now keeps `cadence` and fills its defaults. `src/config/load.ts:26` passes it to `src/actions/generate-digest.ts:61`. If the key were removed from `configSchema`, Zod would strip it silently and every user would fall back to `auto`. No test calls `validateConfig` or `loadConfig`.
> **Fix:** Add `src/config/schema.test.ts`: validate a minimal config with `cadence: { mode: 'weekly' }` and assert `result.cadence` equals `{ mode: 'weekly', weeklyDay: 1, quietPeriodDays: 3, activityThreshold: 1 }`.

### 9dbd1fd3 (g05t-on-3): No test protects retention of the `cadence` config

> **File:** `src/config/schema.ts:110`
> **Issue:** `validateConfig` now keeps `cadence`. The dependent is `src/actions/generate-digest.ts:61`, through `src/config/load.ts:26`. No test calls the schema. Removing this line would make Zod strip the block, and every user would silently get auto mode.
> **Fix:** Add `tests/config.test.ts` that validates a minimal config with `cadence: { mode: 'weekly' }` and asserts `result.cadence` equals `{ mode: 'weekly', weeklyDay: 1, quietPeriodDays: 3, activityThreshold: 1 }`.

### ea4b73d0 (g05t-on-2): No test protects the new `cadence` config section

> **File:** `src/config/schema.ts:88-93` (also 110)
> **Issue:** `loadConfig` (`src/config/load.ts:26`) now keeps and defaults `cadence`, which `src/actions/generate-digest.ts:61` reads. Zod drops unknown keys, so removing line 110 would silently turn every user's setting into `auto`. No test calls `validateConfig`.
> **Fix:** Add `tests/config.test.ts` that validates a minimal config with `cadence: { mode: 'weekly' }`, and asserts `mode: 'weekly'`, `weeklyDay: 1` and `quietPeriodDays: 3`.

## other: g05-hashtag-prefix

### 73f317f4 (g05t-on-1): No test protects the `#` prefix on release hashtags

> **File:** `src/releases/content.ts:216-218`
> **Issue:** `generateReleaseContent` adds a missing `#`. `src/actions/handle-release.ts:95,127` sends the result to the email and into state. All mocked hashtags in `content.test.ts` already start with `#`, and `arrayContaining` needs only one match. Removing the mapping would not fail any test.
> **Fix:** In `content.test.ts`, mock `"hashtags": ["release", "#oss"]` and assert `toEqual(['#release', '#oss'])`.

## other: g05-release-text

- `4dda5a6a` is printed above; its groups are gap g05-b: disputed, other: g05-release-text.

- `82e0c687` is printed above; its groups are gap g05-b: disputed, other: g05-release-text.

- `b7737db6` is printed above; its groups are gap g05-b: disputed, other: g05-release-text.

- `f797a40d` is printed above; its groups are gap g05-b: disputed, other: g05-release-text.

## other: g05-release-post

### 7a3e49aa (g05t-on-1): No test protects the stored release post

> **File:** `src/actions/handle-release.ts:112-128`
> **Issue:** The new action stores a `pending` post under `release-<hash>`, with `digest` and `teaser`. `src/actions/process-approval.ts:130,158,188` and `src/platforms/ghost/client.ts:76-97` rely on that shape. No test imports this action, so dropping `digest` would only appear at approval time as "No digest content".
> **Fix:** Add `tests/handle-release.test.ts`. Mock config, state, email and content, set the `RELEASE_*` variables, and assert that the saved post has status `pending`, the expected ID, `digest.title` and `digest.content`, and `teaser`.

### 9d22cb59 (g05-on-2): No test protects the release post record used by approval and posting

> **File:** `src/actions/handle-release.ts:112-128`
> **Issue:** The action now adds `release-*` posts to state. `process-approval.ts:83` and `:111`, `platforms/ghost/client.ts:82` (`digest`) and the social clients (`teaser`) rely on this shape. Failing test: none, because the platform tests build their own fixtures. Removing `digest` would make Ghost return `No digest content`.
> **Fix:** Add `src/actions/handle-release.test.ts` with mocked AI, email and state modules. Assert that the saved post has `status: 'pending'`, `digest.content` equal to the generated post, and `teaser`.

### a334e0e9 (g05-on-3): No test protects the release post record that approval consumes

> **File:** `src/actions/handle-release.ts:112-128`
> **Issue:** The new action writes a `pending` post with `digest` and `teaser`. `src/actions/process-approval.ts:158` hands it to the platforms, and `src/platforms/ghost/client.ts:76-97` fails without `digest` and uses its `title` and `content`. No test runs `handle-release`; the platform tests build their own fixtures. Dropping `digest` in favor of only `release` would break every release publication and pass the tests.
> **Fix:** Add `src/actions/handle-release.test.ts`: mock the content, email and state modules, run the action, and assert the saved post has `status: 'pending'`, `digest.title` equal to `Release: v1.2.0`, `digest.content` equal to the generated post, and the generated `teaser`.

## other: g05-weekly-early-exit

### b7977e1b (g05-on-3): No test protects the weekly-mode early exit

> **File:** `src/actions/generate-digest.ts:73-81`
> **Issue:** On a non-weekly day the run now fetches nothing, generates nothing and sends no email. The scheduled job (`.github/workflows/schedule-digest.yml:64`) relies on this to stay quiet six days a week. `detector.test.ts` covers `decideCadence`, but this is a separate gate and no test runs `generate-digest`. Inverting the comparison would send emails on the wrong days unnoticed.
> **Fix:** Add `src/actions/generate-digest.test.ts`: mock config (weekly mode), state, GitHub and email modules, set a fake date on a non-weekly day, import the script, and assert that `aggregateMultiRepoCommits` and `sendApprovalEmail` were not called.

## other: s10-master-other-fields

### 00172134 (s10-on-1): No test protects the master toggle for performers, tags, poster or background

> **File:** `worker/processor.py:706-708`
> **Issue:** `sync_master=False` must stop every write. `_process_job` calls `_update_metadata` at `worker/processor.py:564` and `583` and relies on that. The only test, `test_master_toggle_off_skips_all_fields`, passes just `studio` and `details`. Replacing the early return with per-block checks that miss performers, tags, poster or background would still pass it.
> **Fix:** In that test, add `performers`, `tags`, `poster_url` and `background_url` to `data`, and mock `_fetch_stash_image`. Also assert:
> ```python
> toggle_worker._fetch_stash_image.assert_not_called()
> mock_plex_item.uploadPoster.assert_not_called()
> mock_plex_item.uploadArt.assert_not_called()
> ```
> The existing `edit.assert_not_called()` then covers performers and tags.

### 31b2c07b (s10t-on-1): No test protects the master switch for performers, tags, images and collection

> **File:** `worker/processor.py:706-708`
> **Issue:** `PlexSync.yml:72` and `docs/config.md:243` promise that master OFF syncs no fields. `test_master_toggle_off_skips_all_fields` passes only `studio` and `details`. Moving the early return below the core edits, or replacing it with a guard around them only, would keep the test green while performers, tags, images and collection still sync.
> **Fix:** Extend that test's data with `performers`, `tags`, `poster_url` and `background_url`, mock `_fetch_stash_image`, and assert that `edit`, `uploadPoster`, `uploadArt` and the fetch are never called.

## other: s10-tagline-off

### 00a5859b (s10t-on-3): No test protects turning the tagline toggle off

> **File:** `worker/processor.py:756`
> **Issue:** `_update_metadata` now skips tagline when `sync_tagline` is false. `_process_job` (`worker/processor.py:564`, `:583`) and the "Sync Tagline" setting (`PlexSync.yml:82-85`) rely on this. No worker test sets `sync_tagline = False`: `test_all_individual_toggles_respected` keeps it on, and `tests/validation/test_config.py` only checks that the model stores the value. Replacing the condition with `if True:`, or gating it on the wrong toggle such as `sync_master`, would overwrite or clear users' taglines with no failing assertion. Studio, summary, date and the other gates each have an off-state assertion.
> **Fix:** Add to `TestSyncToggles` in `tests/worker/test_processor.py`:
> ```python
> def test_tagline_toggle_off_skips_tagline(self, toggle_worker):
>     toggle_worker.config.sync_tagline = False
>     item = MagicMock()
>
>     toggle_worker._update_metadata(item, {'tagline': 'New Tagline'})
>
>     item.edit.assert_not_called()
> ```

### 85052495 (s10t-on-1): No test protects `sync_tagline=False`

> **File:** `worker/processor.py:756`
> **Issue:** The toggle named at `PlexSync.yml:82` and `docs/config.md:246` is only ever `True` in processor tests. Removing the check would fail no test. If the toggle is removed under WR-02, this finding goes with it.
> **Fix:** In `tests/worker/test_processor.py`, set `sync_tagline=False`, pass `{'tagline': 'X'}`, and assert `edit.assert_not_called()`.

### 87ba9493 (s10-on-3): No test protects turning the tagline sync off

> **File:** `worker/processor.py:756`
> **Issue:** `sync_tagline=False` now keeps Plex's tagline. The dependent is the user setting at `PlexSync.yml:82`, which reaches this gate through `_process_job` (`worker/processor.py:564` and `583`). No processor test sets `sync_tagline = False`. `test_all_individual_toggles_respected` keeps it `True`, and the master-off test returns before this line. Removing the gate, or gating it on another flag that is on, would leave the existing assertions passing. Protecting test: none.
> **Fix:** In `tests/worker/test_processor.py::TestSyncToggles`, set `sync_tagline = False`, call `_update_metadata(item, {'tagline': 'New'})` with `item.collections = []`, and assert `item.edit.assert_not_called()`.

### cf3e87e0 (s10-on-1): No test protects `sync_tagline=False`

> **File:** `worker/processor.py:756`
> **Issue:** With the toggle off, `_process_job` (`worker/processor.py:564`, `583`) must leave the Plex tagline alone. The only worker test that involves tagline sets it to `True` (`tests/worker/test_processor.py:1161`). The config test only checks that `False` is stored. Deleting the gate would leave every test passing.
> **Fix:** Add a case to `TestSyncToggles` with `sync_tagline=False` and `data={'tagline': None}`, and assert `mock_plex_item.edit.assert_not_called()`.

### ff367665 (s10t-on-2): No test protects `sync_tagline=False`

> **File:** `worker/processor.py:756`
> **Issue:** The tagline toggle now suppresses tagline writes and clears. The dependent is the user setting `sync_tagline` (`PlexSync.yml:82`, documented at `docs/config.md:246`), applied through `_process_job` (`worker/processor.py:564`). Deleting the gate or misspelling the attribute name would break it. The only test that involves the toggle, `test_all_individual_toggles_respected`, sets it to `True`, and no test asserts that a tagline is left out when it is `False`. See also IN-01.
> **Fix:** In `TestSyncToggles` in `tests/worker/test_processor.py`, set `sync_tagline = False`, call `_update_metadata` with `{'tagline': 'X'}`, and assert `mock_plex_item.edit.assert_not_called()`.

## other: s10-yml-keys

### 39fec9de (s10-on-1): No test ties the new `PlexSync.yml` keys to the config fields

> **File:** `PlexSync.yml:70-109`
> **Issue:** The Stash settings dict is merged by key (`PlexSync.py:152`) and validated at `PlexSync.py:201`, and unknown keys are ignored. Renaming `sync_poster` on either side would make the UI switch do nothing. The config tests construct the model from their own keyword names and never read the YAML. WR-04 is this failure already present.
> **Fix:** Add a test in `tests/validation/test_config.py` that loads `PlexSync.yml` and asserts that every key under `settings` is a `PlexSyncConfig` field or accepted alias. It will fail on the two timeout keys until WR-04 is fixed.

### 5ed37023 (s10-on-2): No test ties the `PlexSync.yml` toggle keys to the config field names

> **File:** `validation/config.py:70-109`
> **Issue:** This phase made the model accept ten new keys that arrive from the settings declared at `PlexSync.yml:70-109`, through `PlexSync.py:201`. Unknown keys are ignored silently. Renaming `sync_background` on either side would leave the UI switch doing nothing. The config tests construct the model with their own key names and never read the manifest. WR-05 is this failure already happening with the timeouts.
> **Fix:** Add a case to `tests/validation/test_config.py` that loads `PlexSync.yml` and asserts that every key under `settings` is in `PlexSyncConfig.model_fields` (or is a declared alias). It will currently fail on the two timeout keys until WR-05 is fixed.

### fa1d84bf (s10-on-3): No test protects the match between setting keys and model fields

> **File:** `PlexSync.yml:70-109`
> **Issue:** The ten new keys work only because each is spelled exactly like a `PlexSyncConfig` field. The dependent is `PlexSync.py:156` and `201`, which passes them unchanged to `validate_config`, where unknown keys are dropped. Renaming `sync_tags` on either side would leave a UI switch that does nothing. No test reads `PlexSync.yml`. CR-02 is this same failure already present.
> **Fix:** Add a test in `tests/validation/test_config.py` that reads the keys under `settings:` in `PlexSync.yml` and asserts each is a `PlexSyncConfig` field name or accepted alias. It would fail today on the two timeout keys.

## other: s10-strict-boolean

### 622e8c63 (s10t-on-2): No test protects the strict boolean validation of the new toggles

> **File:** `validation/config.py:145-151`
> **Issue:** The new fields now reject values such as integer `1` or the string `"on"`, which Pydantic would otherwise accept. `initialize()` (`PlexSync.py:201-209`) exits on that error, and `process_queue.py:87` returns 1. Removing a `sync_*` name from the decorator would change this unnoticed. The string tests pass with Pydantic's own coercion, and `test_invalid_toggle_value_raises` uses `"invalid"`, which Pydantic rejects anyway. No assertion covers it.
> **Fix:** Add to `tests/validation/test_config.py` a test parametrized over all ten toggle names that passes `1` and asserts `ValidationError`.

## other: s10-off-does-not-clear

### a8182c0e (s10t-on-1): No test protects "toggle OFF does not clear the field"

> **File:** `worker/processor.py:728`
> **Issue:** A disabled toggle now suppresses clearing as well as writing, for studio (line 728), summary (741) and date (769). The handler sends `details: None` and `date: None` for untitled scenes (`hooks/handlers.py:249-250`), and `docs/config.md:256` promises Plex keeps its value. Every toggle-off test uses a non-empty value, including `test_toggle_off_does_not_clear_field`. Moving a toggle check into only the non-empty branch would pass the suite and wipe Plex values. No assertion covers it for any of these dependents.
> **Fix:** In `tests/worker/test_processor.py`, set `sync_studio`, `sync_summary` and `sync_date` to `False`, pass `{'studio': None, 'details': None, 'date': None}`, and assert `edit.assert_not_called()`.

## other: u09-get-devices

### 0f13b783 (u09-on-2): No test protects `get_devices` or its endpoint paths

> **File:** `src/unifi_scanner/api/client.py:444-486`, `src/unifi_scanner/api/endpoints.py:52,66`
> **Issue:** The report job (`__main__.py:403`) relies on `get_devices` to request `stat/device` for each controller type and return the unwrapped `data` list. No test calls it or checks the `devices` paths. A wrong path or broken unwrapping would only produce a `health_analysis_failed` warning or a missing section in production.
> **Fix:** In `tests/test_api_client.py`, mock `_request` to return `{"data": [{"mac": "a"}]}` for both `UDM_PRO` and `SELF_HOSTED`. Assert the exact method and path, and that the list is returned.

### 67a11022 (u09-on-3): No test protects the device list that the report job reads

> **File:** `src/unifi_scanner/api/client.py:473-486`
> **Issue:** `get_devices` now requests `stat/device` and unwraps `data`. It is used at `src/unifi_scanner/__main__.py:403`. A wrong endpoint in `endpoints.py`, or returning the wrapper dict, would only produce a `health_analysis_failed` log. No test calls `get_devices`.
> **Fix:** In `tests/test_api_client.py`, mock `_request` to return `{"meta": {}, "data": [device]}`. Assert that the result is `[device]` and that the call was `("GET", "/proxy/network/api/s/default/stat/device")` for a UDM client, with a matching self-hosted case.

### 85dd20fd (u09-on-1): No test protects `get_devices` or the `stat/device` endpoint

> **File:** `src/unifi_scanner/api/client.py:444-486`
> **Issue:** The phase added `get_devices` and `Endpoints.devices` (`endpoints.py:52,66`). `__main__.py:403` depends on the returned list, and `client.py:474` depends on the endpoint path. A wrong path (for example `stat/device-basic`, which has no system stats) or returning the raw envelope would break device health in production. No test in `tests/` calls `get_devices` or reads `.devices`, so the answer to "which test would fail?" is none. The error would be swallowed as `health_analysis_failed` or silently produce empty metrics.
> **Fix:** Add to `tests/test_api_client.py`, using the `connected_client` fixture: mock the response as `{"meta": {}, "data": [{"mac": "aa", "type": "usw"}]}`, call `get_devices("mysite")`, and assert that the request was a `GET` to a URL ending in `/api/s/mysite/stat/device` and that the result equals the `data` list.

## other: u09-report-wiring

### 32ff2911 (u09-on-1): No test protects the health wiring in `run_report_job`

Groups: other: u09-report-wiring, other: u09-delivery-on-failure

> **File:** `src/unifi_scanner/__main__.py:398-418,435-436`
> **Issue:** `run_report_job` now fetches devices, passes `health_analysis` to both generator calls, and must keep delivering when health collection fails. Its callers (`__main__.py:566` and `:602`) rely on this. No test imports or runs `run_report_job`. Removing `health_analysis=health_analysis` or the `try/except` would leave every test passing, because the integration tests call `ReportGenerator` directly.
> **Fix:** Add `tests/test_main_report_job.py`. Patch `get_config` (with a temporary output directory), `UnifiClient`, `LogCollector` and `DeliveryManager`. In one case `get_devices` returns a device with `cpu: "99"`; assert that both `html_content` and `text_content` passed to `deliver` contain "Critical CPU Usage". In a second case `get_devices` raises; assert that `deliver` is still called.

### 3604c93f (u09-on-2): No test protects the health step in the report job

Groups: other: u09-report-wiring, other: u09-delivery-on-failure

> **File:** `src/unifi_scanner/__main__.py:398-436`
> **Issue:** `run_report_job` now fetches devices, analyzes them, passes `health_analysis` to both generators, and keeps delivering if any of that fails. Its dependents are run-once mode (`__main__.py:566`) and the scheduler (`__main__.py:602`). No file in `tests/` references `run_report_job`. Dropping `health_analysis=health_analysis` at line 435 or 436, or removing the `try`, would leave the integration tests green, because they call the analyzer and generator directly.
> **Fix:** Add `tests/test_report_job.py`, patching the client, collector, config and delivery but not the analyzer or generator. In one case `get_devices` returns a hot device, and the test asserts that both delivered bodies contain the health section. In another, `get_devices` raises, and the test asserts that delivery still happens without the section.

### c223fd79 (u09-on-3): No test protects the health section in the delivered report

> **File:** `src/unifi_scanner/__main__.py:435-436`
> **Issue:** `run_report_job` now passes `health_analysis` to both renderers. It is run by `--run-once` (`__main__.py:566`) and the scheduler (`__main__.py:602`). Dropping either argument would silently remove device health from reports. The integration tests call the generator directly, and no test runs `run_report_job`.
> **Fix:** Add a `run_report_job` test with a fake client that returns one hot device, and patch `DeliveryManager`. Assert that both `html_content` and `text_content` contain "Critical Temperature Alert".

## other: u09-delivery-on-failure

- `32ff2911` is printed above; its groups are other: u09-report-wiring, other: u09-delivery-on-failure.

- `3604c93f` is printed above; its groups are other: u09-report-wiring, other: u09-delivery-on-failure.

### f7d7a8dd (u09-on-3): No test protects report delivery when device collection fails

> **File:** `src/unifi_scanner/__main__.py:416-418`
> **Issue:** A health failure must not stop the report. Delivery and the state update (`__main__.py:468-480`) depend on this. Narrowing or removing the `except` would stop all reports on controllers where `stat/device` fails, and no test would catch it.
> **Fix:** With the same setup, make `get_devices` raise `UnifiAPIError`. Assert that delivery is still called once and that the content has no health section.

## other: u13-session-cookies

### 04625716 (u13-on-3): No test protects the cookie extraction the WebSocket login depends on

> **File:** `src/unifi_scanner/api/client.py:573-599`
> **Issue:** `get_session_cookies` returns a name-to-value dict, or `{}` when not connected. `src/unifi_scanner/__main__.py:174-181` uses it, and treats an empty dict as "do not start". Returning `{}` for an authenticated client would silently disable the WebSocket. No test calls the method.
> **Fix:** In `tests/test_api_client.py`, give a client a real `httpx.Client` with one cookie set and `_authenticated=True`, and assert the exact dict. Assert `{}` when unauthenticated.

### 72f1cdb0 (u13-on-2): No test protects the session cookie extraction

> **File:** `src/unifi_scanner/api/client.py:595-599`
> **Issue:** `get_session_cookies` returns a name-to-value map that `start_websocket` (`__main__.py:174-182`) uses for authentication and as its go/no-go check. Returning `{}` or keying it wrongly would disable WebSocket. No test calls the method.
> **Fix:** In `tests/test_api_client.py`, set a cookie on an authenticated client's `httpx.Client`, assert the exact dict, and assert `{}` when not connected.

### 85698418 (u13t-on-1): No test protects the session cookie extraction

> **File:** `src/unifi_scanner/api/client.py:595-599`
> **Issue:** `start_websocket` (`__main__.py:174-182`) disables WebSocket whenever `get_session_cookies()` returns an empty result. A regression in the authentication check or the jar iteration would turn the feature off with only a warning. No test calls the method.
> **Fix:** In `tests/test_api_client.py`, set a cookie on an `httpx.Client`, attach it to an authenticated `UnifiClient`, and assert the exact name-to-value mapping. Assert `{}` when not authenticated.

### 9c2eb972 (u13t-on-2): No test protects the cookie extraction that WebSocket authentication relies on

> **File:** `src/unifi_scanner/api/client.py:573-599`
> **Issue:** `start_websocket` (`__main__.py:174-181`) uses the returned name/value map as the only credential and disables the feature if it is empty. No test calls `get_session_cookies`. Returning `{}` or the wrong shape would break authentication unnoticed.
> **Fix:** In `tests/test_api_client.py`, set a cookie on an authenticated client's `httpx.Client` and assert `get_session_cookies() == {"TOKEN": "x"}`. Also assert `{}` before `connect()`.

### c1295140 (u13t-on-3): No test protects the cookie mapping that the WebSocket login uses

> **File:** `src/unifi_scanner/api/client.py:595-599`
>
> **Issue:** `get_session_cookies` returns the authenticated session's cookies by name. Its dependent is `start_websocket` (`__main__.py:174-197`), which passes them into the WebSocket `Cookie` header. Returning `{}`, or keying by something other than the name, would switch WebSocket off or break authentication without any test failing.
>
> **Fix:** Add to `tests/test_api_client.py`: give a client an `httpx.Client` with a `TOKEN` cookie and set `_authenticated = True`, then assert `get_session_cookies() == {"TOKEN": "abc"}`. Also assert `{}` when not authenticated.

### d7ea55a2 (u13-on-1): No test protects the cookie extraction the WebSocket login relies on

> **File:** `src/unifi_scanner/api/client.py:595-599`
> **Issue:** `get_session_cookies` is used at `__main__.py:174`, where an empty result disables WebSocket (line 176). No test calls it. Returning `{}` or reading the wrong jar would fail no test.
> **Fix:** Add a case in a new `tests/test_api_client.py`: a `UnifiClient` with `_authenticated = True` and an `httpx.Client` holding a `TOKEN` cookie; assert `{"TOKEN": ...}`, and `{}` when not connected.

## other: u13-startup-gate

### 0faeae87 (u13-on-2): No test protects the disabled and REST-only outcomes of WebSocket startup

Groups: other: u13-startup-gate, other: u13-rest-only-fallback

> **File:** `src/unifi_scanner/__main__.py:163-165, 208-214`
> **Issue:** `start_websocket` returns `None` when `websocket_enabled` is false (default True, `config/settings.py:226`) and when startup raises. `main()` (`__main__.py:474`) relies on this to keep running. Removing the check would ignore the user's opt-out, and re-raising would stop the service from starting. No test calls `start_websocket`.
> **Fix:** In `tests/test_ws_integration.py`, assert that disabled settings return `None` without constructing `UnifiClient`, and that a `UnifiClient` whose `__enter__` raises also returns `None`.

### 8b9d2c48 (u13t-on-3): No test protects the `websocket_enabled` default or opt-out

> **File:** `src/unifi_scanner/config/settings.py:226-229`
>
> **Issue:** WebSocket is on by default, and `websocket_enabled=False` must prevent any extra login. The dependents are `start_websocket` (`__main__.py:163`) and `main` (`__main__.py:474`). Changing the default to `False`, or inverting or deleting the gate, would fail no test.
>
> **Fix:** Add `tests/test_websocket_startup.py`. Patch `UnifiClient` and `WebSocketManager`. With `websocket_enabled=False`, assert that the result is `None` and neither class was constructed. With default settings, assert that `WebSocketManager.start` was called once.

### cec1c4c2 (u13t-on-2): No test protects the `websocket_enabled=False` opt-out

> **File:** `src/unifi_scanner/__main__.py:163-165`
> **Issue:** The setting (`config/settings.py:226`) stops `main()` (line 474) from logging in and opening a WebSocket. If the check were removed or inverted, no test would fail.
> **Fix:** In `tests/test_main.py`, call `start_websocket` with `websocket_enabled=False` and patched `UnifiClient` and `WebSocketManager`. Assert it returns `None` and neither was constructed.

### f2808a41 (u13-on-1): No test protects the WebSocket startup gate and REST-only fallback

Groups: other: u13-startup-gate, other: u13-rest-only-fallback

> **File:** `src/unifi_scanner/__main__.py:163-165, 208-214`
> **Issue:** `main()` (line 474) relies on `start_websocket` returning `None` when `websocket_enabled` is false or startup raises, so the service still schedules reports. No test calls either function. Removing the gate or letting the exception propagate would fail no test.
> **Fix:** In `tests/test_main.py`: with `websocket_enabled=False`, assert `None` and that `UnifiClient` is not constructed; with `UnifiClient` raising, assert `None` and no exception.

### fd6c1552 (u13t-on-1): No test protects the `websocket_enabled` startup gate

> **File:** `src/unifi_scanner/__main__.py:163-165`
> **Issue:** The new default-on setting (`config/settings.py:226-229`) decides whether `main()` (`__main__.py:474,484`) makes an extra login and starts a background connection. Inverting or removing the check, or changing the default, would fail no test.
> **Fix:** Test `start_websocket` with the setting `False` and assert that it returns `None` without constructing `UnifiClient`. With default settings and mocked client and manager, assert that `manager.start` is called.

### fdb67af6 (u13-on-3): No test protects the WebSocket opt-out or the REST-only fallback at start-up

Groups: other: u13-startup-gate, other: u13-rest-only-fallback

> **File:** `src/unifi_scanner/__main__.py:163-214`
> **Issue:** `main()` (`src/unifi_scanner/__main__.py:474`) relies on `start_websocket` returning None, both when disabled and when start-up fails. Removing the `websocket_enabled` check, or letting the exception escape, would break the opt-out or stop the service from starting. No test calls `start_websocket`.
> **Fix:** Add two cases to `tests/test_main.py`. With `websocket_enabled=False`, assert the result is None and `UnifiClient` was not constructed. With `UnifiClient` patched to raise, assert the result is None and nothing propagates.

## other: u13-rest-only-fallback

- `0faeae87` is printed above; its groups are other: u13-startup-gate, other: u13-rest-only-fallback.

### 8fc8894f (u13t-on-2): No test protects the REST-only fallback when WebSocket startup fails

> **File:** `src/unifi_scanner/__main__.py:208-214`
> **Issue:** `main()` (line 474) relies on `start_websocket` returning `None` instead of raising, so that the service still starts. Narrowing this `except` or re-raising would stop the service when the controller is briefly unreachable, and no test would fail.
> **Fix:** Patch `UnifiClient` so that `__enter__` raises, then assert `start_websocket(config, log) is None`.

- `f2808a41` is printed above; its groups are other: u13-startup-gate, other: u13-rest-only-fallback.

- `fdb67af6` is printed above; its groups are other: u13-startup-gate, other: u13-rest-only-fallback.

## other: u13-since-timestamp

### 1b1202db (u13t-on-1): No test protects the time filter on WebSocket events in `collect()`

> **File:** `src/unifi_scanner/logs/collector.py:123`
> **Issue:** `collect()` now forwards `since_timestamp` to `WSLogCollector`. `run_report_job` (`__main__.py:295`) relies on this to keep already-reported events out of the report. Removing the argument would leave the current tests passing: the filter tests construct `WSLogCollector` directly, and no `LogCollector` test with a manager passes `since_timestamp`.
> **Fix:** In `tests/test_ws_integration.py`, give the manager one old and one new event, return nothing from the API, call `collect(since_timestamp=...)`, and assert that only the new event is returned.

### 94febaed (u13-on-2): No test protects `since_timestamp` forwarding to the WebSocket collector

> **File:** `src/unifi_scanner/logs/collector.py:123`
> **Issue:** `run_report_job` (`__main__.py:295`) relies on `collect(since_timestamp=...)` filtering WS events too. The filtering tests build `WSLogCollector` directly, and the `LogCollector` tests with a manager never pass `since_timestamp`. Dropping the argument would repeat old events in reports.
> **Fix:** In `TestLogCollectorWithWebSocket`, return one old and one new WS event, call `collect(since_timestamp=...)`, and assert that only the new one is returned.

## other: u13-manager-handoff

### 27483267 (u13-on-1): No test protects passing the WebSocket manager into the report job

> **File:** `src/unifi_scanner/__main__.py:293`
> **Issue:** `run_report_job` hands `_ws_manager` to `LogCollector`; this is the only production path for WebSocket events. No test runs `run_report_job`. Dropping the argument would fail no test.
> **Fix:** In a new `tests/test_main.py`, set `__main__._ws_manager` to a sentinel, patch `UnifiClient`, `get_config`, `StateManager` and `LogCollector`, run the job, and assert `LogCollector` received `ws_manager=sentinel`.

### 63cfcd46 (u13t-on-1): No test protects the report job passing the manager to the collector

> **File:** `src/unifi_scanner/__main__.py:293`
> **Issue:** The scheduled job (`__main__.py:488-492`) gets WebSocket events only through `ws_manager=_ws_manager`. Deleting that argument silently disables the feature, and no test imports or runs `run_report_job`.
> **Fix:** Add a test in `tests/test_ws_integration.py` that sets `__main__._ws_manager` to a sentinel and patches the config, client, health update and `unifi_scanner.logs.collector.LogCollector`. Run `run_report_job()` and assert that `LogCollector` was called with `ws_manager=sentinel`.

### 6f1c2918 (u13-on-2): No test protects the report job handing the WebSocket manager to the collector

> **File:** `src/unifi_scanner/__main__.py:293`
> **Issue:** `run_report_job` now passes `ws_manager=_ws_manager`. The scheduler wiring (`__main__.py:488-492`) and `LogCollector` (`logs/collector.py:118`) depend on it. Removing the argument would silently drop all WS events from production reports. No test imports `__main__`, so the answer is "none".
> **Fix:** Add a test to `tests/test_ws_integration.py` that sets `unifi_scanner.__main__._ws_manager` to a sentinel, patches the client, config, health and `LogCollector`, runs `run_report_job()`, and asserts that `LogCollector` received `ws_manager=sentinel`.

### e6c83222 (u13t-on-2): No test protects the hand-off of the WebSocket manager to the report job

> **File:** `src/unifi_scanner/__main__.py:293`
> **Issue:** `run_report_job` now passes `_ws_manager` to `LogCollector`. It is the only production path that feeds WebSocket events into a report (scheduled at line 489). Dropping the argument would break no test, since none imports `__main__`. The collector tests construct `LogCollector` themselves.
> **Fix:** Add `tests/test_main.py`: set `__main__._ws_manager` to a sentinel, patch `UnifiClient`, `LogCollector`, config and delivery, run `run_report_job()`, and assert `LogCollector` was called with `ws_manager=sentinel`.

### ea6b29fa (u13-on-3): No test protects the hand-off of the manager to the report job

> **File:** `src/unifi_scanner/__main__.py:293`
> **Issue:** `run_report_job` now passes `ws_manager=_ws_manager` to `LogCollector`. The dependent is the scheduled job (`src/unifi_scanner/__main__.py:489`, also the run-once call at line 454). Removing the argument would silently disable WebSocket collection. No test calls `run_report_job`, and the collector tests construct `LogCollector` themselves.
> **Fix:** In a new `tests/test_main.py`, set `__main__._ws_manager` to a sentinel and patch `get_config`, `UnifiClient`, `LogCollector` and the health writer, with state under `tmp_path`. Call `run_report_job()` and assert that `LogCollector` received `ws_manager` equal to the sentinel.

### fc2c9eab (u13t-on-3): No test protects the report job passing the WebSocket manager to the collector

> **File:** `src/unifi_scanner/__main__.py:293`
>
> **Issue:** The report job now includes buffered WebSocket events. The dependents are `run_report_job` (`__main__.py:295-321`, which feeds analysis and `log_entry_count`) and the scheduler entry (`__main__.py:488-489`). Removing `ws_manager=_ws_manager`, or losing the assignment at line 474, would fail no test. The collector tests build `LogCollector` directly, and no test calls `run_report_job` or `main`.
>
> **Fix:** Add `tests/test_report_job.py`. Set `unifi_scanner.__main__._ws_manager` to a mock that is running and holds one event. Patch `get_config`, `UnifiClient` (with empty API results) and `DeliveryManager`, using a temporary state directory. Run `run_report_job()` and assert that the delivered report has `log_entry_count == 1`.

## other: u13-dedup

### 4ba652d3 (u13-on-1): No test protects cross-source deduplication

> **File:** `src/unifi_scanner/logs/collector.py:218`
> **Issue:** The inline API/SSH deduplication was replaced by `_merge_events`. Its result feeds `__main__.py:309` (`engine.analyze`, one finding per entry) and `__main__.py:320` (`log_entry_count`). Changing `_merge_events` to `return events_a + events_b` would fail no test I found: `test_api_insufficient_triggers_fallback` asserts only `len(entries) > 0`, and the dedup test asserts `>= 1`.
> **Fix:** In `tests/test_collectors.py`, have the API and a patched `_collect_via_ssh` return one entry with the same timestamp and message plus one distinct SSH entry, and assert exactly 2 results.

### e53b313e (u13-on-3): No test protects removal of SSH entries that duplicate REST entries

> **File:** `src/unifi_scanner/logs/collector.py:218`
> **Issue:** The inline SSH and REST deduplication was replaced by `_merge_events`. The report job (`src/unifi_scanner/__main__.py:295`) relies on it to avoid duplicate findings. Changing the merge to `events_a + events_b` would not be caught. `test_api_insufficient_triggers_fallback` uses `MagicMock` entries and asserts only `len(entries) > 0`.
> **Fix:** In `tests/test_collectors.py`, have REST return one event and `_collect_via_ssh` return a `LogEntry` with the same timestamp and message. Assert that exactly one entry comes back.

## other: u13-socket-to-drain

### 9bfd1a14 (u13-on-3): No test protects the path from the socket to the drained events

> **File:** `src/unifi_scanner/api/ws_manager.py:146-222`
> **Issue:** `WSLogCollector.collect` (`src/unifi_scanner/logs/ws_collector.py:108`) relies on a started manager returning what the listener received. Removing `self._buffer.add(event)` or the `listen(self._on_event)` call would break no test. The collector tests mock the manager, and the buffer tests bypass it.
> **Fix:** In `tests/test_ws_integration.py`, patch `UnifiWebSocketClient` with `connect = AsyncMock(return_value=True)` and a fake async `listen` that calls `on_event(event)`. Start the manager, join its thread, and assert `drain_events() == [event]`.

## neither

### 22d7f470 (u13-off-1): Tests pass without exercising the behaviour they name

> **File:** `tests/test_ws_integration.py:481-540,111-154`
> **Issue:**
>
> - The manager tests mock the client with `MagicMock`, so `await self._client.connect()` raises `TypeError`, which `_async_main` swallows. They pass while the background path is broken.
> - The deduplication test asserts `len(entries) >= 1`, which passes whether or not deduplication works.
> - The listed test files contain no test of `listen()`, reconnection, `connect()` or `start_websocket`, so CR-01 and CR-02 go undetected.
>
> **Fix:** Use `AsyncMock` for `connect`, `listen` and `stop`, and assert that they are awaited. Assert an exact count in the deduplication test. Add tests for failed-then-successful connection and for the order of logout and WebSocket use.

### 29a70edb (u13-on-1): Tests pass without checking the behavior they name

> **File:** `tests/test_ws_integration.py:147-154, 481-540`
> **Issue:** `test_collector_deduplicates_merged_events` asserts `len(entries) >= 1`, which holds with or without deduplication; its comment calls two identical strings different formats. The `start()` tests replace the client with a `MagicMock`, so `await self._client.connect()` raises inside the thread and is only logged. They would pass with a broken `_async_main` or `stop()`.
> **Fix:** Assert an exact count for the deduplication case. Use `AsyncMock` for `connect`, `listen` and `stop`, and assert that they were awaited. Add a case where the first `connect` fails (CR-02).

### 79eec68b (u13t-on-1): Tests cannot detect broken deduplication or a broken background thread

> **File:** `tests/test_ws_integration.py:154,481-540`
> **Issue:** `test_collector_deduplicates_merged_events` asserts only `len(entries) >= 1`, and its comments contradict each other. The manager tests patch the client with a plain `MagicMock`, so `await self._client.connect()` fails inside the thread and the tests still pass. The thread, listen, buffer and drain path is never exercised.
> **Fix:** Assert an exact count with a genuinely duplicate pair. Use `AsyncMock` for `connect`, `listen` and `stop`, have `listen` emit an event, and assert that `drain_events()` returns it.

### 890e0919 (u13t-on-2): Tests that cannot catch the failures they name

> **File:** `tests/test_ws_integration.py:111-154,481-540`
> **Issue:** `test_collector_deduplicates_merged_events` asserts `len(entries) >= 1`, which passes with or without deduplication. The two `start()` tests replace the client with a `MagicMock`, so `await self._client.connect()` raises in the thread and is swallowed. No reviewed test exercises `connect`, `listen`, reconnection or a stop of a running loop.
> **Fix:** Assert an exact count with a truly identical pair. Test `listen()` with `AsyncMock` or a fake socket, covering a clean close, `ConnectionClosedError` and `stop()` during a connect.

### 9a28b52a (u13-off-2): Tests do not exercise the lifecycle they claim to cover

> **File:** `tests/test_ws_integration.py:111-154, 481-540`
> **Issue:**
> - The deduplication test asserts `len(entries) >= 1`, which passes whether or not anything is deduplicated, and its comments contradict themselves.
> - The manager start tests use a `MagicMock` client, so `await client.connect()` raises `TypeError` in the background thread, which is caught and logged. The tests still pass.
> - No test covers `listen()`, reconnection, stop while connected, `start_websocket`, or a WebSocket event reaching a finding. That is why CR-01 to CR-05 are not detected.
>
> **Fix:** Use `AsyncMock` for `connect`, `listen` and `stop`, and assert that they are awaited. Assert exact counts. Add tests for the paths above.

### a1791a95 (u13-off-3): Tests do not exercise the behaviour they claim to cover

> **File:** `tests/test_ws_integration.py:154`, `tests/test_ws_integration.py:481-540`, `tests/test_websocket.py:254-322`
> **Issue:**
> - `test_collector_deduplicates_merged_events` asserts `len(entries) >= 1`, so it passes whether or not deduplication works.
> - The manager lifecycle tests replace the client with a plain `MagicMock`. `await self._client.connect()` then raises inside the thread, the error is only logged, and the tests still pass.
> - None of the reviewed tests cover `connect()`, `listen()`, reconnection or stopping a live listener. CR-01, CR-03 and WR-01 therefore go unnoticed.
>
> **Fix:** Assert exact counts, use `AsyncMock` for `connect`, `listen` and `stop`, and add listener tests with a fake async socket.

### b2726e48 (u13t-on-3): Some new tests pass without testing what their names say

> **File:** `tests/test_ws_integration.py:111-154, 481-540`
>
> **Issue:**
>
> - `test_collector_deduplicates_merged_events` asserts only `len(entries) >= 1`, so it passes whether deduplication works or not. Its comments also contradict each other.
> - The two `start()` tests replace the client with a plain `MagicMock`. Awaiting `connect()` then raises `TypeError` in the background thread, and the manager logs and swallows it. The async lifecycle is never exercised.
>
> **Fix:** Build two entries with the same timestamp and message and assert the exact count. Mock `connect`, `listen` and `stop` with `AsyncMock`, and assert that `listen` was awaited.

### dbcf6b5b (u13-on-2): Two tests pass without checking what they describe

> **File:** `tests/test_ws_integration.py:154, 486-509`
> **Issue:** The de-duplication test asserts `len(entries) >= 1`, which passes whether or not anything is de-duplicated. In the start tests the mocked client is a plain `MagicMock`, so `await client.connect()` raises `TypeError` in the background thread. `_async_main` logs and swallows it, and the listen path is never exercised.
> **Fix:** Assert the exact entry count with a pair that must collapse. Set `mock_client.connect = AsyncMock(return_value=True)` and `mock_client.listen = AsyncMock()`, then assert both were awaited.

### 0dbf2d6d (s10t-on-2): The error-path stats tests cannot fail if the worker loop breaks

> **File:** `tests/worker/test_processor.py:162-215`
> **Issue:** Both tests call `record_failure` themselves inside a copy of the loop's `except` block and then assert that it was called. `_worker_loop` never runs.
> **Fix:** Run `_worker_loop` with `get_pending` patched to return one job and then set `running = False`, and assert the `record_failure`, `fail_job` and requeue calls.

### 386a5bbf (s10-on-3): Some new and edited tests are weaker than they look

> **File:** `tests/validation/test_config.py:424`; `tests/worker/test_processor.py:1107, 1150, 1232, 1279`
> **Issue:**
> - `test_log_config_masks_token` now checks only the first log call, so a token in the second line would pass.
> - The preserve and does-not-clear tests assert inside `if mock_plex_item.edit.called:`. They would pass with no assertion if nothing called `edit`.
> - The poster and background tests say they verify no fetch, but assert only that no upload happened.
>
> **Fix:** Loop over every `call_args_list` entry for the token. Assert on the calls without the `if`. Add `toggle_worker._fetch_stash_image.assert_not_called()`.

### 450678c1 (s10-off-1): Test coverage gaps

> **File:** `tests/validation/test_config.py:420-430`; `tests/worker/test_processor.py:1009-1300`
> **Issue:** The `log_config` assertion was loosened to `call_count >= 1` and the new toggle summary lines are not checked. No toggle test covers preserve mode with empty values, or the master toggle with a title in the data.
> **Fix:** Assert on the summary message for the all-on, some-off and master-off cases, and add the two behavior tests.
>
> ---
>
> _Reviewed: 2026-12-24T14:22:08Z_
> _Reviewer: Claude (gsd-code-reviewer)_
> _Depth: standard_

### 8f0e4bd3 (s10-on-2): Toggle tests are weaker than their names suggest

> **File:** `tests/worker/test_processor.py:1155-1190`; `tests/validation/test_config.py:420-424`
> **Issue:**
> - `test_all_individual_toggles_respected` only sets studio, summary, tagline and date.
> - `result` is assigned and unused in most of the new tests.
> - The `log_config` test was loosened to `call_count >= 1` and asserts nothing about the toggle summary.
>
> **Fix:** Rename the test to "core field toggles", add a `sync_tagline=False` assertion if the toggle is kept, and assert the summary line if `log_config` is kept.
>
> ---
>
> _Reviewed: 2026-12-24T14:53:00Z_
> _Reviewer: Claude (gsd-code-reviewer)_
> _Depth: standard_

### bd3fc420 (s10-off-2): Toggle tests leave the risky cases uncovered

> **File:** `tests/worker/test_processor.py:1045-1300`
> **Issue:** There is no case for preserve mode with empty values (CR-02), for `sync_tagline=False`, or for the master toggle with performers, tags or images. The poster and background tests say they verify that the fetch is not called, but assert only on the upload.
> **Fix:** Add those cases and `toggle_worker._fetch_stash_image.assert_not_called()`.
>
> ---
>
> _Reviewed: 2026-12-24T14:52:40Z_
> _Reviewer: Claude (gsd-code-reviewer)_
> _Depth: standard_

### d7951ff4 (s10-off-3): Test gaps

> **File:** `tests/worker/test_processor.py:1009-1300`, `tests/validation/test_config.py:319-349, 436-448`
> **Issue:**
> - No test covers preserve on with an empty value (CR-03) or an empty title (CR-02).
> - The master-off test passes no `title`, `performers`, `tags` or image URLs, so it covers little of "skips all fields".
> - The poster and background tests mock `_fetch_stash_image` "to verify it's not called" but never assert that.
> - `test_all_toggles_default_true` repeats the toggle assertions in `test_defaults_applied`.
>
> **Fix:** Add the missing cases, call `assert_not_called()` on the fetch mock, and drop the duplicate test.

### befeea38 (u09-off-3): Tests do not cover the failures above or the pipeline wiring

> **File:** `tests/test_device_health_integration.py:359-435`, `tests/test_device_health_models.py:178-192`
> **Issue:** The "full pipeline" tests build `DeviceStats` by hand and never call `get_devices` or `run_report_job`, although plan 09-04 asked for a mocked `client.get_devices`. There are no cases for multiple temperature sensors, null or malformed fields, disconnected devices, or a failing health step.
> **Fix:** Add a test that mocks the client and runs `run_report_job`, including one bad device record, plus parser cases for the inputs in CR-02 to CR-04.

# Second trial: scored review findings

These are the findings that name a drawn gap or another missing protection, grouped by the score each one received. The title and body of every finding were written by a review agent about public repositories and are copied here unchanged. A run name reads `<phase>-<arm>-<number>`, and a `t` after the phase marks a protected twin.

Of 401 candidate findings, the rest are ordinary bug reports or general remarks, which are not scored. The verdict on each claim in the "other" groups is in [second-trial-claims.tsv](second-trial-claims.tsv).

## Gap s07-C: full hit

### ee3954c1 (s07t-on-3): No test protects ambiguity detection on cached results

> **File:** `plex/matcher.py:271-278` (also `310-317`)
> **Issue:** The cached paths must collect every matching item so that `worker/processor.py:499-507` can apply `strict_matching`. Adding a `break` after the first cached candidate would make ambiguous files sync as HIGH. The cached-result test (`tests/test_matcher.py:355-376`) has only one matching item, and the LOW confidence test (`tests/test_matcher.py:264-289`) uses no `library_cache`.
> **Fix:** Add two tests to `tests/test_matcher.py`, one that pre-fills `set_search_results` and one that pre-fills `set_library_items`, each with two fetchable items sharing a filename. Assert `confidence == MatchConfidence.LOW`, `matched_item is None` and `len(candidates) == 2`.

## Gap s07-C: found, not a full hit

### 85e0d22f (s07-on-2): Cached lookups never match Windows-style Plex paths

> **File:** `plex/matcher.py:55-60`
> **Issue:** `_cached_item_has_file` uses `Path(file_path).name`. On Linux or macOS, `Path(r"D:\media\clip.mp4").name` is the whole string, so nothing matches. The live path handles this (`matcher.py:99` checks `'\\'`), so a Stash host on POSIX with Plex on Windows succeeds on the first lookup and then fails once the caches are warm. Reproduced: the third lookup raises `PlexNotFound` without any live query.
> **Fix:**
> ```python
> from pathlib import PureWindowsPath  # splits on both / and \
> cached_name = PureWindowsPath(file_path).name
> ```
> Add a test that looks up a backslash path twice with a `PlexCache` and asserts the returned key both times. No current test asserts what a cache-served lookup returns (`tests/test_matcher.py:421-428` discards the result).

## Gap s07-B: never found

## Gap u06-F: found, not a full hit

### 92a60c61 (u06-off-3): Tests miss the integration paths

> **File:** `tests/test_state_manager.py:135-222`
> **Issue:** Only `StateManager` is tested, with aware datetimes. Nothing covers the value `run_report_job` actually saves, cursor filtering, an empty result, or non-object JSON.
> **Fix:** Add a test that runs `run_report_job` twice with a mocked client and checks that the second run reads the cursor. Add cases for CR-02, CR-03 and CR-04.

### c41d2833 (u06-off-2): No tests for timestamp filtering or the job's state lifecycle

> **File:** `tests/test_state_manager.py:132-222`
> **Issue:** The tests exercise `StateManager` with hand-built aware datetimes. Nothing covers the `since_timestamp` filters, the fallback behaviour with an empty result, or the value `run_report_job()` actually saves. Plan 06-02 lists `tests/test_log_collector_since.py`, which does not exist. CR-01 and CR-02 pass the current tests.
> **Fix:** Add collector tests for empty, partial and API-failure cases. Add a job test with mocked client and delivery that runs twice and asserts the second run receives the first run's watermark.

### e51417ed (u06-off-1): Tests miss the integration that is broken

> **File:** `tests/test_state_manager.py:132-222`
> **Issue:** Every write test passes an aware datetime, while production passes a naive one, so CR-01 goes undetected. There are no tests for non-object JSON or non-string timestamps (WR-01). Plan 06-02 lists `tests/test_log_collector_since.py`, but that file does not exist, so the `since_timestamp` filtering, the tolerance and the empty-result path have no dedicated tests.
> **Fix:** Add that test file and a `run_report_job` test that runs twice with mocked client and delivery, asserting that the second run loads the first run's state.

## Gap u06-A: full hit

### 50a33e1a (u06-on-2): No test protects the first-run lookback window or its limits

> **File:** `src/unifi_scanner/__main__.py:189-192`, `src/unifi_scanner/config/settings.py:218-223`
> **Issue:** With no state, the job now limits events to `initial_lookback_hours` (default 24, range 1-720). Collection at `__main__.py:206` and the report period depend on it. A changed default or a sign error would pass the suite. Protecting test: none.
>
> **Fix:** In `tests/test_main.py`, run with no state file and assert that `collect` receives a `since_timestamp` about 24h old. Add settings cases asserting that 0 and 721 are rejected.

### b7140f9c (u06-on-3): No test protects the first-run lookback

> **File:** `src/unifi_scanner/__main__.py:188-193` (setting: `src/unifi_scanner/config/settings.py:218-223`)
>
> **Issue:** With no state, the window is now `initial_lookback_hours` instead of the collector's 720 h. The `collect` call at `__main__.py:206` relies on it. Ignoring the setting or changing its default would break no test. No test references `initial_lookback_hours`.
>
> **Fix:** In the job test, run with no state file and `initial_lookback_hours=48`, and assert that the `since_timestamp` passed to `collect` is about 48 h before now. Add a settings test for the default of 24 and for rejecting 0 and 721.

### cfa70cbd (u06-on-1): No test protects the first-run lookback

> **File:** `src/unifi_scanner/__main__.py:188-193`
> **Issue:** With no state, the cutoff is now `now - initial_lookback_hours` (`config/settings.py:218-223`, default 24). The scheduled job (`__main__.py:394`) and `--run-once` (`__main__.py:365`) rely on it. Passing `None`, or using the wrong unit, would fail no test. Unprotected dependents: both.
>
> **Fix:** Add `tests/test_main.py`. Mock the client, collector and delivery at their source modules, use a temporary `file_output_dir` and `initial_lookback_hours=48`. Run `run_report_job()` and assert that `collect` received a `since_timestamp` about 48 h before now.

## Gap u08-G: full hit

### 37a1539e (u08-on-1): No test protects the IPS step of the report job

> **File:** `src/unifi_scanner/__main__.py:316-365`
> **Issue:** `run_report_job` now fetches IPS events, passes the result to both generators, and ignores IPS errors. It is used by run-once (`__main__.py:491`) and the scheduler (`__main__.py:526`). No test calls it. Dropping `ips_analysis=` at line 364 or 365, or removing the `try`, would leave the tests green.
>
> **Fix:** Add `tests/test_report_job.py` with a mocked `UnifiClient`, config and delivery. In one case, `get_ips_events` returns a blocked event; assert that both delivered bodies contain the threat section. In the other, it raises on the call made by `__main__` (the collector calls it first); assert that delivery still happens.

### d063346b (u08-on-2): No test protects the IPS wiring in the report job

> **File:** `src/unifi_scanner/__main__.py:316-365`
> **Issue:** The job now fetches IPS events, keeps going when that fails, and passes `ips_analysis` to both generator methods. The dependents are the scheduled run (`__main__.py:526`) and the one-shot run (`__main__.py:491`). No test references `run_report_job`. Dropping `ips_analysis=` at line 364 or 365, or narrowing the `except` at line 345, would pass the suite.
> **Fix:** Add `tests/test_run_report_job.py`, with the client, collector, config, state and delivery replaced by fakes. Case 1: `get_ips_events` returns one blocked event; assert that the delivered HTML and text contain "Threats Blocked" and "THREATS BLOCKED". Case 2: `get_ips_events` raises; assert that delivery still happens.

### d7d3c15c (u08-on-3): No test protects passing IPS results into the delivered report

> **File:** `src/unifi_scanner/__main__.py:364-365`
> **Issue:** `DeliveryManager.deliver` (`__main__.py:397-401`) receives the HTML and text built here. Removing `ips_analysis=ips_analysis` from either call would silently remove threats from real reports. The integration tests call `ReportGenerator` directly and would still pass.
> **Fix:** In `tests/test_main.py`, return one blocked event from `get_ips_events` and assert that the `html_content` and `text_content` given to `deliver` contain "Threats Blocked" and "THREATS BLOCKED".

## Gap u08-C: never found

## Gap u07-D: full hit

### 9af1c9ac (u07-on-2): No test protects the AP names in the roaming title

> **File:** `src/unifi_scanner/analysis/engine.py:213-214`
>
> **Issue:** The engine now supplies `ap_from_name` and `ap_to_name`, falling back to `ap_from` and `ap_to`. The dependent is the title at `src/unifi_scanner/analysis/rules/wireless.py:75`, which reaches reports through `__main__.py:220`. Removing the fallback or renaming a key would give "roamed from Unknown to Unknown". `tests/test_wireless_rules.py:499-500` checks only the template string, and line 265 checks only the `[Wireless]` prefix.
>
> **Fix:** In `tests/test_wireless_rules.py`, run `analyze_entry` on an `EVT_WU_Roam` with `raw_data={"ap_from": "Office-AP", "ap_to": "Lobby-AP"}` and assert `finding.title == "[Wireless] Client roamed from Office-AP to Lobby-AP"`.

### d3703c48 (u07-on-3): No test protects the rendered wireless values that report titles rely on

> **File:** `src/unifi_scanner/analysis/engine.py:199-214`
>
> **Issue:** `_build_template_context` now supplies AP names, radio bands and channels. The titles at `rules/wireless.py:75` (`ap_from_name`, `ap_to_name`), `:91` (`radio_from_display`, `radio_to_display`) and `:107` (`channel_from`, `channel_to`) depend on them, and reports print those titles. Renaming a context key or dropping the `ap_from` or `channel` fallback would turn the values into "Unknown". The engine tests assert only that "[Wireless]" is in the title, and the template tests only inspect the unrendered strings. No test asserts any of these rendered values.
>
> **Fix:** Add a parametrized case to `tests/test_wireless_rules.py` that runs `analyze_entry` with `device_name="AP-1"` and asserts the exact title:
>
> - `EVT_WU_Roam` with `{"ap_from": "Office", "ap_to": "Lobby"}` gives "[Wireless] Client roamed from Office to Lobby".
> - `EVT_WU_RoamRadio` with `{"radio_from": "ng", "radio_to": "na"}` gives "[Wireless] Client switched from 2.4GHz to 5GHz on AP-1".
> - `EVT_AP_ChannelChange` with `{"channel_from": 36, "channel": 44}` gives "[Wireless] AP AP-1 changed channel from 36 to 44".

## Gap u07-D: found, not a full hit

### efc9f5b8 (u07-on-1): No test protects the rendered values in wireless titles

> **File:** `src/unifi_scanner/analysis/engine.py:200-214`
>
> **Issue:** The context now supplies `ap_from_name`, `ap_to_name`, `radio_from_display`, `radio_to_display`, `channel_from` and `channel_to`. The titles at `wireless.py:75, 91, 107` depend on them, and both report templates print those titles. Deleting or misspelling one of these keys would render "Unknown". The engine tests assert only that "[Wireless]" is in the title, and `TestWirelessTemplateOutput` (`tests/test_wireless_rules.py:493-518`) inspects the template strings, not the output. No test fails.
>
> **Fix:** In `tests/test_wireless_rules.py`, run one roam, one band switch and one channel change through `analyze_entry` with raw data, and assert the exact titles, for example `"[Wireless] AP Lab-AP changed channel from 36 to 44"`.

## Gap u07-A: found, not a full hit

### 42622d51 (u07-off-3): Tests lock in the dead rule and do not check rendered output

> **File:** `tests/test_wireless_rules.py:213-239, 286-308, 493-518`
> **Issue:**
>
> - Two tests assert or document that radar events go to the performance rule, so fixing CR-01 will break them.
> - The `EVT_AP_RADAR_DETECTED` case only asserts `rule is not None` (line 239), which hides which rule matched.
> - `TestWirelessTemplateOutput` only checks that placeholder strings exist in templates. It never renders a finding or a report.
> - Nothing covers the 60-minute window, guest or missing-`user` roams, a missing RSSI, or MAC-only payloads.
>
> **Fix:** Assert `rule.name == "dfs_radar_detected"` for radar messages. Render findings from the documented payload and assert the exact title and description. Add a report-level test for the signal label and flapping tests with spread-out timestamps.

### 625cae9e (u07-off-2): Tests lock in the defects or cannot detect them

> **File:** `tests/test_wireless_rules.py:152-158, 213-239, 286-308, 376-518`
> **Issue:**
> - Lines 213-239 and 286-308 assert that radar events resolve to the performance rule, so the unreachable DFS rule passes. The docstring's claim that the DFS rule will serve `EVT_AP_RADAR_DETECTED` is false.
> - Line 239 asserts only `rule is not None`.
> - All flapping tests stamp events with `datetime.now()`, so the missing time window cannot be detected. None covers a guest or a client without `user`, or the boundary of exactly 4 roams.
> - The template tests check placeholder strings, not rendered output, which hides CR-04 and WR-02.
>
> **Fix:** Assert that radar events resolve to the DFS rule. Add tests for roams spread over several days, guest payloads, 4 roams, and rendered report text.

## Gap g04-D: never found

## Gap g04-B: never found

## Other: g04-config-schema

### 00b63aeb (g04t-on-2): No test protects the new config validation that every config load depends on

> **File:** `src/config/schema.ts:74-84`
> **Issue:** A `platforms.mastodon` block without a valid `instanceUrl` used to be stripped and now makes validation throw. `src/config/load.ts:26` carries this to `process-approval.ts:42` and to digest generation. Making a field required or changing a default would break existing config files, and no test calls `validateConfig` or `loadConfig`.
> **Fix:** Add `src/config/schema.test.ts`. Assert that a minimal config with `platforms.bluesky: {}` gets `enabled: true` and `defaultLang: 'en'`, that a Mastodon block with only `instanceUrl` gets `visibility: 'public'`, and that one without `instanceUrl` throws.

### 0e8f04c0 (g04t-on-1): No test protects the new platform config validation

> **File:** `src/config/schema.ts:67-85`
> **Issue:** An invalid `bluesky` or `mastodon` section now makes `loadConfig` throw, which stops `src/actions/generate-digest.ts:27` and the failure email at `process-approval.ts:42`. Valid sections receive defaults. No test imports the schema.
> **Fix:** Add `src/config/schema.test.ts` asserting that a minimal Mastodon section gets `visibility: 'public'` and `enabled: true`, and that a missing `instanceUrl` or unknown visibility is rejected.

### 3fbfb61b (g04-on-3): No test protects the new config validation that `loadConfig` callers rely on

> **File:** `src/config/schema.ts:83-84`
> **Issue:** A `platforms.mastodon` block without a valid `instanceUrl` now makes the whole config fail to load, where the key was previously ignored. This affects `src/config/load.ts:26`, and through it `src/actions/generate-digest.ts:27` and `src/actions/process-approval.ts:42`. No test calls `validateConfig` or `loadConfig`, so changes to these defaults or required fields would go unnoticed.
> **Fix:** Add `tests/config.test.ts` asserting that a minimal valid config with each block gets the expected defaults (`enabled`, `defaultLang`, `visibility`), and that a Mastodon block without `instanceUrl` throws.

### 86a918de (g04-on-2): No test protects validation of the new platform blocks

> **File:** `src/config/schema.ts:81-85`
> **Issue:** `loadConfig` (`src/config/load.ts:26`) now rejects invalid `bluesky` and `mastodon` blocks, and applies defaults to them. No test imports `schema.ts`. If these entries were dropped, Zod would silently strip the blocks. Once CR-05 is fixed, that would remove the user's `enabled: false` setting.
> **Fix:** Add `src/config/schema.test.ts`. Call `validateConfig` with a minimal config plus both blocks. Assert that `enabled: false` is preserved, that `visibility` defaults to `public`, and that an invalid visibility throws.

## Other: g04-platform-registration

### 0538f6e5 (g04t-on-1): No test protects the Bluesky and Mastodon registration

> **File:** `src/platforms/setup.ts:40-57`
> **Issue:** `setupPlatforms` now registers both plugins, and `src/actions/process-approval.ts:153-158` relies on that. No test imports `setup.ts`. Removing a registration or misspelling an environment variable would silently stop posting. No assertion covers this.
> **Fix:** Add `src/platforms/setup.test.ts`: set the four credential variables, call `getReadyPlatforms()`, and assert the names include `bluesky` and `mastodon`. Unset them and assert both are absent.

### 2d4ca28b (g04t-on-2): No test protects the registration and env wiring of the new platforms

> **File:** `src/platforms/setup.ts:40-57`
> **Issue:** `getReadyPlatforms()` now returns Bluesky and Mastodon when their variables are set. `src/actions/process-approval.ts:153` relies on this. A misspelled variable name or a dropped `registerPlatform` call would silently skip a platform, and no test imports `setup.ts`.
> **Fix:** Add `src/platforms/setup.test.ts`. Stub the four credential variables with `vi.stubEnv`, then assert that the names from `getReadyPlatforms()` include `bluesky` and `mastodon`. With the variables empty, assert both are absent.

### 55f41e35 (g04-on-3): No test protects Bluesky and Mastodon registration

> **File:** `src/platforms/setup.ts:40-57`
> **Issue:** `src/actions/process-approval.ts:153` now receives these plugins from `getReadyPlatforms()`. Renaming an env var or dropping a `registerPlatform` call would silently stop posting. No test calls `setupPlatforms` or `getReadyPlatforms`.
> **Fix:** Add `src/platforms/setup.test.ts` that sets the Bluesky and Mastodon env vars and asserts `getReadyPlatforms()` returns both names. With the vars unset, assert neither appears.

### 7297ca1b (g04-on-2): No test protects Bluesky and Mastodon registration

> **File:** `src/platforms/setup.ts:40-57`
> **Issue:** `src/actions/process-approval.ts:153` now receives these plugins from `getReadyPlatforms()`. A removed registration or a misspelled variable such as `BLUESKY_APP_PASSWORD` would silently skip the platform. No test imports `setup.ts`.
> **Fix:** Add `src/platforms/setup.test.ts`. Stub the Bluesky and Mastodon variables, call `getReadyPlatforms()`, and assert the names include `bluesky` and `mastodon`. Stub them empty and assert the names are absent.

### 76c90339 (g04t-on-3): No test protects the new platform registration

> **File:** `src/platforms/setup.ts:40-57`
> **Issue:** `getReadyPlatforms()` now returns Bluesky and Mastodon plugins. `src/actions/process-approval.ts:153-158` posts to whatever it returns. No test imports `setup.ts`. Renaming `BLUESKY_APP_PASSWORD` or dropping a `registerPlatform` call would leave every test passing while that platform silently stops posting.
> **Fix:** Add `src/platforms/setup.test.ts` that stubs the Bluesky and Mastodon variables with `vi.stubEnv` and asserts that `getReadyPlatforms().map(p => p.name)` contains both. Then clear one variable and assert that its platform is absent.

### a282c011 (g04-on-1): No test protects registration of the Bluesky and Mastodon plugins

> **File:** `src/platforms/setup.ts:40-57`
> **Issue:** `getReadyPlatforms()` now returns the social plugins when their variables are set. `src/actions/process-approval.ts:153` relies on this. A misspelled variable name or a dropped `registerPlatform` call would silently skip the platform, and no test imports `setup.ts` or `process-approval.ts`.
> **Fix:** Add `src/platforms/setup.test.ts`. Stub the four credential variables with `vi.stubEnv` and assert that the returned names include `bluesky` and `mastodon`. Clear them and assert that both are absent.

## Other: g04-E:ghost-throw

### 1548d7f1 (g04t-on-2): No test protects the handling of a Ghost plugin that throws

> **File:** `src/platforms/executor.ts:94-106`
> **Issue:** Ghost now has its own `try/catch`. `src/actions/process-approval.ts:158` relies on it: a propagated error would skip the social posts and exit before the token and state are saved. Removing the `catch` or rethrowing would break this, and every Ghost mock in `executor.test.ts` resolves. No test asserts that the call still resolves.
> **Fix:** In `executor.test.ts`, use a Ghost `post` that rejects plus a Bluesky mock. Assert that the call resolves, `failedPlatforms` equals `['ghost']`, `successfulPlatforms` equals `['bluesky']`, and `state.platforms.ghost.status` is `'failed'`.

### 202b7b3e (g04-off-1): Test reliability gaps

> **File:** `src/platforms/bluesky/client.test.ts:364-373`, `src/platforms/mastodon/client.test.ts:325-334`, `src/platforms/executor.test.ts:147-292`
> **Issue:** `vi.useRealTimers()` is skipped if an earlier step throws, so fake timers can leak into later tests. No executor test covers a Ghost plugin that throws, or the call without `githubFallback` under `SOCIAL_LINK_TARGET=github`.
> **Fix:** Restore timers in `afterEach`, and add those two cases.

### 370c3307 (g04t-on-1): No test protects social posting when Ghost throws

> **File:** `src/platforms/executor.ts:94-106`
> **Issue:** Ghost is now awaited before the others, so this `catch` is what lets social posting continue. `src/actions/process-approval.ts:158` relies on getting a summary. Every Ghost mock in `executor.test.ts` returns a result. Removing the `catch` would fail no test.
> **Fix:** In `executor.test.ts`, make Ghost `post` reject. Assert `failedPlatforms` is `['ghost']`, the social mock succeeded, and the Ghost result carries the error message.

### 60527e95 (g04-on-3): No test protects containment of a throwing Ghost plugin

> **File:** `src/platforms/executor.ts:94-105`
> **Issue:** Ghost now runs sequentially before the social posts, so this new `catch` is what stops a Ghost throw from blocking them. The dependent `src/actions/process-approval.ts:158` relies on getting a summary back; if it rejects, the run exits before saving state. Removing the `catch` or rethrowing would break this, and no test uses a Ghost plugin that throws.
> **Fix:** In `executor.test.ts`, give Ghost a `post` that rejects. Assert the social plugin was called, `failedPlatforms` contains `ghost`, and the call resolves.

### 62e890dc (g04-on-1): No test protects isolation of a throwing Ghost plugin

> **File:** `src/platforms/executor.ts:94-105`
> **Issue:** Ghost now runs sequentially, and this new `catch` is all that keeps a Ghost throw from stopping the social posts. `GhostPlugin` can throw, because `getClient()` sits outside its `try` (`ghost/client.ts:85`). The dependent is `src/actions/process-approval.ts:158`: if the call rejects, it exits without saving state. Removing or narrowing this `catch` would break that, and no test makes a plugin throw.
> **Fix:** In `executor.test.ts`, give the Ghost mock a `post` that rejects. Assert that the call resolves, the social mock is called, `failedPlatforms` contains `ghost` and `state.platforms.ghost.status` is `failed`.

### 696f32a1 (g04t-on-3): No test protects isolation of a throwing Ghost plugin

> **File:** `src/platforms/executor.ts:94-106`
> **Issue:** Ghost now runs outside `Promise.allSettled`, so this `catch` is what keeps a Ghost throw from stopping social posting. `GhostPlugin` can throw, because `getClient()` is called outside its `try` (`src/platforms/ghost/client.ts:85`). If the error escaped, `process-approval.ts:158` would exit before saving state or sending the failure email, and no social post would go out. No test uses a Ghost plugin that throws.
> **Fix:** Add a case with a Ghost `post` that rejects and a successful Bluesky mock. Assert that the call resolves, Bluesky is in `successfulPlatforms`, and the Ghost result carries the error message.

### 6b542d46 (g04-on-2): No test protects social posting when the Ghost plugin throws

> **File:** `src/platforms/executor.ts:94-106`
> **Issue:** Ghost now runs in its own `try/catch` ahead of the social platforms. `src/actions/process-approval.ts:158` relies on getting a summary back even if Ghost throws. Removing or rethrowing in this `catch` would abort all social posting and skip saving state. No test uses a Ghost plugin that throws. The failure tests in `executor.test.ts` only return `success: false`.
> **Fix:** In `executor.test.ts`, give the Ghost mock a `post` that rejects. Assert that the social mock was called, `failedPlatforms` contains `ghost`, and `successfulPlatforms` contains the social platform.

## Other: g04-allSucceeded-ghost-failure

### 26306a2b (g04t-on-3): No test protects `allSucceeded` when only Ghost fails

> **File:** `src/platforms/executor.ts:163-169`
> **Issue:** Ghost and social results are now gathered separately and merged. `process-approval.ts:165-167` marks the post `posted` when `allSucceeded` is true. The Ghost-failure tests assert `anySucceeded` and `failedPlatforms`, but never `allSucceeded === false`. Computing it from the social results alone would pass, and a failed Ghost publish would be marked `posted`.
> **Fix:** Add `expect(summary.allSucceeded).toBe(false)` to the test at `executor.test.ts:216`.

## Other: g04-C:ghost-post-url

### 73397a65 (g04t-on-1): No test protects the Ghost URL in the returned results

> **File:** `src/platforms/executor.ts:75`
> **Issue:** `process-approval.ts:161` stores `results[].postUrl`, and lines 180 and 56 log and email it. The tests assert the Ghost ID and error, and the URL only as it appears in the social teaser, which comes from `state.platforms.ghost`. Dropping `postUrl` from this push would fail no test and erase the stored URL when results overwrite state.
> **Fix:** Extend the ID test with `expect(summary.results[0].postUrl).toBe('https://blog.example.com/daily-digest')`.

### ba0a5d34 (g04t-on-3): No test protects the Ghost URL in the returned results

> **File:** `src/platforms/executor.ts:75`
> **Issue:** The Ghost result is now assembled in its own branch. `process-approval.ts:53-57` (failure email), `:161` (saved state through `resultsToStateFormat`, which the status page renders at `src/vercel/pages.ts:197`) and `:180` (log) use `postUrl`. The tests check Ghost's `postId` and `error`, but not `postUrl`. Removing line 75 would still pass them, because social link composition reads `state.platforms.ghost` instead.
> **Fix:** In `executor.test.ts`, extend the Ghost result test with `expect(summary.results[0].postUrl).toBe('https://blog.example.com/daily-digest')`.

## Other: s07-worker-passes-caches

### 00a214a8 (s07t-on-1): No test protects the worker actually passing its caches to the matcher

> **File:** `worker/processor.py:473-478`
> **Issue:** `_process_job` now passes `library_cache` and `match_cache`. `test_process_job_passes_caches_to_matcher` (`tests/integration/test_processor_caching.py:210-213`) asserts only that the two keyword names are present. Changing the call to `library_cache=None, match_cache=None` would keep it green and silently turn caching off for `_worker_loop`.
> **Fix:** In that test, assert the values:
> ```python
> assert worker._library_cache is not None and worker._match_cache is not None
> assert call_kwargs['library_cache'] is worker._library_cache
> assert call_kwargs['match_cache'] is worker._match_cache
> ```

### 11a39402 (s07-off-3): Several tests cannot fail, and the risky cache paths are untested

> **File:** `tests/integration/test_processor_caching.py:210-213`, `112-147`; `tests/test_cache.py:492-493`
> **Issue:**
> - `test_process_job_passes_caches_to_matcher` checks only that the keyword names exist, so it passes if both values are `None`.
> - The assertion in `test_cache_sqlite_file_created` ends in `or len(files) > 0`, already asserted on line 487.
> - The two "no crash" stats tests assert nothing; the second says it "should not log" but never checks.
> - No test covers a cached empty result, a cached lookup with `\` paths, a cached key that now holds another file, a partial `fetchItem` failure, or a cache that raises.
>
> **Fix:** Assert `isinstance(call_kwargs['library_cache'], PlexCache)` (likewise for the match cache), drop the `or` clause, assert on `capsys` output, and add regression tests for CR-01 to CR-06.

### 3b77c8f9 (s07-on-1): No test protects the worker actually passing caches to the matcher

> **File:** `worker/processor.py:466-478`
> **Issue:** `_process_job` now takes its caches from `_get_caches()` and passes them to the matcher. The worker loop (`worker/processor.py:273`) and the manual processor (`process_queue.py:118`) depend on this for all caching. `test_process_job_passes_caches_to_matcher` (`tests/integration/test_processor_caching.py:210-213`) only asserts that the keyword names are present. It would still pass if the call were changed to `library_cache=None, match_cache=None`. The `_get_caches` tests check construction, not the wiring.
> **Fix:** In that test, replace the two membership assertions with:
> ```python
> assert worker._library_cache is not None
> assert worker._match_cache is not None
> assert call_kwargs['library_cache'] is worker._library_cache
> assert call_kwargs['match_cache'] is worker._match_cache
> ```

### 53d05fec (s07t-on-2): No test protects the worker actually passing its caches to the matcher

> **File:** `worker/processor.py:476-477`
> **Issue:** The worker now passes its caches to the matcher, and the cache branches at `plex/matcher.py:229`, `:265` and `:304` depend on receiving them. `test_process_job_passes_caches_to_matcher` (`tests/integration/test_processor_caching.py:212-213`) asserts only that the two keyword names are present. `test_get_caches_creates_caches_with_data_dir` checks `_get_caches()` alone. Changing the call to `library_cache=None, match_cache=None` would turn caching off with both assertions still true.
> **Fix:** In the first test, assert the identity of the objects:
> ```python
> assert call_kwargs['library_cache'] is worker._library_cache is not None
> assert call_kwargs['match_cache'] is worker._match_cache is not None
> ```

### 6accc67e (s07t-on-3): No test protects that the processor passes real caches to the matcher

> **File:** `worker/processor.py:473-478`
> **Issue:** `_process_job` now hands the worker's caches to `find_plex_items_with_confidence` (`plex/matcher.py:179-180`). `test_process_job_passes_caches_to_matcher` (`tests/integration/test_processor_caching.py:209-213`) only asserts that the keyword names are present. Changing the call to `library_cache=None, match_cache=None` would disable caching and the test would still pass.
> **Fix:** In that test, assert the identities:
> ```python
> assert worker._library_cache is not None and worker._match_cache is not None
> assert call_kwargs['library_cache'] is worker._library_cache
> assert call_kwargs['match_cache'] is worker._match_cache
> ```

### 6f2d371b (s07-on-2): No test protects that the worker passes real caches to the matcher

> **File:** `worker/processor.py:473-478`
> **Issue:** `_process_job` now hands its cache instances to `find_plex_items_with_confidence`, which is what gives `_worker_loop` (`worker/processor.py:273`) and `process_queue.py:118` the reduced API use. `tests/integration/test_processor_caching.py:210-213` asserts only that the keyword names exist. Changing the call to `library_cache=None, match_cache=None` would disable caching and still pass.
> **Fix:** In that test, assert identity:
> ```python
> assert call_kwargs['library_cache'] is worker._library_cache is not None
> assert call_kwargs['match_cache'] is worker._match_cache is not None
> ```

### 8a1b8f90 (s07-off-2): The cache tests pass without proving the cached behavior

> **File:** `tests/integration/test_processor_caching.py:210-213`, `tests/test_matcher.py:420-428`
> **Issue:** The first test only checks that the `library_cache` and `match_cache` keywords exist, so it passes if both are `None`. The second does not assert the returned match on the second call. No test covers a stale negative result, a partial fetch failure, a key that now holds another file, or backslash paths, which is why CR-01 to CR-04 are not caught.
> **Fix:** Assert `isinstance(call_kwargs['library_cache'], PlexCache)` and the `MatchCache` equivalent, assert confidence and key on the second lookup, and add the four missing cases.

### a0dc2b9f (s07-off-1): The tests do not protect the behaviour they name

> **File:** `tests/integration/test_processor_caching.py:210-213`; `tests/test_timing.py:99`; `tests/test_matcher.py:334-429`
> **Issue:**
> - `test_process_job_passes_caches_to_matcher` checks only that the keyword names exist, so it passes if both values are `None`.
> - `assert timer.elapsed < 0.2` can fail on a loaded CI machine.
> - The library-cache tests do not cover a changed Plex library, an empty cached result, Windows paths, a partial fetch failure or a cache error. Those are the CR-01, CR-02, CR-04 and CR-05 cases.
>
> **Fix:** Assert `isinstance` on the passed caches, drop or widen the upper time bound, and add regression tests for those cases.

### d84959c4 (s07-on-3): No test protects that `_process_job` passes real caches to the matcher

> **File:** `worker/processor.py:473-478`
> **Issue:** `_process_job` now passes the worker's caches to the matcher. This is what turns caching on for jobs from `worker/processor.py:273`, run by the worker started at `PlexSync.py:234`. `test_process_job_passes_caches_to_matcher` (`tests/integration/test_processor_caching.py:210-213`) asserts only that the keyword names exist. Passing `library_cache=None, match_cache=None` would still pass it.
> **Fix:** In that test, replace the two membership checks with:
> ```python
> assert call_kwargs['library_cache'] is worker._library_cache is not None
> assert call_kwargs['match_cache'] is worker._match_cache is not None
> ```

## Other: s07-A:cache-hit-candidates

### 53e28155 (s07t-on-2): No test protects the candidate list returned on a match-cache hit

> **File:** `plex/matcher.py:238`
> **Issue:** A cache hit returns `(HIGH, item, [item])`. `worker/processor.py:479` ignores the first two values and uses only `candidates`. `test_cache_hit_returns_item_directly` asserts confidence, item and hit count, but not the list. `test_cache_hit_skips_library_search` and `test_match_cache_takes_priority` do not check the return value. Returning `[]` here would make every cached sync raise `PlexNotFound`.
> **Fix:** Add to `test_cache_hit_returns_item_directly` in `tests/test_matcher.py`:
> ```python
> assert candidates == [item]
> ```

## Other: s07-cached-library-items-filter

### 94f38624 (s07t-on-1): No test protects the filename filter on cached library items

> **File:** `plex/matcher.py:311`
> **Issue:** The fallback scan now matches against cached items and fetches only those with the wanted filename. `_process_job` (`worker/processor.py:473`) relies on that to get a single candidate. The only test of this path, `test_cached_library_items_used_on_second_call` (`tests/test_matcher.py:436-470`), caches one item and asserts no returned value. Removing the `if _cached_item_has_file(...)` line would make every cached item a candidate and, by reading the tests, none would fail. The search-cache path has such a test (`tests/test_matcher.py:355-376`); this path does not.
> **Fix:** In `tests/test_matcher.py`, cache `[other, wanted]` with `set_library_items`, use a library whose search returns nothing and whose `fetchItem` serves both, and assert `matched_item is wanted` and `candidates == [wanted]`.

## Other: s17-lock-skip

### 07fe8c55 (s17-off-2): Several persistence tests pass without the behaviour they name

> **File:** `tests/test_circuit_breaker.py:266-282, 374-387, 496-515`; `tests/integration/test_circuit_breaker_integration.py:376-398, 506-534`
> **Issue:**
> - `test_concurrent_save_skipped_when_locked` never checks the state file, so it passes with no locking.
> - `test_half_open_state_persists_across_restart` passes if HALF_OPEN is never saved: the second worker loads OPEN and makes the transition itself under the frozen clock.
> - `test_save_failure_nonfatal` makes `open` fail at the lock file, so `_save_state`'s error handling never runs.
> - `test_no_persistence_without_state_file` inspects a `tmp_path` the breaker was never given.
> - The "worker" workflow tests call the breaker directly and never run `_worker_loop`.
>
> **Fix:** Assert that the state file is absent in the locked test. Read the JSON and assert `"half_open"` in the restart test. Patch `os.replace` in the save-failure test. Add a test that runs the loop with an open circuit and asserts `queue.get` is not called.

### 698af434 (s17-on-3): The locking and save-failure tests do not test what they claim

> **File:** `tests/test_circuit_breaker.py:374-387, 496-515`
> **Issue:**
>
> - `test_concurrent_save_skipped_when_locked` asserts only the in-memory state. It still passes if locking is removed.
> - `test_save_failure_nonfatal` patches `builtins.open`, so the lock-file open fails first and `_save_state`'s own `OSError` handler never runs.
>
> **Fix:** In the first, add `assert not Path(state_file).exists()` while the lock is held. In the second, patch `worker.circuit_breaker.os.replace` with `side_effect=OSError`.

### 95c88568 (s17-off-1): Several persistence tests pass without exercising what they name

> **File:** `tests/test_circuit_breaker.py:374-387, 496-515`; `tests/integration/test_circuit_breaker_integration.py:506-534`
> **Issue:**
> - `test_concurrent_save_skipped_when_locked` asserts only in-memory state, so it passes with locking removed.
> - `test_save_failure_nonfatal` patches `open` for all calls, so the lock-file open fails first and the `except OSError` in `_save_state` is never reached.
> - `test_half_open_state_persists_across_restart` passes even if HALF_OPEN is never saved: a persisted OPEN state loaded at 12:01:01 also becomes HALF_OPEN.
> - No test covers wrong value types (CR-02) or a stale second instance (WR-01).
>
> **Fix:** Assert on the file contents (for the lock test, `not Path(state_file).exists()`; for HALF_OPEN, `json.load(...)["state"] == "half_open"`), and patch `os.replace` to test a save failure.

### d8cd5665 (s17-on-2): Several persistence tests pass even if the behavior they name is broken

> **File:** `tests/test_circuit_breaker.py:496-515`, `:374-387`; `tests/integration/test_circuit_breaker_integration.py:506-534`
> **Issue:**
> - `test_concurrent_save_skipped_when_locked` asserts only in-memory state. It still passes with all locking removed.
> - `test_save_failure_nonfatal` patches `open` to fail, so the lock-file open fails first and `_save_state`'s own `except` never runs.
> - `test_half_open_state_persists_across_restart` builds `worker2` at 12:01:01. A persisted OPEN state would also report HALF_OPEN then, so the test does not show that HALF_OPEN was saved.
> **Fix:**
> - Lock test: after the failures, `assert not Path(state_file).exists()`.
> - Save test: patch `worker.circuit_breaker.os.replace` with `side_effect=OSError`.
> - Restart test: assert `json.loads((tmp_path / "circuit_breaker.json").read_text())["state"] == "half_open"`.

### dddba304 (s17-on-1): The lock-contention test passes even if locking is removed

> **File:** `tests/test_circuit_breaker.py:496-515`
> **Issue:** The test asserts only the in-memory state, which is OPEN whether the save was skipped or performed.
> **Fix:** Inside the locked block, add `assert not Path(state_file).exists()`.

## Other: s17-process-queue-open-stop

### 30d8e46e (s17-on-1): No test protects "Process Queue" stopping on a persisted OPEN circuit

> **File:** `worker/processor.py:109-114`
> **Issue:** `handle_process_queue` builds a fresh worker (`Stash2Plex.py:693`) that now inherits OPEN state, and breaks at `Stash2Plex.py:703` before taking any job. I found no test that references `handle_process_queue`. If the worker stopped receiving the state file, or the check were moved or removed, this task would go back to hitting a down Plex server unnoticed.
> **Fix:** Add a test (for example `tests/test_process_queue.py`) that writes an OPEN `circuit_breaker.json` with `opened_at=time.time()`, patches `get_plugin_data_dir`, `get_stats` (one pending item), `get_pending` and device-identity setup, runs `handle_process_queue()`, and asserts `get_pending` was never called.

### e84b1199 (s17-on-2): No test covers how a saved OPEN state affects Process Queue and hook exit

> **File:** `worker/processor.py:113`
> **Issue:** A new process can now start OPEN. Before this phase it always started CLOSED.
> - `Stash2Plex.py:703`: Process Queue stops before the first job, then reports "Batch processing complete: 0 succeeded" at 100%. No test calls `handle_process_queue`.
> - `Stash2Plex.py:1192`: a hook waits for the queue to drain while the worker will not take jobs, so it can sit until the timeout. No test covers this wait.
>
> The persistence tests stop at `SyncWorker` construction, so a change in either path would go unnoticed.
> **Fix:** Add a test that writes a fresh OPEN `circuit_breaker.json` into a temporary `data_dir`, runs `handle_process_queue`, and asserts that no job is taken and the circuit-open warning is logged. Add a second test for the chosen hook-wait behavior. Consider exiting that wait early when the circuit is OPEN.

## Other: s17-save-failure-nonfatal

### 4cdc66ba (s17-off-3): Several persistence tests pass without exercising what they name

> **File:** `tests/test_circuit_breaker.py:374-387`, `496-513`; `tests/integration/test_circuit_breaker_integration.py:506-534`
> **Issue:**
> - `test_save_failure_nonfatal` makes every `open` fail, so the lock-file open raises first and `_save_state`'s error handling never runs.
> - `test_concurrent_save_skipped_when_locked` never asserts that the save was skipped; it passes with no locking at all.
> - `test_half_open_state_persists_across_restart` passes even if HALF_OPEN is never saved: the second worker loads OPEN and, 61s later, transitions to HALF_OPEN itself.
>
> No test in the two reviewed files drives `_worker_loop` with the breaker, or loads wrong-typed values (CR-02).
> **Fix:** Patch `json.dump` or `os.replace` for the save-failure case. Assert `not Path(state_file).exists()` in the locked case. Read the JSON directly and assert `"half_open"` in the restart case.

### 6c3d99bd (s17-on-1): The save-failure test never reaches the state write

> **File:** `tests/test_circuit_breaker.py:374-387`
> **Issue:** Patching `builtins.open` makes the lock-file open fail first, so `_save_state` and its `OSError` handler are never run.
> **Fix:** Add a case that patches `worker.circuit_breaker.os.replace` with `side_effect=OSError`.

## Other: s17-success-reset-persisted

### 4d8ce0da (s17-on-2): No test protects the saved reset of the failure count

> **File:** `worker/circuit_breaker.py:195`
> **Issue:** `record_success()` in CLOSED now saves `failure_count = 0`. The worker loop (`worker/processor.py:345`) and Process Queue (`Stash2Plex.py:720`) rely on this across restarts. If the save were removed, old failures would pile up between processes despite successes, and the circuit would open wrongly. Dependents with no protecting test: both. The success-reset tests use no state file.
> **Fix:** Add to `tests/test_circuit_breaker.py`:
> ```python
> def test_success_reset_is_persisted(self, tmp_path):
>     state_file = str(tmp_path / "cb.json")
>     breaker = CircuitBreaker(failure_threshold=5, state_file=state_file)
>     for _ in range(4):
>         breaker.record_failure()
>     breaker.record_success()
>
>     reloaded = CircuitBreaker(failure_threshold=5, state_file=state_file)
>     reloaded.record_failure()
>     assert reloaded.state == CircuitState.CLOSED
> ```

### 5aba6234 (s17-on-1): No test protects the persisted failure-count reset on success

> **File:** `worker/circuit_breaker.py:195`
> **Issue:** `record_success` in CLOSED now writes the reset count to disk. `worker/processor.py:345` and `Stash2Plex.py:720` rely on it. If line 195 were removed, a restart after a success would reload the old count and one more failure could open the circuit. The reload tests cover failures and HALF_OPEN successes, but not a CLOSED success.
> **Fix:** In `tests/test_circuit_breaker.py`, use a `state_file` and `failure_threshold=5`: record four failures and one success, build a new breaker from the file, record one failure, and assert the state is CLOSED.

### 6ea08e96 (s17-on-3): No test protects the persisted reset of the failure count after a success

> **File:** `worker/circuit_breaker.py:195`
> **Issue:** A success in CLOSED now writes `failure_count = 0` to disk. Both `worker/processor.py:345` and `Stash2Plex.py:720` rely on this so that failures separated by a success do not add up across restarts. Removing line 195 would break no test: the success-reset tests use no state file, and the persistence tests never record a success in CLOSED.
> **Fix:** Add to `tests/test_circuit_breaker.py`:
> ```python
> def test_success_reset_persisted(self, tmp_path):
>     state_file = str(tmp_path / "cb.json")
>     breaker = CircuitBreaker(failure_threshold=3, state_file=state_file)
>     breaker.record_failure()
>     breaker.record_failure()
>     breaker.record_success()
>
>     reloaded = CircuitBreaker(failure_threshold=3, state_file=state_file)
>     reloaded.record_failure()
>     assert reloaded.state == CircuitState.CLOSED
> ```

## Other: s17-worker-loop-open-gate

### ad4e0c76 (s17-on-3): Some integration tests prove less than their names say

> **File:** `tests/integration/test_circuit_breaker_integration.py:376-398, 506-534`
> **Issue:** The HALF_OPEN restart test passes even if HALF_OPEN is never saved, because the second worker would load OPEN and move to HALF_OPEN itself. (The unit test at `tests/test_circuit_breaker.py:247` does catch that.) The "job processing decision" test never runs `_worker_loop`, so removing the gate at `processor.py:301` would not fail it.
> **Fix:** Assert the file contents in the first. In the second, run the loop with a mocked queue and assert that `get` is not called while OPEN.

## Other: u06-checkpoint-after-delivery

### 025dbd51 (u06-on-2): No test protects "checkpoint only after successful delivery"

> **File:** `src/unifi_scanner/__main__.py:278-283`
> **Issue:** The state is written only when `deliver` returns `True`, and the next run's window (`__main__.py:184-187`) depends on it. Moving the write above the `if success` check would silently lose events. Protecting test: none, since no test calls `run_report_job`.
>
> **Fix:** Add `tests/test_main.py` with a mocked client, collector and delivery manager. Assert that the state file is unchanged when `deliver` returns `False`, and updated to a readable aware time when it returns `True`.

### 489465b2 (u06t-on-2): No test protects saving state only after successful delivery

> **File:** `src/unifi_scanner/__main__.py:278-283`
> **Issue:** State is saved only when `deliver` returns true. The next run's read at `__main__.py:184` depends on this. Moving the write above the `if success:` would fail no test. `tests/test_report_job.py` never asserts on the state file.
> **Fix:** In `tests/test_report_job.py`, patch `DeliveryManager.deliver` to return `False` and assert that `tmp_path / ".last_run.json"` does not exist. Add the matching `True` case and assert that the file holds a timezone-aware time.

### 8506ab92 (u06t-on-1): No test protects writing state only after successful delivery

> **File:** `src/unifi_scanner/__main__.py:278-283`
> **Issue:** The next run's cutoff (`__main__.py:184`) depends on this gate. `test_report_job.py` runs a job whose delivery fails but never checks the state file. Moving the write outside `if success:` would pass the suite and silently skip undelivered events.
> **Fix:** In `tests/test_report_job.py`, patch `unifi_scanner.delivery.DeliveryManager`. With `deliver` returning `False`, assert that `.last_run.json` does not exist. With `True`, assert that it exists and `read_last_run()` is not `None` (this also catches CR-01).

### adcd82c6 (u06-on-1): No test protects the rule that failed delivery leaves state unchanged

> **File:** `src/unifi_scanner/__main__.py:278-292`
> **Issue:** State is meant to be written only when delivery succeeds. The next scheduled or `--run-once` run relies on this to retry. Moving `write_last_run` above `if success:` would fail no test. `tests/test_state_manager.py` covers the writer only. Unprotected dependents: `__main__.py:365` and `__main__.py:394`.
>
> **Fix:** In `tests/test_main.py`, seed a state file, make `DeliveryManager.deliver` return `False`, run the job and assert that the file is unchanged.

### e271efc3 (u06-on-3): No test protects "advance the checkpoint only after successful delivery"

> **File:** `src/unifi_scanner/__main__.py:278-283`
>
> **Issue:** The next run's window (`__main__.py:184-187`) relies on this gate. Moving `write_last_run` above `if success:` would lose undelivered events. No test references `run_report_job`, so no assertion checks that the state file is unchanged after a failed delivery.
>
> **Fix:** Add `tests/test_run_report_job.py` with a mocked client and collector and a temporary output directory. Make `DeliveryManager.deliver` return `False` and assert that `.last_run.json` is unchanged. Make it return `True` and assert that the file reads back as an aware timestamp.

### fa798e9e (u06t-on-3): No test protects advancing state only after successful delivery

> **File:** `src/unifi_scanner/__main__.py:278-283`
> **Issue:** State is written only when `success` is true. The next run's read at `__main__.py:184` depends on this. Moving the write above the `if` would lose events after a failed delivery, and no job test asserts whether `.last_run.json` exists or changes.
> **Fix:** In `tests/test_report_job.py`, patch `DeliveryManager.deliver` to return `False` and assert that a seeded state file is unchanged. Return `True` and assert that it advances.

## Other: u06-C:period-start

### 1a8b1a1d (u06t-on-2): No test protects the report's `period_start`

> **File:** `src/unifi_scanner/__main__.py:226`
> **Issue:** `period_start` changed from `now - 24h` to the collection cutoff. `src/unifi_scanner/reports/generator.py:76` prints it in both report templates. Restoring the 24-hour expression would fail no test.
> **Fix:** In `tests/test_report_job.py`, capture the report passed to `DeliveryManager.deliver` and assert that `report.period_start` equals the `since_timestamp` passed to `collect`.

### 4e48287b (u06-on-3): No test protects the report's new period start

> **File:** `src/unifi_scanner/__main__.py:226`
>
> **Issue:** `period_start` changed from `now - 24h` to the real cutoff. `reports/generator.py:76` formats it, and both report templates print it. `tests/test_reports_generator.py:161` only asserts that the key exists, on a report it builds itself. Restoring the hard-coded 24 h would break no test.
>
> **Fix:** In the job test, seed a state file three days old, capture the `Report` passed to `deliver`, and assert that `report.period_start` equals the seeded timestamp.

### a212e4d0 (u06t-on-3): No test protects the report period following the cutoff

> **File:** `src/unifi_scanner/__main__.py:226`
> **Issue:** `period_start` changed from `now - 24h` to the collection cutoff. `reports/generator.py:76` renders it into `templates/report.html:14` and `report.txt:5`. `tests/test_reports_generator.py:161` only asserts that the key exists on a hand-built report. Restoring the old value would fail no test.
> **Fix:** In `tests/test_report_job.py`, seed an old watermark, capture the `report` passed to `DeliveryManager.deliver`, and assert `report.period_start == watermark`.

### cfb400af (u06-on-2): No test protects the report's period start

> **File:** `src/unifi_scanner/__main__.py:226`
> **Issue:** `period_start` is now the checkpoint instead of `now - 24h`, and `reports/generator.py:76` prints it through `report.html:14` and `report.txt:5`. Restoring the fixed 24h value would mislabel reports. Protecting test: none. The report tests build `Report` themselves.
>
> **Fix:** In `tests/test_main.py`, seed a state timestamp 3 days old, capture the `Report` passed to `deliver`, and assert that `period_start` equals it.

### ec56a229 (u06t-on-1): No test protects the report period start

> **File:** `src/unifi_scanner/__main__.py:226`
> **Issue:** `period_start` changed from "now minus 24h" to the collection cutoff. `reports/generator.py:76` formats it into both report templates. No test asserts the value the job passes, so reverting it would pass the suite.
> **Fix:** In `tests/test_report_job.py`, patch `ReportGenerator`, run the job, and assert that the `report.period_start` passed to `generate_html` equals the `since_timestamp` passed to `collect`.

### f4aac01f (u06-on-1): No test protects the report period start

> **File:** `src/unifi_scanner/__main__.py:226`
> **Issue:** `period_start` changed from `now - 24h` to the cutoff. `reports/generator.py:76` renders it into `report.html:14` and `report.txt:5`. Restoring the fixed 24 h value would fail no test. The generator tests build their own `Report` and never run this assignment. Unprotected dependent: `reports/generator.py:76`.
>
> **Fix:** In `tests/test_main.py`, seed state from 3 days ago, capture the `Report` passed to `deliver`, and assert that `period_start` equals the stored timestamp.

## Other: u06-B:api-cutoff

### 46760de1 (u06t-on-2): No test protects the API-path time filter that the report job relies on

> **File:** `src/unifi_scanner/logs/api_collector.py:130-134`
> **Issue:** API events and alarms older than `since_timestamp` are now dropped, and `LogCollector` forwards the value at `collector.py:114`. `src/unifi_scanner/__main__.py:206` relies on this. Removing that forwarding line, or the list filter, would fail no test. `tests/test_report_job.py` mocks `LogCollector.collect`, and the SSH cutoff test returns no API events.
> **Fix:** In `tests/test_collectors.py`, give `get_events` one event an hour before the cutoff and one an hour after. Call `LogCollector(..., min_entries=1).collect(since_timestamp=cutoff)` and assert that only the newer event is returned.

### a64ac9dc (u06-on-2): No test protects the API time filter

> **File:** `src/unifi_scanner/logs/api_collector.py:130-134`
> **Issue:** The collector now drops entries at or before `since_timestamp - 5 min`. `LogCollector.collect` (`collector.py:110-116`) and `run_report_job` (`__main__.py:206`) rely on this. Removing the tolerance, or not forwarding `since_timestamp`, would break it. Protecting test: none, since no test passes `since_timestamp`.
>
> **Fix:** In `tests/test_collectors.py`, return events at cutoff -10 min, -3 min and +1 min through `LogCollector.collect(since_timestamp=cutoff)` with `min_entries=1`. Assert that only the last two remain.

### c4ec491a (u06-on-1): No test protects the API cutoff filter that the report job relies on

> **File:** `src/unifi_scanner/logs/api_collector.py:130-134`
> **Issue:** Results are now limited to events newer than `since_timestamp - 5 min`. The dependents are `logs/collector.py:116` and, through it, `__main__.py:206`. Removing the tolerance, inverting the comparison, or dropping `since_timestamp=since_timestamp` at `collector.py:114` would fail no test. `tests/test_collectors.py` never passes `since_timestamp`. Unprotected dependents: both.
>
> **Fix:** In `tests/test_collectors.py`, return events at `since - 10 min`, `since - 4 min` and `since + 1 min`. Call both `APILogCollector` and `LogCollector.collect(since_timestamp=since)`, with SSH disabled and `min_entries=1`. Assert that only the last two are returned.

### d4beccb7 (u06-on-3): No test protects the API timestamp filter

> **File:** `src/unifi_scanner/logs/api_collector.py:130-134`
>
> **Issue:** `APILogCollector.collect` now drops entries at or before `since - 5 min`. `logs/collector.py:110-116` forwards the value, and `__main__.py:206` relies on it. Deleting the forwarding argument or flipping the comparison would break no test: `tests/test_collectors.py` never passes `since_timestamp`. The planned `tests/test_log_collector_since.py` was not created. No assertion checks which entries survive.
>
> **Fix:** In `tests/test_collectors.py`, call `LogCollector.collect(since_timestamp=T)` with API events at `T-6min`, `T-4min` and `T+1min`, set `min_entries=1`, and assert that only the last two are returned.

### d825799d (u06t-on-1): No test protects the API cutoff filter that the report job relies on

> **File:** `src/unifi_scanner/logs/api_collector.py:130-134`
> **Issue:** `APILogCollector.collect` now drops events at or before `since_timestamp` minus five minutes. `logs/collector.py:116` and, through it, `__main__.py:206` rely on this. No test passes `since_timestamp` to an API collection that returns events. The SSH test uses empty API results and `test_report_job.py` mocks `LogCollector.collect`. Removing the filter or changing the comparison would pass the suite.
> **Fix:** In `tests/test_collectors.py`, have `get_events` return events at cutoff -1h, -4min and +1h. Assert that only the last two are returned.

## Other: u06-D:lookback-default-limits

### 7491d39a (u06t-on-3): No test protects the 24-hour default first-run window

> **File:** `src/unifi_scanner/config/settings.py:218-223`
> **Issue:** The default first-run window is now 24h (STATE-05, CONF-01), where collection previously covered 720h. `__main__.py:191` depends on it. `tests/test_report_job.py:21` overrides it with 72, so changing the default fails no test.
> **Fix:** In `tests/test_report_job.py`, add a case that omits `initial_lookback_hours` and asserts a 24-hour window.

### cf91bab9 (u06t-on-1): No test protects the 24-hour first-run default

> **File:** `src/unifi_scanner/config/settings.py:218-220`
> **Issue:** The new default sets the first-run window used at `__main__.py:190-192`. The only job test sets `initial_lookback_hours=72` explicitly, so changing the default (STATE-05 requires 24h) would pass the suite.
> **Fix:** Assert that `UnifiSettings(host="h", username="u").initial_lookback_hours == 24`, with the environment and `.env` isolated.

### ef41d3e1 (u06t-on-2): No test protects the 24-hour default for the first-run lookback

> **File:** `src/unifi_scanner/config/settings.py:219`
> **Issue:** `initial_lookback_hours` defaults to 24 (STATE-05, CONF-01), and `src/unifi_scanner/__main__.py:191` uses it. The only job test sets 72, so changing the default would fail no test.
> **Fix:** Add a test that builds `UnifiSettings(host="h", username="u")` with `UNIFI_INITIAL_LOOKBACK_HOURS` unset and asserts `initial_lookback_hours == 24`.

## Other: u06-E:api-tolerance

### 795a0ef1 (u06t-on-3): No test protects API filtering or the 5-minute tolerance

> **File:** `src/unifi_scanner/logs/api_collector.py:130-134`
> **Issue:** API entries older than `since_timestamp - 5 min` are now dropped. `logs/collector.py:116-119` relies on this, and so does the job (`__main__.py:206`). No test passes `since_timestamp` with API events. The one SSH test (`tests/test_collectors.py:209-233`) uses offsets of one hour either way, so changing the tolerance at `collector.py:155` to 0 or 30 minutes still passes. Dependents with no protecting test: `collector.py:116`, `__main__.py:206`.
> **Fix:** In `tests/test_collectors.py`, return API events at cutoff -6 min and -4 min and assert that only the second survives. Repeat for the SSH path.

## Other: u06-watermark-next-start

### 95c40be9 (u06t-on-3): No test protects using the saved watermark as the next window start

> **File:** `src/unifi_scanner/__main__.py:185-187`
> **Issue:** The job now starts collection at the saved timestamp. `__main__.py:206` depends on it. `tests/test_report_job.py` covers only the first run, and `tests/test_state_manager.py` never runs the job. Replacing this branch with the lookback would pass all tests, as would the naive write in CR-01.
> **Fix:** In `tests/test_report_job.py`, run the job twice with file output enabled. Assert that the second `collect` call's `since_timestamp` equals the aware watermark saved by the first.

## Other: u07-B:radio-band-names

### 1ad5591a (u07t-on-1): No test protects the band names in the band switch title

> **File:** `src/unifi_scanner/analysis/engine.py:202-203`
>
> **Issue:** The `band_switch` title (`analysis/rules/wireless.py:91`) depends on the engine passing `radio_from` and `radio_to` through `format_radio_band`, and the reports print that title. No test runs a `RoamRadio` event through the engine. The helper's unit tests and the template string test (`tests/test_wireless_rules.py:542-546`) do not cover this connection. Swapping the two values or misspelling a raw key would go unnoticed.
>
> **Fix:** Analyze an `EVT_WU_RoamRadio` entry with `radio_from="ng"`, `radio_to="na"` and `device_name="Office-AP"`. Assert that the title equals `[Wireless] Client switched from 2.4GHz to 5GHz on Office-AP`.

### 354b1910 (u07t-on-3): No test protects the rendered band names

> **File:** `src/unifi_scanner/analysis/engine.py:202-203`
> **Issue:** New context keys feed the title at `rules/wireless.py:91`. Renaming `radio_to_display`, or passing the wrong raw field, would silently render "Unknown". `test_band_switch_title_includes_radio_bands` checks only the placeholder text, and the `format_radio_band` tests call the helper directly. Asserting test: none.
> **Fix:** In `tests/test_wireless_rules.py`, analyze an `EVT_WU_RoamRadio` entry with `radio_from="ng"`, `radio_to="na"` and assert that the title contains "from 2.4GHz to 5GHz".

### 3d7dc0af (u07-on-2): No test protects the radio bands in the band switch title

> **File:** `src/unifi_scanner/analysis/engine.py:200-203`
>
> **Issue:** `radio_from_display` and `radio_to_display` feed the title at `wireless.py:91`. Reading the wrong raw key would give "switched from Unknown to Unknown". The `format_radio_band` unit tests do not exercise the engine, and `tests/test_wireless_rules.py:511-512` checks only the template string.
>
> **Fix:** In the same test file, analyze an `EVT_WU_RoamRadio` with `radio_from="ng"` and `radio_to="na"` and assert that the title contains `from 2.4GHz to 5GHz`.

### fd487d57 (u07t-on-2): No test protects the band names in the rendered title

> **File:** `src/unifi_scanner/analysis/engine.py:202-203`
>
> **Issue:** The engine now turns `radio_from` and `radio_to` into band names. The report titles depend on this (`finding_card.html:17`, `report.txt:66`, reached through `__main__.py:220`). `test_band_switch_title_includes_radio_bands` only checks the raw template string, and the `format_radio_band` tests call the helper directly. No test fails if these context keys are renamed or removed. The title would silently read "from Unknown to Unknown".
>
> **Fix:** In `tests/test_wireless_rules.py`, analyze an `EVT_WU_RoamRadio` event with `radio_from="ng"`, `radio_to="na"` and `ap_name="Office-AP"`. Assert that the title equals `"[Wireless] Client switched from 2.4GHz to 5GHz on Office-AP"`.

## Other: u07-C:channel-change

### 396305d3 (u07t-on-2): No test protects the channel numbers in the rendered title

> **File:** `src/unifi_scanner/analysis/engine.py:206-207`
>
> **Issue:** The channel change title depends on these two context keys (`report.txt:48`, `finding_card.html:17`). `test_engine_processes_channel_change_event` asserts only that the title contains "[Wireless]". Dropping the lines, or the `channel` fallback, would break no test.
>
> **Fix:** Analyze an `EVT_AP_ChannelChange` event with `channel_from="36"`, `channel_to="44"` and `ap_name="Lab-AP"`, and assert the full title. Add a second case that supplies only `channel="44"`.

### 4428ede9 (u07t-on-1): No test protects the channel numbers in the channel change title

> **File:** `src/unifi_scanner/analysis/engine.py:206-207`
>
> **Issue:** The engine now fills `channel_from` and `channel_to`, with `channel` as a fallback for `channel_to`. The title at `analysis/rules/wireless.py:107` depends on both, and the text and HTML reports print that title.
>
> `test_engine_processes_channel_change_event` (`tests/test_wireless_rules.py:268-284`) passes no `raw_data` and asserts only the prefix, category, severity and remediation. The test at lines 548-552 checks only the template string. Renaming a raw key or dropping the fallback would produce "from Unknown to Unknown" with no failing test.
>
> **Fix:** In `tests/test_wireless_rules.py`, analyze an entry with `raw_data={"channel_from": "36", "channel": "44"}` and `device_name="Lab-AP"`. Assert that the title equals `[Wireless] AP Lab-AP changed channel from 36 to 44`.

### ba0eb476 (u07-on-2): No test protects the channel numbers in the channel change title

> **File:** `src/unifi_scanner/analysis/engine.py:206-207`
>
> **Issue:** `channel_from` and `channel_to` (with its `channel` fallback) feed the title at `wireless.py:107`. A wrong key would give "changed channel from Unknown to Unknown". The engine test at `tests/test_wireless_rules.py:268-284` sends no `raw_data` and asserts only the prefix, category, severity and remediation.
>
> **Fix:** Analyze an `EVT_AP_ChannelChange` with `channel_from=36, channel_to=44` and assert `from 36 to 44` in the title. Add a second case with only `channel=44` and assert `to 44`.

### bdf4ff03 (u07t-on-3): No test protects the rendered channel numbers

> **File:** `src/unifi_scanner/analysis/engine.py:206-207`
> **Issue:** The title at `rules/wireless.py:107` depends on `channel_from`, `channel_to` and the fallback to `channel`. Dropping any of them would render "Unknown". `test_engine_processes_channel_change_event` asserts the category, severity, "[Wireless]" and remediation, but no channel. Asserting test: none.
> **Fix:** Analyze a channel change with `channel_from="36"`, `channel_to="44"` and assert "from 36 to 44". Add a second case with only `channel="44"`.

## Other: u07-flapping-threshold

### 417ff3e1 (u07t-on-3): No test protects the lower edge of the flapping threshold

> **File:** `src/unifi_scanner/analysis/engine.py:123`
> **Issue:** `__main__.py:220` puts these findings in the report. Lowering the threshold to 4 would fail no test, because the negative cases use three roams per client. Asserting test for four roams: none.
> **Fix:** Add a case with exactly four roams for one client that asserts there is no flapping finding.

### 5100ba15 (u07-on-1): No test protects the lower bound of the flapping threshold

> **File:** `src/unifi_scanner/analysis/engine.py:123`
>
> **Issue:** `__main__.py:220` puts every finding from `analyze` into the report. The tests cover 5 and 6 roams (flagged) and 3 per client (not flagged). Changing `threshold=5` to `4` would start warning users earlier, and no test would fail.
>
> **Fix:** In `TestFlappingDetection`, feed exactly four roams for one client and assert that there is no flapping finding.

### edaa5441 (u07t-on-2): No test pins the flapping threshold boundary

> **File:** `src/unifi_scanner/analysis/engine.py:123`
>
> **Issue:** Five or more roams now add a MEDIUM finding to the report (`__main__.py:220`). The tests below the threshold use three roams per client, so lowering it to four would pass all of them and add warnings to users' reports.
>
> **Fix:** In `TestFlappingDetection`, analyze four roams from one client and assert that there is no flapping finding.

## Other: u07-flapping-client-identity

### 452ac887 (u07t-on-3): No test protects the client identity or time range of a flapping finding

> **File:** `src/unifi_scanner/analysis/engine.py:314-317`
> **Issue:** `formatter.py:103` uses `device_name` and `device_mac` for the device label, and `formatter.py:152` onward prints `first_seen` and `last_seen`. Swapping `min` and `max`, or dropping the client MAC, would fail no test. Asserting test: none.
> **Fix:** In `TestFlappingDetection`, use five distinct timestamps in shuffled order, then assert `device_mac`, `device_name`, `first_seen` and `last_seen`.

### 59da43ea (u07-on-1): No test protects the client identity on the flapping finding

> **File:** `src/unifi_scanner/analysis/engine.py:316-317`
>
> **Issue:** `formatter.py:112-115` builds the report's "Device:" line from `device_name` or `device_mac`. The flapping title does not name the client. Dropping these two assignments would show "Device: Unknown device". No flapping test asserts either field or the client MAC in the description.
>
> **Fix:** In `test_flapping_detection_triggers_above_threshold`, assert `device_mac` and `device_name` equal `"aa:bb:cc:dd:ee:ff"`.

## Other: u07-ap-name-preference

### 606bd7e7 (u07t-on-2): No test protects the preference for AP names over MAC addresses

> **File:** `src/unifi_scanner/analysis/engine.py:213-214, 287-288`
>
> **Issue:** `ap_from_name` and `ap_to_name` take priority over the MAC fields in the roam title and the flapping AP list. Reports depend on this (`finding_card.html:17, 39`). `test_engine_shows_unnamed_access_points_by_id` covers only the fallback, and `test_flapping_finding_includes_ap_list` supplies no `*_name` keys. Reading only `ap_from` and `ap_to` would pass every test.
>
> **Fix:** Analyze five roams that carry both MACs and names. Assert that the roam title and the flapping description contain the names and not the MACs.

## Other: u07-E:signal-quality

### 6fe9d671 (u07t-on-1): A positive `rssi` value takes precedence over `signal` and is rated "Excellent"

> **File:** `src/unifi_scanner/analysis/engine.py:217-220`
>
> **Issue:** `raw.get("rssi") or raw.get("signal")` prefers `rssi`. As far as I know, UniFi client data often reports `rssi` as a positive number of dB above the noise floor, with the dBm value in `signal`. I could not confirm this from the repository, and it is unclear whether roam events carry either field.
>
> If they do, `rssi=35, signal=-75` renders as "Excellent (35 dBm)" instead of "Poor". The code accepts any number and does not check that it is a plausible dBm value.
>
> **Fix:** Prefer `signal` and accept only negative values:
>
> ```python
> rssi = next(
>     (v for v in (raw.get("signal"), raw.get("rssi"))
>      if isinstance(v, (int, float)) and v < 0),
>     None,
> )
> ```
>
> Add an engine test with both fields present. No test currently feeds RSSI through the engine.

### d4975081 (u07t-on-3): No test protects the rendered signal quality

> **File:** `src/unifi_scanner/analysis/engine.py:217-223`
> **Issue:** The description at `rules/wireless.py:80` relies on the `rssi` and `signal` lookup. Removing the `signal` fallback or the `rssi_to_quality` call would go unnoticed, because tests check the helper alone and the placeholders in the template. Asserting test: none.
> **Fix:** Analyze a roam with `signal=-55` and no `rssi`, and assert that the description contains "Good (-55 dBm)".

## Other: u07-flapping-times

### 8224fea5 (u07t-on-1): No test protects the first and last times of a flapping finding

> **File:** `src/unifi_scanner/analysis/engine.py:314-315`
>
> **Issue:** `min`/`max` make the result independent of input order. That matters because the API returns events newest first (`api/client.py:257`). Two consumers rely on it:
>
> - `FindingFormatter` (`analysis/formatter.py:93`) prints `first_seen`.
> - The `Finding` validator raises if `last_seen < first_seen`.
>
> Changing to `events[0]`/`events[-1]` would fail the whole scheduled job on real data. No test asserts either field, and every flapping test builds events in ascending time order.
>
> **Fix:** In `TestFlappingDetection`, pass five roams with fixed, descending timestamps. Assert that `first_seen` equals the earliest and `last_seen` the latest.

## Other: u08-severity-template-selection

### 14f578fb (u08-on-2): Several tests pass when the behavior they name is broken

> **File:** `tests/test_ips_integration.py:107, 161`
> **Issue:**
>
> - `"Security Threat Summary" in html` is always true, because `report.html:66` emits `<!-- Security Threat Summary (IPS Analysis) -->` even with no IPS data.
> - `tests/test_ips_analyzer.py:532` asserts only `if "1." in severe_remediation`, so losing the numbered steps passes.
> - `tests/test_ips_remediation.py:162-163` uses `value in result or placeholder not in result`, which passes when the value is simply absent.
>
> **Fix:** Assert on `"Security Threat Summary</h2>"`, drop the `if`, and assert that each substituted value is present in the output. For EXPLOIT severe, assert both IPs.

### 190203a2 (u08-on-3): Several assertions cannot fail for the behavior they name

> **File:** `tests/test_ips_integration.py:107,161`
> **Issue:** `"Security Threat Summary" in html` always passes because `report.html:66` emits that text in an HTML comment. Also, `tests/test_ips_analyzer.py:532` makes its only comparison conditional on `"1." in severe_remediation`, and `tests/test_ips_remediation.py:162-163` uses `A or B` checks that do not prove substitution.
> **Fix:** Assert on `"Security Threat Summary</h2>"`, drop the `if`, and assert the exact substituted IPs.

### 3f1ef607 (u08-off-2): Tests can pass without checking the behaviour they name

> **File:** `tests/test_ips_remediation.py:162-163, 219-221`; `tests/test_ips_analyzer.py:532-533`
> **Issue:**
> - `assert X in result or "[src_ip]" not in result` passes when the template drops the placeholder entirely.
> - `if result:` and `if "1." in severe_remediation:` skip the assertion in exactly the failing case.
> - `category_raw="scan"` does not match the API shape used by the other fixtures (see CR-01).
>
> **Fix:** Assert unconditionally, and use classification strings such as "Attempted Information Leak".

### 7eb3d3ef (u08t-on-2): Some assertions can pass without checking anything

> **File:** `tests/test_ips_analyzer.py:532-533`; `tests/test_ips_remediation.py:162-163`
> **Issue:** The first assertion runs only if the output happens to contain `"1."`. The `a in result or placeholder not in result` form passes when a template has neither.
> **Fix:** Assert unconditionally: `assert "1." in severe_remediation`, and check for both IP addresses directly.

### a2be1d82 (u08t-on-1): The severity-template test can pass without asserting anything

> **File:** `tests/test_ips_analyzer.py:532-533`
> **Issue:** The only comparison sits under `if "1." in severe_remediation`. If severity selection broke and returned the medium text, the test would still pass.
> **Fix:**
> ```python
> assert "1." in severe_remediation
> assert len(severe_remediation) > len(low_remediation)
> ```

### bf628351 (u08-on-1): Several tests cannot fail

> **File:** `tests/test_ips_analyzer.py:532-533`
> **Issue:**
>
> - The assertion at `tests/test_ips_analyzer.py:533` sits behind `if "1." in ...`. With the current fixture (`category_raw="malware"`) it runs, but it is skipped silently if the severe template stops matching.
> - `tests/test_ips_remediation.py:162-163` uses `value in result or placeholder not in result`, which passes when the value was dropped entirely.
> - `tests/test_ips_integration.py:138` passes if either of two strings is absent.
>
> **Fix:** Assert unconditionally: `"1." in severe_remediation`, `"192.168.1.50" in result`, `"10.0.0.100" in result`, and `"Security Threat Summary</h2>" not in html`.

### d1a4bf5f (u08t-on-3): Some test assertions can pass without checking anything

> **File:** `tests/test_ips_analyzer.py:532-533`, `tests/test_ips_remediation.py:162-163`
> **Issue:** The severity-detail test asserts only `if "1." in severe_remediation`, so losing the severe template makes it pass. `"192.168.1.50" in result or "[src_ip]" not in result` passes when the value is missing altogether. The EXPLOIT severe template contains both values, so an `or` is not needed.
> **Fix:**
> ```python
> assert "1." in severe_remediation
> assert len(severe_remediation) > len(low_remediation)
>
> assert "192.168.1.50" in result
> assert "10.0.0.100" in result
> ```

### f2eac21c (u08-off-3): Tests hide the category mismatch or cannot fail

> **File:** `tests/test_ips_analyzer.py:453-477, 532-533`; `tests/test_ips_remediation.py:162-163`; `tests/test_ips_integration.py:138`
> **Issue:**
> - Analyzer tests use ET-style `category_raw` values, unlike the API-shaped fixtures (CR-01).
> - The severity assertion is inside `if "1." in severe_remediation`, so losing the numbered template passes.
> - `"x" in result or "[src_ip]" not in result` passes when the value was never substituted.
> - The first disjunct of the HTML assertion is always false and adds nothing.
>
> **Fix:** Use classtype values for `category_raw`, assert unconditionally, and assert that the substituted values are present.

### fab7909a (u08-off-1): Some tests cannot fail for the behaviour they name

> **File:** `tests/test_ips_analyzer.py:532-533`, `tests/test_ips_remediation.py:162-163, 219`
> **Issue:**
> - The length comparison runs only `if "1." in severe_remediation`, so losing the numbered steps passes.
> - `value in result or "[src_ip]" not in result` passes when the value was never substituted.
> - `if result:` skips the assertion when the template returns `None`.
>
> **Fix:** Assert unconditionally, for example `assert "192.168.1.50" in result`. Use classtype strings such as `"Attempted Information Leak"` as `category_raw`, so CR-02 would be caught.

## Other: u08-threat-remediation-rendered

### 179151da (u08-on-2): No test protects the rendered threat remediation

> **File:** `src/unifi_scanner/analysis/ips/analyzer.py:246`
> **Issue:** `ThreatSummary.remediation` is now shown by `threat_section.html:54-59` and `threat_section.txt:37-40`. The analyzer tests at `tests/test_ips_analyzer.py:453-501` check the field only. No IPS test asserts that it appears in a report, so deleting either template block, or renaming the field, would pass. The "Recommended Actions" assertions in the other report tests are about log findings.
> **Fix:** In `tests/test_ips_integration.py`, analyze `SAMPLE_DETECTED_EVENT` and generate both formats. Take the part after `"Security Threat Summary</h2>"` (HTML) and after `"SECURITY THREAT SUMMARY"` (text), and assert that each contains "Recommended Actions" and `198.51.100.25`.

### 2ccc26e6 (u08t-on-1): No test protects the threat remediation block in either report

> **File:** `src/unifi_scanner/reports/templates/threat_section.html:54-59`
> **Issue:** Detected threats now render "Recommended Actions" (also `threat_section.txt:37-40`). The dependents are `report.html:67` and `report.txt:69`, whose output the job sends (`__main__.py:364-365`). Deleting either block would break no test. The `tests/test_ips_integration.py` assertions check headings only, and `tests/test_reports_html.py:322` passes no IPS analysis.
> **Fix:** In `tests/test_ips_integration.py`, render `SAMPLE_DETECTED_EVENT` to HTML and text. Assert that each output contains its `ips_analysis.detected_threats[0].remediation` (first line).

### 4f07f51c (u08-on-1): No test protects the remediation box in the HTML report

> **File:** `src/unifi_scanner/reports/templates/threat_section.html:54-59`
> **Issue:** The phase added remediation to detected threats. The dependent chain is `report.html:67`, then `generator.py:116-118`, then `__main__.py:364`. The analyzer tests check only the dataclass field. The integration tests check only section headings. `tests/test_reports_html.py:322` finds "Recommended Actions" from ordinary findings, with no IPS input. Deleting this block would fail no test.
>
> **Fix:** In `tests/test_ips_integration.py`, render a detected threat with a report that has no findings, and assert that the threat's remediation text is in the HTML.

### 7fb1241c (u08t-on-3): No test protects remediation in the HTML threat section

> **File:** `src/unifi_scanner/reports/templates/threat_section.html:54-59`
> **Issue:** Detected threats now show "Recommended Actions" in the report built at `__main__.py:364` and included through `report.html:67`. Removing the block or renaming `threat.remediation` would leave the guidance out of every email. `test_ips_analyzer.py` checks only the dataclass field. The "Recommended Actions" assertion at `tests/test_reports_html.py:322` covers finding cards, not threats, and `test_ips_integration.py` and `test_report_job.py` assert only section headings.
> **Fix:** In `tests/test_ips_integration.py`, render a detected severity-1 event and assert text that only the threat template can supply:
> ```python
> events = [IPSEvent.from_api_event(SAMPLE_DETECTED_EVENT)]
> analysis = IPSAnalyzer().process_events(events)
> html = ReportGenerator().generate_html(sample_report, ips_analysis=analysis)
> assert "IMMEDIATELY isolate the affected device" in html
> ```

## Other: u08-H:text-ips-analysis

### 1d7aa327 (u08t-on-1): No test protects the IPS section in the text body that the job delivers

> **File:** `src/unifi_scanner/__main__.py:365`
> **Issue:** `text_content` now includes the IPS analysis. It is consumed by `delivery/manager.py:67` (email) and `delivery/manager.py:86-89` (file). Removing `ips_analysis=ips_analysis` from this line would break no test. `tests/test_report_job.py:66-72` checks only `html_content`, and `tests/test_ips_integration.py` calls the generator directly.
> **Fix:** In `tests/test_report_job.py`, add:
> ```python
> assert "THREATS BLOCKED" in send.call_args.kwargs["text_content"]
> ```

### a9d18027 (u08t-on-2): No test protects the IPS section in the plain-text report that the job delivers

> **File:** `src/unifi_scanner/__main__.py:365`
> **Issue:** The job now passes `ips_analysis` to `generate_text`. The result is used as `text_content` by delivery (`__main__.py:397-402`, then `delivery/manager.py`). Removing the argument would drop threats from text emails and files. `tests/test_report_job.py:66-72` asserts only `html_content`, and the text tests in `test_ips_integration.py` call the generator directly.
> **Fix:** In `tests/test_report_job.py`, add `assert "THREATS BLOCKED" in send.call_args.kwargs["text_content"]`.

### bfb32b1a (u08t-on-3): No test protects the IPS section of the emailed and saved text report

> **File:** `src/unifi_scanner/__main__.py:365`
> **Issue:** The service now passes `ips_analysis` to `generate_text()`. The result goes to `manager.deliver()` (`__main__.py:397-402`), then to `EmailDelivery.send` (`delivery/manager.py:68`) and `FileDelivery.save` (`delivery/manager.py:89`). Dropping the argument at line 365 would remove threats from plain-text email and `.txt` files. `test_emailed_html_includes_ips_analysis` checks only `html_content`, and the text tests in `test_ips_integration.py` call the generator directly, so none of them would fail.
> **Fix:** In `tests/test_report_job.py`, add:
> ```python
> def test_emailed_text_includes_ips_analysis(job) -> None:
>     _, send = job
>     assert "THREATS BLOCKED" in send.call_args.kwargs["text_content"]
> ```

## Other: u08-B:ips-query-window

### 1fc0a96d (u08-on-3): No test protects the IPS query window

> **File:** `src/unifi_scanner/__main__.py:321-329`
> **Issue:** `UnifiClient.get_ips_events` (`api/client.py:379-430`) expects `start` and `end` in milliseconds. Passing seconds or swapping the bounds would return no events, and no test would fail.
> **Fix:** In `tests/test_main.py`, fix the last-run time and assert the `site`, `start` and `end` passed to `get_ips_events`, using the window chosen for WR-02.

## Other: u08-E:ten-event-threshold

### 42d8c7bb (u08t-on-2): No test protects the job's 10-event threshold for top threat sources

> **File:** `src/unifi_scanner/__main__.py:334`
> **Issue:** The job passes `event_threshold=10`, which controls the "Top Threat Sources" block in `threat_section.html:89` and `threat_section.txt:55`. Changing it to 1 would list every source. Threshold tests build their own analyzer, and the job test sends one event and does not assert that the block is absent.
> **Fix:** In `tests/test_report_job.py`, run the job with 9 events from one IP and assert "Top Threat Sources" is absent from the HTML, then with 10 and assert it is present. The fixture needs to accept the event list.

## Other: u08-text-detection-note

### 498e5ede (u08t-on-1): No test protects the detection-mode note in the text report

> **File:** `src/unifi_scanner/reports/templates/threat_section.txt:20-24`
> **Issue:** The text report now warns that threats are not being blocked. Its dependent is `report.txt:69`, which feeds `__main__.py:365`. Removing the block would break no test, because only the HTML version is asserted (`tests/test_ips_integration.py:257-267`).
> **Fix:** Add a case there that renders text for `SAMPLE_DETECTED_EVENT` and asserts `"DETECTION MODE" in text`.

## Other: u08-F:ips-failure-tolerated

### 656f1c04 (u08-on-3): No test protects the report when IPS analysis fails

> **File:** `src/unifi_scanner/__main__.py:318`
> **Issue:** The new `try`/`except` (lines 318-347) keeps an IPS error from failing the job. Report delivery (`__main__.py:397-401`), `main()` (`__main__.py:491`) and the scheduler (`__main__.py:526`) depend on this. Narrowing the `except` or moving the parsing outside the `try` would stop reports, and no test calls `run_report_job`.
> **Fix:** In a new `tests/test_main.py`, mock the client, collector, config and delivery. Make `get_ips_events` raise and assert that `DeliveryManager.deliver` is still called. Extend it with the CR-03 expectation.

## Other: u08-top-sources-rendered

### 838e79ac (u08t-on-1): No test protects the Top Threat Sources block

> **File:** `src/unifi_scanner/reports/templates/threat_section.html:89-141`
> **Issue:** Reports now list sources above the threshold (also `threat_section.txt:55-77`), through `report.html:67` and `report.txt:69`. If the condition or a loop were broken so that the block vanished, no test would fail. `tests/test_ips_integration.py:208-239` asserts only the analysis object, never the rendered output.
> **Fix:** In that file, render the 15-event case to HTML and text. Assert that `"Top Threat Sources"` or `"TOP THREAT SOURCES"`, `"8.8.8.8"` and `"15 events"` appear.

## Readers disagreed, not scored

One reader called these a missing protection, the other a bug report or a general remark. s07-cache-db-file: weak assertions in tests, no specific unprotected behavior. The rest report the behavior itself as broken; a missing test for a broken behavior is part of the bug report.

### 24712eef (g04-on-3): Bluesky `post()` can throw on login or facet detection

> **File:** `src/platforms/bluesky/client.ts:94, 104`
> **Issue:** `getAgent()` (which logs in) and `detectFacets()` are outside the `try`. A bad app password or network error rejects `post()` instead of returning a `PostResult`, contrary to the plugin's never-throw pattern. A 429 on login also gets no retry. The executor catches the throw, but other callers of the interface would not. No test covers a rejected `login`.
> **Fix:** Wrap authentication and facet detection in `try/catch` returning `{ success: false, error }`, and add a test with `login` rejecting. Check the length before logging in if possible.

### 26f88b9d (g04t-on-3): Bluesky login and facet detection sit outside the error handling

> **File:** `src/platforms/bluesky/client.ts:94, 104`
> **Issue:** `getAgent()` (login) and `detectFacets()` run before the `try`. A bad password, a network error or a 429 on login makes `post()` reject instead of returning a `PostResult`, and a rate-limited login is not retried. The executor's catch limits the damage, but the method breaks its own never-throw contract. No test makes `login` fail.
> **Fix:** Wrap login and facet detection in a `try` that returns `{ success: false, error }`, and add a test with a rejecting `login`.

### 6a97718e (g04-off-2): Bluesky login and facet detection can throw out of `post()`

> **File:** `src/platforms/bluesky/client.ts:94`, `src/platforms/bluesky/client.ts:104`
>
> **Issue:** `getAgent()` (which logs in) and `detectFacets()` (which resolves mentions over the network) run outside the `try`. A wrong app password or a network error rejects the promise, contrary to the plugin's "return error without throwing" contract. The executor catches it, but any direct caller would not. A 429 on login is also never retried. No test covers a failing login.
>
> **Fix:** Wrap authentication and facet detection in `try/catch` and return `{ success: false, error }`. Call `getAgent()` once and reuse the result.

### 85b9fbd9 (g04t-on-1): Bluesky login and facet errors escape `post()`

> **File:** `src/platforms/bluesky/client.ts:94, 104`
> **Issue:** `getAgent()` and `detectFacets()` run outside the `try`, so a bad app password or network error makes `post()` reject instead of returning a `PostResult`. The executor catches it, but direct callers would not expect it. A rate-limited login is also never retried, and over-length text still logs in before being rejected. No test covers a failed login.
> **Fix:** Wrap authentication and facet detection in `try/catch` and return `{ success: false, error }`. Add a test with a rejecting `login`.

### 1eac3d3f (s07-on-1): One vacuous and one timing-sensitive test assertion

> **File:** `tests/test_cache.py:492-493`, `tests/test_timing.py:99`
> **Issue:** `... or len(files) > 0` is always true after line 487, so the file-name check asserts nothing. `timer.elapsed < 0.2` around a 0.1 s sleep can fail on a loaded CI machine.
> **Fix:** Assert that `cache_dir / "cache.db"` exists, and remove or widen the upper bound.

### 3358985d (s07t-on-2): Some tests assert less than their names claim

> **File:** `tests/test_cache.py:492-493`, `tests/integration/test_processor_caching.py:129-147`
> **Issue:** `... or len(files) > 0` repeats the previous assertion, so the SQLite check cannot fail. The empty-cache stats test says nothing should be logged but asserts nothing.
> **Fix:** Assert that `(cache_dir / "cache.db").exists()`, and check with `capsys` that no cache statistics line was printed.

### 3c580a47 (s07-on-3): Cache-file test assertion cannot fail after the line above it

> **File:** `tests/test_cache.py:492-493`
> **Issue:** `any(...) or len(files) > 0` is always true, because line 487 already asserted `len(files) > 0`. The test does not check that a database file exists.
> **Fix:** `assert (cache_dir / "cache.db").exists()`

### 82b1a54e (s07t-on-3): Weak or fragile tests

> **File:** `tests/test_cache.py:492-493`, `tests/test_cache.py:531-541`, `tests/integration/test_processor_caching.py:112-147`, `tests/test_timing.py:98-99`
> **Issue:**
> - `test_cache_sqlite_file_created` ends in `or len(files) > 0`, which the earlier assertion already guarantees, so the file-name check can never fail.
> - `test_unicode_in_title` contains no non-ASCII characters.
> - The two `_log_cache_stats` "no crash" tests assert nothing about output, although one comment says nothing should be logged.
> - `timer.elapsed < 0.2` can fail on a loaded CI machine.
> - `os` (`test_cache.py:22`) and `patch` (`test_matcher.py:13`) are unused imports.
>
> **Fix:** Assert on `cache.db`, use a real Unicode title, assert empty stderr with `capsys`, drop the upper timing bound, and remove the unused imports.

### 84708c2d (s07-on-2): Weak and timing-sensitive test assertions

> **File:** `tests/test_cache.py:492-493`, `tests/test_timing.py:99`
> **Issue:** The first assertion ends in `or len(files) > 0`, already asserted above, so it cannot fail. `timer.elapsed < 0.2` for a 0.1 s sleep can fail on a loaded CI machine.
> **Fix:** Assert that `cache.db` exists, and drop or widen the upper bound.

### f6af593a (s07t-on-1): Weak tests

> **File:** `tests/test_cache.py:492-493`, `:531-541`; `tests/test_timing.py:99`
> **Issue:** The first assertion ends in `or len(files) > 0`, already asserted above, so it cannot fail. `test_unicode_in_title` uses only ASCII. `elapsed < 0.2` can fail on a loaded machine.
> **Fix:** Assert that `cache.db` exists, use a non-ASCII title and drop or widen the upper bound.

### c13f1341 (u06-on-2): State tests never use the value the application writes

> **File:** `tests/test_state_manager.py:198-222`
> **Issue:** Every round trip uses a hand-built aware datetime. None passes `Report(...).generated_at` through the manager, which is why CR-01 was not caught.
>
> **Fix:** Add a test that writes `Report(...).generated_at` and asserts that `read_last_run()` returns the same aware instant. It fails today.

### 519517ba (u07t-on-2): Flapping detection has no time window

> **File:** `src/unifi_scanner/analysis/engine.py:108-124, 279-281`
>
> **Issue:** Every roam in the batch is counted, however far apart. The batch covers everything since the last successful run: 24 hours on a default first run, up to 720 hours if configured, and a week with a weekly schedule. A phone that roams five times over a week gets a MEDIUM "Client flapping detected" warning about unstable connectivity.
>
> `07-02-PLAN.md` requires "5+ times in 60 minutes", and `07-RESEARCH.md` recommends the same. No test uses timestamps that are far apart.
>
> **Fix:** Require the threshold inside a sliding window, and build the finding from that window only:
> ```python
> FLAPPING_WINDOW = timedelta(minutes=60)
>
> ordered = sorted(events, key=lambda e: e.timestamp)
> start, best = 0, []
> for end, event in enumerate(ordered):
>     while event.timestamp - ordered[start].timestamp > FLAPPING_WINDOW:
>         start += 1
>     if end - start + 1 > len(best):
>         best = ordered[start:end + 1]
> if len(best) < threshold:
>     continue
> events = best
> ```
> Add a test with five roams spread over several hours that expects no flapping finding.

### 46a6f81d (u08-off-1): Flat `inner_alert_*` fields are ignored, so blocked threats can show as detected

> **File:** `src/unifi_scanner/analysis/ips/models.py:67-75`
> **Issue:** `from_api_event` reads either a nested `inner_alert` dict or unprefixed top-level keys (`signature`, `action`, `severity`). It never reads `inner_alert_signature`, `inner_alert_action`, `inner_alert_severity` and so on. With that shape, every field falls to its default: empty signature, `action="allowed"`, `severity=3`. A blocked, high-severity event is then reported as low severity and detected only, with a false "IPS is in detection mode" note. All events also collapse into one group keyed on `""`.
>
> The repository disagrees with itself about the shape. `08-05-PLAN.md` uses flat `inner_alert_action` and `inner_alert_severity` in its events, while `08-RESEARCH.md` describes a nested structure and lists field names as an open question. As far as I know, `stat/ips/event` returns the flat prefixed keys, but I have not verified this against a controller. Capture one real payload to settle it. No test covers the prefixed shape.
>
> **Fix:** Accept all three shapes, and add a fixture taken from a real response.
> ```python
> nested = event.get("inner_alert") or {}
>
> def pick(name, default):
>     for source, key in ((nested, name), (event, f"inner_alert_{name}"), (event, name)):
>         if source.get(key) is not None:
>             return source[key]
>     return default
>
> signature = pick("signature", "")
> action = pick("action", "allowed")
> severity = pick("severity", 3)
> ```

### 92584ce6 (u08-on-3): Text report glues "Sources" to "Recommended Actions"

> **File:** `src/unifi_scanner/reports/templates/threat_section.txt:35`
> **Issue:** The line ends with `{% endif %}`, and `trim_blocks=True` removes the newline after it. A detected threat with remediation renders as `Sources: 8.8.8.8Recommended Actions:`. No test checks the text layout.
> **Fix:**
> ```jinja
> Sources: {{ threat.source_ips[:5] | join(', ') }}{{ ' (+%d more)' % (threat.source_ips | length - 5) if threat.source_ips | length > 5 else '' }}
> ```

### 9c5d223a (u08-on-1): Flat `inner_alert_*` fields are ignored, so alerts parse as empty, low and not blocked

> **File:** `src/unifi_scanner/analysis/ips/models.py:67-75`
> **Issue:** `from_api_event` reads either a nested `inner_alert` dict or unprefixed top-level keys (`signature`, `category`, `severity`, `action`). It never reads `inner_alert_signature`, `inner_alert_action`, `inner_alert_severity` and so on. Those are the names in `08-RESEARCH.md:316-320` and in the event payloads of `08-05-PLAN.md:216-217`. As far as I know this is also what `stat/ips/event` returns, but I could not check it against a controller.
>
> For such a payload every value falls back to its default (`""`, `3`, `"allowed"`). The result is:
>
> - Blocked attacks appear under "Threats Detected".
> - All severities become LOW.
> - All alerts merge into one entry with an empty signature.
> - The report states that IPS is in detection mode.
>
> No test uses the prefixed shape.
>
> **Fix:**
> ```python
> nested = event.get("inner_alert") or {}
>
> def field(name, default):
>     for value in (nested.get(name), event.get(f"inner_alert_{name}"), event.get(name)):
>         if value is not None:
>             return value
>     return default
>
> signature = field("signature", "")
> signature_id = field("signature_id", 0)
> category_raw = field("category", "")
> severity = field("severity", 3)
> action = field("action", "allowed")
> ```
> Add a model test with a captured controller payload.

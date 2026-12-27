#!/usr/bin/env node
'use strict';

/**
 * release-verdict.cjs (#7650): may this release head be published without
 * running the tests again?
 *
 * GREEN means: walking first-parent from the head, the newest Tests run on the
 * first commit that has one succeeded, and that commit differs from the head
 * only by release bookkeeping (the exact version stamp, a CHANGELOG.md edit,
 * changeset fragments deleted while CHANGELOG.md changes). Everything else fails the
 * gate, including anything unreadable. It reads the release ref only as git
 * data, never polls or waits, and needs nothing from `npm ci`.
 *
 * Usage: node scripts/release-verdict.cjs --head <ref>
 * Env: GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_API_URL, GITHUB_OUTPUT,
 * GITHUB_STEP_SUMMARY. Exits 0 on GREEN, else 1.
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { runMain } = require('./lib/cli-exit.cjs');
const { TESTS_WORKFLOW_FILE } = require('./ci-next-health.cjs');
const { VERSIONED_MANIFESTS, getByPath, setByPath } = require('./sync-manifest-versions.cjs');

const VERDICT = Object.freeze({
  GREEN: 'GREEN',
  RED: 'RED',
  IN_FLIGHT: 'IN_FLIGHT',
  NO_EVIDENCE: 'NO_EVIDENCE',
  UNREADABLE: 'UNREADABLE',
});

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// A version is substituted into generated source text, so nothing that could
// close a string literal is accepted.
const VERSION_RE = /^[0-9A-Za-z.+-]+$/;

// A pull_request run tests a merge ref and may run a reduced matrix.
const EVIDENCE_EVENTS = new Set(['push', 'merge_group', 'workflow_dispatch']);

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const REV_LIST_BATCH = 50;
const OFFENDERS_SHOWN = 5;

const REGULAR_MODES = new Set(['100644', '100755']);
const CHANGESET_RE = /^\.changeset\/(?!README\.md$)[^/]+\.md$/;
const CAPABILITY_RE = /^capabilities\/[^/]+\/capability\.json$/;
const REGISTRY_PATH = 'gsd-core/bin/lib/capability-registry.cjs';

const JSON_STAMPS = new Map([
  ['package.json', ['version']],
  // Only the package's own two fields, so a dependency change is never hidden.
  ['package-lock.json', ['version', 'packages..version']],
  ...VERSIONED_MANIFESTS.map((entry) => [entry.path, [entry.versionKey]]),
]);

/**
 * Make untrusted text safe to print on a workflow log line. `##[` is the
 * runner's legacy command syntax and is honoured anywhere in a line.
 */
function sanitize(text) {
  return String(text).replace(/[\p{Cc}\u2028\u2029]/gu, '?').replace(/##\[/g, '##?[');
}

/** `::error::` data: one line, with `%` escaped so `%0A` stays literal. */
function annotation(text) {
  return sanitize(text).replace(/%/g, '%25');
}

/** Git runner returning stdout as a Buffer. Local reads only; throws on failure. */
function makeGit(cwd) {
  return (args) => execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
      GIT_NO_REPLACE_OBJECTS: '1',
    },
  });
}

/** Parse `git diff --raw -z --no-renames` output. Throws on an unknown shape. */
function parseRawDiff(raw) {
  const fields = String(raw).split('\0');
  if (fields.pop() !== '') throw new Error('unterminated git diff output');
  const entries = [];
  for (let i = 0; i < fields.length; i += 2) {
    const meta = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(fields[i]);
    if (!meta || !fields[i + 1]) throw new Error('unexpected git diff output');
    const [, oldMode, newMode, oldOid, newOid, status] = meta;
    entries.push({ oldMode, newMode, oldOid, newOid, status, path: fields[i + 1] });
  }
  return entries;
}

function parseJson(buffer) {
  try {
    return { value: JSON.parse(String(buffer)) };
  } catch {
    return null;
  }
}

function packageVersion(rev, git) {
  const parsed = parseJson(git(['cat-file', 'blob', `${rev}:package.json`]));
  const version = parsed && parsed.value ? parsed.value.version : undefined;
  return typeof version === 'string' && VERSION_RE.test(version) ? version : null;
}

// Strings, punctuation and literals; whitespace is skipped. Only for documents
// JSON.parse has already accepted.
const JSON_TOKEN_RE = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:,]|[^\s{}[\]:,"]+/g;

/**
 * The text itself may differ only in whitespace and in `from` strings becoming
 * `to`. A parsed comparison alone would not see an earlier duplicate key.
 */
function isTokenStamp(baseBlob, headBlob, from, to) {
  const base = String(baseBlob).match(JSON_TOKEN_RE) ?? [];
  const head = String(headBlob).match(JSON_TOKEN_RE) ?? [];
  const [before, after] = [JSON.stringify(from), JSON.stringify(to)];
  return base.length === head.length
    && base.every((token, i) => token === head[i] || (token === before && head[i] === after));
}

/** True when the head document is the base document with only the stamp applied. */
function isJsonStamp(baseBlob, headBlob, keys, from, to) {
  const base = parseJson(baseBlob);
  const head = parseJson(headBlob);
  if (!base || !head) return false;
  for (const key of keys) {
    if (getByPath(base.value, key) !== from) return false;
    setByPath(base.value, key, to);
  }
  // The parsed check pins where the version changed; the token check also
  // refuses reordered keys, which matter in package.json `exports` conditions.
  return isDeepStrictEqual(base.value, head.value) && isTokenStamp(baseBlob, headBlob, from, to);
}

/** The generated registry is compared as bytes (latin1 round-trips them all). */
function isRegistryStamp(baseBlob, headBlob, from, to) {
  const expected = Buffer.from(baseBlob).toString('latin1')
    .split(`"version": "${from}"`).join(`"version": "${to}"`);
  return expected === Buffer.from(headBlob).toString('latin1');
}

/**
 * What `head` changes relative to `base` beyond release bookkeeping.
 * Throws when git cannot be read.
 *
 * @returns {{ok:boolean, offenders:string[]}}
 */
function bookkeepingDelta({ base, head, git }) {
  const entries = parseRawDiff(git([
    'diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--ignore-submodules=none', base, head, '--',
  ]));

  let versions;
  const stampVersions = () => {
    versions ??= { from: packageVersion(base, git), to: packageVersion(head, git) };
    return versions;
  };

  const changelogUpdated = entries.some((entry) => entry.status === 'M'
    && entry.path === 'CHANGELOG.md' && entry.oldMode === entry.newMode
    && REGULAR_MODES.has(entry.newMode));

  const isBookkeeping = (entry) => {
    const { path, status, oldMode, newMode } = entry;
    if (status === 'D') {
      return changelogUpdated && CHANGESET_RE.test(path) && REGULAR_MODES.has(oldMode);
    }
    if (status !== 'M' || oldMode !== newMode || !REGULAR_MODES.has(newMode)) return false;
    if (path === 'CHANGELOG.md') return true;

    const keys = JSON_STAMPS.get(path) ?? (CAPABILITY_RE.test(path) ? ['version'] : null);
    if (!keys && path !== REGISTRY_PATH) return false;
    const { from, to } = stampVersions();
    if (from === null || to === null || from === to) return false;
    const before = git(['cat-file', 'blob', entry.oldOid]);
    const after = git(['cat-file', 'blob', entry.newOid]);
    return keys ? isJsonStamp(before, after, keys, from, to) : isRegistryStamp(before, after, from, to);
  };

  const offenders = entries
    .filter((entry) => !isBookkeeping(entry))
    .map((entry) => sanitize(`${entry.status} ${entry.path}`));
  return { ok: offenders.length === 0, offenders };
}

/** `sha` and its first parents, newest first, read in batches. */
function* firstParents(sha, git) {
  for (let skip = 0; ; skip += REV_LIST_BATCH) {
    const batch = String(git([
      'rev-list', '--first-parent', `--max-count=${REV_LIST_BATCH}`, `--skip=${skip}`, sha, '--',
    ])).split('\n').filter(Boolean);
    yield* batch;
    if (batch.length < REV_LIST_BATCH) return;
  }
}

function isRun(run) {
  return run !== null && typeof run === 'object'
    && typeof run.id === 'number'
    && typeof run.head_sha === 'string'
    && typeof run.event === 'string'
    && typeof run.status === 'string'
    && typeof run.created_at === 'string' && !Number.isNaN(Date.parse(run.created_at));
}

/** The newest run that counts as evidence for `sha`, or null. Throws if unsure. */
function newestEvidence(payload, sha) {
  const runs = payload?.workflow_runs;
  if (!Array.isArray(runs) || !runs.every(isRun)) throw new Error('malformed workflow runs payload');
  const [newest] = runs
    .filter((run) => run.head_sha === sha && EVIDENCE_EVENTS.has(run.event))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  if (newest) return newest;
  // A truncated page with nothing usable cannot show that no usable run exists.
  if (payload.total_count > runs.length) throw new Error(`too many workflow runs for ${sha} to read in one page`);
  return null;
}

function judge(run) {
  if (run.status !== 'completed') return VERDICT.IN_FLIGHT;
  return run.conclusion === 'success' ? VERDICT.GREEN : VERDICT.RED;
}

/**
 * @returns {Promise<{ok:boolean, verdict:string, headSha:(string|null),
 *   testedSha:(string|null), run:(object|null), reason:string}>}
 */
async function resolveReleaseVerdict({ head, git, fetchRuns }) {
  let headSha = null;
  const result = (verdict, reason, testedSha = null, run = null) => ({
    ok: verdict === VERDICT.GREEN, verdict, headSha, testedSha, run, reason,
  });

  try {
    if (typeof head !== 'string' || !REF_RE.test(head)) throw new Error('invalid head ref');
    const resolved = String(git(['rev-parse', '--verify', '--end-of-options', `${head}^{commit}`])).trim();
    if (!SHA_RE.test(resolved)) throw new Error('git did not resolve the head ref to a commit');
    headSha = resolved;

    for (const sha of firstParents(headSha, git)) {
      if (sha !== headSha) {
        const delta = bookkeepingDelta({ base: sha, head: headSha, git });
        if (!delta.ok) {
          const shown = delta.offenders.slice(0, OFFENDERS_SHOWN).join(', ');
          const more = delta.offenders.length - OFFENDERS_SHOWN;
          return result(VERDICT.NO_EVIDENCE,
            `the walk stopped at ${sha}, which differs from the release head by more than release bookkeeping: `
            + `${shown}${more > 0 ? ` (and ${more} more)` : ''}`);
        }
      }
      const run = newestEvidence(await fetchRuns(sha), sha);
      if (!run) continue;
      const verdict = judge(run);
      return result(verdict,
        `Tests run ${run.id} on ${sha} is ${run.status}${run.conclusion ? `/${run.conclusion}` : ''}`,
        sha, run);
    }
    return result(VERDICT.NO_EVIDENCE, 'no commit in the first-parent history of the release head has a Tests run');
  } catch (err) {
    return result(VERDICT.UNREADABLE, sanitize(err && err.message ? err.message : err));
  }
}

function makeFetchRuns({ repo, token, apiBase }) {
  return async (sha) => {
    if (!REPO_RE.test(repo)) throw new Error('GITHUB_REPOSITORY must be owner/repo');
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'gsd-core-release-verdict',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(
      `${apiBase}/repos/${repo}/actions/workflows/${TESTS_WORKFLOW_FILE}/runs?head_sha=${sha}&per_page=100`,
      { headers },
    );
    if (!response.ok) throw new Error(`GitHub API responded ${response.status}`);
    return response.json();
  };
}

/** What the operator should do about a failed verdict. */
function remedy(outcome, { head, repo }) {
  const url = outcome.run?.html_url ?? '(unknown run URL)';
  const branch = head.replace(/^(?:refs\/remotes\/)?origin\//, '');
  const startTests = `\`gh workflow run ${TESTS_WORKFLOW_FILE} --repo ${repo || '<owner/repo>'} --ref ${branch}\``;
  switch (outcome.verdict) {
    case VERDICT.RED:
      if (outcome.run?.conclusion === 'cancelled') {
        return `the Tests run was cancelled: ${url} (${outcome.reason}). It may contain failed jobs. `
          + `Find out why, then start a full Tests run on ${branch} with ${startTests}, `
          + 'and dispatch the release again when it is green.';
      }
      return `the Tests run is red: ${url} (${outcome.reason}). Fix the cause (an unstable test is one too), `
        + `push the fix to ${branch}, which starts a Tests run, and open a pull request with it to next. `
        + 'Dispatch the release again when that run is green.';
    case VERDICT.IN_FLIGHT:
      return `the Tests run is still in flight: ${url} (${outcome.reason}). Dispatch the release again when it is green.`;
    case VERDICT.NO_EVIDENCE:
      return `no Tests evidence for release head ${outcome.headSha}: ${outcome.reason}. `
        + `Run ${startTests}, `
        + 'then dispatch the release again when it is green.';
    default:
      return `could not read the release evidence, so the gate fails closed: ${outcome.reason}. `
        + 'Check that the head ref was fetched with its history and that the GitHub API is reachable, then dispatch the release again.';
  }
}

async function main(argv = process.argv.slice(2), {
  git = makeGit(), fetchRuns, env = process.env, stdout = process.stdout, stderr = process.stderr,
} = {}) {
  const [flag, head, ...rest] = argv;
  if (flag !== '--head' || rest.length > 0 || typeof head !== 'string' || !REF_RE.test(head)) {
    stderr.write('::error::usage: node scripts/release-verdict.cjs --head <ref>\n');
    return 1;
  }
  const repo = env.GITHUB_REPOSITORY || '';
  const outcome = await resolveReleaseVerdict({
    head,
    git,
    fetchRuns: fetchRuns ?? makeFetchRuns({
      repo, token: env.GITHUB_TOKEN || '', apiBase: env.GITHUB_API_URL || 'https://api.github.com',
    }),
  });
  const { ok, verdict, headSha, testedSha, run, reason } = outcome;
  stdout.write(`${sanitize(JSON.stringify({
    ok, verdict, headSha, testedSha, runId: run?.id ?? null, runUrl: run?.html_url ?? null, reason,
  }))}\n`);

  if (env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `Release verdict: ${verdict} (${sanitize(reason)})\n`);
    } catch (err) {
      stderr.write(`::warning::failed to write GITHUB_STEP_SUMMARY: ${annotation(err.message)}\n`);
    }
  }

  if (!ok) {
    stderr.write(`::error::${annotation(remedy(outcome, { head, repo }))}\n`);
    return 1;
  }
  // Not guarded: later jobs read this sha, so failing to write it fails the gate.
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `sha=${headSha}\n`);
  return 0;
}

if (require.main === module) runMain(main);

module.exports = { VERDICT, bookkeepingDelta, resolveReleaseVerdict, makeGit, main };

/**
 * Reviewer lane runner — execution, probes, handlers, egress (ADR-2782 Phase 5b, #2799).
 *
 * Every dependency is injected, so these are behavioural tests over the real control flow with no
 * network, no spawn and no clock. Where a filesystem failure is forced it is done by making the
 * injected `writeFile`/`readFile` throw — never by `chmod 0o000`, which root bypasses, silently
 * turning the test into a vacuous pass in root Docker/CI.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const os = require('node:os');
const { runGit } = require('./helpers/process-seam.cjs');
const { cleanup } = require('./helpers.cjs');
const { scrubGitLocationEnv } = require('../gsd-core/bin/lib/shell-command-projection.cjs');

const { HTTP_REACHABLE_PROBE_TIMEOUT_FIXTURE_MS } = require('./helpers/timeouts.cjs');
const { REVIEWER_LANES } = require('../gsd-core/bin/lib/review-lane-descriptor.cjs');
const { resolveLanePlan, resolveLaneEffort, LANE_UNAVAILABLE } = require('../gsd-core/bin/lib/review-lane-invocation.cjs');
const {
  checkEgressHost,
  probeLane,
  probeHttpLanes,
  isOpenAiModelsListing,
  runLane,
  writeReviewOrStub,
  handleOpencodeOutput,
  stampBlindReview,
  stampUngroundedReview,
  antigravityWatermark,
  antigravityTranscriptFallback,
  runOpenAiCompatible,
  MODEL_SOURCE,
  UNRESOLVED_MODEL,
  parseModelBanner,
  parseTranscriptModel,
  resolveSpawnModel,
  BANNER_SCAN_LINES,
  MODEL_VALUE_MAX,
  extractCitations,
  noteUnresolvedCitations,
  listRepoFiles,
  UNRESOLVED_CITATIONS_MARKER,
  MAX_CITED_FILES,
  MAX_CITED_FILE_BYTES,
  MAX_TOTAL_CITED_BYTES,
  UNRESOLVED_SHOWN,
  hasSourceCitation,
} = require('../gsd-core/bin/lib/review-lane-runner.cjs');
const { stampIncompleteRead } = require('../gsd-core/bin/lib/review-read-check.cjs');

const REVIEW_MD = path.join(__dirname, '..', 'gsd-core', 'workflows', 'review.md');

const RUN = '/run';
const ROOT = '/repo';

/**
 * A plan with the lane's built-in default host and NO host configured (#5963): the availability
 * probe holds such a host to the stricter models-listing rule.
 */
function defaultHostPlan(slug, config = {}) {
  const lane = REVIEWER_LANES.find((l) => l.slug === slug);
  const r = resolveLanePlan({ lane, configGet: (k) => config[k], runDir: RUN, repoRoot: ROOT });
  assert.equal(r.ok, true, `${slug} failed to resolve`);
  return r.plan;
}

/**
 * A plan for the lane. An openai-http lane gets its host CONFIGURED (set to the descriptor default
 * unless the test names one), so tests of run-time behavior — model discovery, completions, stubs —
 * reach the host through D7's any-answer probe, as they did before #5963 split the two cases.
 */
function plan(slug, config = {}) {
  const lane = REVIEWER_LANES.find((l) => l.slug === slug);
  const hostKey = lane && lane.transport === 'openai-http' ? lane.invoke.hostConfigKey : null;
  const withHost = hostKey && config[hostKey] === undefined ? { ...config, [hostKey]: lane.invoke.defaultHost } : config;
  return defaultHostPlan(slug, withHost);
}

/** An in-memory dependency set. Overrides replace individual seams per test. */
function deps(overrides = {}) {
  const files = overrides.files || {};
  const warnings = [];
  const spawns = [];
  const base = {
    files,
    warnings,
    spawns,
    spawn: (binary, argv, opts) => {
      spawns.push({ binary, argv, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
    httpJson: async () => ({ ok: true, status: 200, body: '{}' }),
    readFile: (p) => {
      if (!(p in files)) throw new Error(`ENOENT ${p}`);
      return files[p];
    },
    writeFile: (p, c) => { files[p] = c; },
    exists: (p) => p in files,
    readPlanBounded: (p, max) => (p in files && files[p].length <= max ? files[p] : null),
    hasBinary: () => true,
    configGet: () => undefined,
    homeDir: '/home/u',
    warn: (m) => warnings.push(m),
  };
  return Object.assign(base, overrides);
}

describe('runner — egress host re-verification (ADR-2782 D5 rules 2-4)', () => {
  test('no consent record ALLOWS — first-party lanes are never consent-gated', () => {
    // Blocking on absence would break every existing local-model user on upgrade: ollama,
    // lm_studio and llama_cpp ship inside the SHA-pinned distribution and have no consent record.
    assert.equal(checkEgressHost(undefined, 'http://localhost:11434').allowed, true);
    assert.equal(checkEgressHost(null, 'http://localhost:11434').allowed, true);
  });

  test('a record predating the field ALLOWS — absence must not force re-consent', () => {
    // D4 rule 5: an absent field must not perturb consent, or every installed capability
    // re-prompts on upgrade.
    assert.equal(checkEgressHost('', 'http://localhost:8080').allowed, true);
  });

  test('a matching destination proceeds', () => {
    const r = checkEgressHost('http://localhost:8080', 'http://localhost:8080');
    assert.equal(r.allowed, true);
  });

  test('a changed destination BLOCKS and names both hosts', () => {
    const r = checkEgressHost('http://localhost:8080', 'http://evil.example');
    assert.equal(r.allowed, false);
    assert.equal(r.consentedHost, 'http://localhost:8080');
    assert.equal(r.currentHost, 'http://evil.example');
  });

  test('cosmetic host edits are not a change', () => {
    for (const [a, b] of [
      ['http://localhost:8080', 'http://localhost:8080/'],
      ['http://a.com:80', 'http://a.com'],
      ['http://A.com', 'http://a.com'],
    ]) {
      assert.equal(checkEgressHost(a, b).allowed, true, `${a} vs ${b}`);
    }
  });

  test('a non-string consented value is treated as absent, never coerced', () => {
    for (const v of [42, {}, [], true]) {
      assert.equal(checkEgressHost(v, 'http://a.com').allowed, true);
    }
  });

  test('a blocked lane never reaches the network and writes no review', async () => {
    const p = plan('ollama');
    const d = deps();
    const r = await runLane(p, d, { consentedHost: 'http://elsewhere.example', repoRoot: ROOT });
    assert.equal(r.ok, false);
    assert.equal(r.reason, LANE_UNAVAILABLE.EGRESS_HOST_CHANGED);
    assert.equal(d.files[p.reviewPath], undefined, 'a blocked lane must not write a review');
    assert.ok(d.warnings.some((w) => w.includes('elsewhere.example')));
  });

  test('a spawn lane skips the host check entirely', async () => {
    const p = plan('qwen');
    const d = deps({ spawn: () => ({ status: 0, stdout: 'review', stderr: '' }) });
    // A stale host on a spawn lane must be inert, not a block.
    const r = await runLane(p, d, { consentedHost: 'http://stale.example', repoRoot: ROOT });
    assert.equal(r.ok, true);
  });

  test('#7971: the message for a changed host names the update command', async () => {
    const d = deps();
    const r = await runLane(plan('ollama'), d, { consentedHost: 'http://elsewhere.example', capabilityId: 'acme', repoRoot: ROOT });
    assert.equal(r.consentCommand, 'gsd_exec capability update acme --scope project');
    assert.equal(r.consentedHost, 'http://elsewhere.example');
    assert.deepEqual(d.warnings, [r.detail]);
  });
});

describe('#7971: a spawn lane with an HTTP probe', () => {
  const { NO_HOST_AT_CONSENT } = require('../gsd-core/bin/lib/review-lane-invocation.cjs');
  const probedPlan = (probePath = '/health') => {
    const r = resolveLanePlan({
      lane: {
        slug: 'probed_cli',
        transport: 'spawn',
        probe: { kind: 'http-reachable', hostConfigKey: 'review.probe_host', path: probePath, timeoutMs: HTTP_REACHABLE_PROBE_TIMEOUT_FIXTURE_MS },
        invoke: { binary: 'probed-tool', args: [], promptChannel: 'stdin', outputChannel: 'stdout', effortChannel: 'none' },
      },
      configGet: () => undefined,
      runDir: RUN,
      repoRoot: ROOT,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.plan;
  };
  const run = async (configured, consentedHost, probePath) => {
    const urls = [];
    const d = deps({
      configGet: () => configured,
      httpJson: async (url) => { urls.push(url); return { ok: true, status: 200, body: '{}' }; },
      spawn: () => ({ status: 0, stdout: 'review', stderr: '' }),
    });
    const r = await runLane(probedPlan(probePath), d, { consentedHost, capabilityId: 'probed', repoRoot: ROOT });
    return { r, urls };
  };

  test('a host that changed after the consent gets no request', async () => {
    for (const consented of ['http://old.test', NO_HOST_AT_CONSENT]) {
      const { r, urls } = await run('http://new.test', consented);
      assert.equal(r.reason, LANE_UNAVAILABLE.EGRESS_HOST_CHANGED, consented);
      assert.equal(r.consentCommand, 'gsd_exec capability update probed --scope project', consented);
      assert.deepEqual(urls, [], consented);
    }
  });

  test('the recorded host, or a record with no host field, permits the probe', async () => {
    for (const consented of ['http://new.test', undefined]) {
      const { r, urls } = await run('http://new.test/', consented);
      assert.equal(r.ok, true, String(consented));
      assert.deepEqual(urls, ['http://new.test/health']);
    }
  });

  test('the probe reads the host as the invoke does', async () => {
    for (const configured of ['null', 'undefined', '  ']) {
      const { r, urls } = await run(configured, undefined);
      assert.equal(r.reason, LANE_UNAVAILABLE.HOST_UNREACHABLE, configured);
      assert.deepEqual(urls, [], configured);
    }
  });

  test('a host that does not stay the host of the URL gets no request', async () => {
    for (const configured of ['https:', 'https://', 'localhost:1']) {
      const { r, urls } = await run(configured, undefined, '/a.test/v1');
      assert.equal(r.reason, LANE_UNAVAILABLE.MALFORMED_LANE, configured);
      assert.deepEqual(urls, [], configured);
    }
  });
});

describe('runner — probe (ADR-2782 D7)', () => {
  test('command-exists both ways', async () => {
    const p = plan('cursor');
    assert.equal((await probeLane(p, deps({ hasBinary: () => true }))).available, true);
    const miss = await probeLane(p, deps({ hasBinary: () => false }));
    assert.equal(miss.available, false);
    assert.equal(miss.reason, LANE_UNAVAILABLE.MISSING_BINARY);
  });

  test('command-capability accepts the right tool and REJECTS the wrong one', async () => {
    // This is the entire reason D7 ships wider than existence: `kimi` is claimed by both Kimi Code
    // CLI and the legacy Python kimi-cli, and an existence-only probe registers the wrong tool.
    const p = plan('kimi-code');
    const real = await probeLane(p, deps({
      spawn: () => ({ status: 0, stdout: 'usage: kimi --output-format json -p', stderr: '' }),
    }));
    assert.equal(real.available, true);

    const legacy = await probeLane(p, deps({
      spawn: () => ({ status: 0, stdout: 'usage: kimi --print --work-dir DIR', stderr: '' }),
    }));
    assert.equal(legacy.available, false);
    assert.equal(legacy.reason, LANE_UNAVAILABLE.PROBE_FAILED);
  });

  test('a capability probe that times out reports unavailable, never hangs', async () => {
    // The original probe (closed PR #2776) was an unbounded `kimi --help | grep` that ran on EVERY
    // review regardless of flags — a live instance of the named Unbounded Subprocesses defect.
    const p = plan('kimi-code');
    const r = await probeLane(p, deps({
      spawn: () => ({ status: null, stdout: '', stderr: '', errorCode: 'ETIMEDOUT' }),
    }));
    assert.equal(r.available, false);
    assert.equal(r.reason, LANE_UNAVAILABLE.PROBE_TIMEOUT);
  });

  test('the capability probe passes the declared bound to the spawn', async () => {
    const p = plan('kimi-code');
    const d = deps({ spawn: (b, a, o) => { d.spawns.push({ b, a, o }); return { status: 0, stdout: '--output-format', stderr: '' }; } });
    await probeLane(p, d);
    const call = d.spawns[d.spawns.length - 1];
    assert.equal(typeof call.o.timeoutMs, 'number');
    assert.ok(call.o.timeoutMs > 0, 'every probe that starts a process MUST be bounded');
  });

  test('a missing required binary is named rather than left to fail obscurely', async () => {
    const p = { ...plan('cursor'), requiresBinaries: ['jq'] };
    const r = await probeLane(p, deps({ hasBinary: (n) => n !== 'jq' }));
    assert.equal(r.available, false);
    assert.equal(r.reason, LANE_UNAVAILABLE.MISSING_REQUIRED_BINARY);
  });

  test('no shipped lane still requires jq or curl', () => {
    // Phase 5b moved parsing to JSON.parse and HTTP to fetch. Leaving a stale requiresBinaries
    // entry would report lanes unavailable on stock Windows for a dependency they no longer use.
    for (const lane of REVIEWER_LANES) {
      for (const bin of lane.requiresBinaries) {
        assert.ok(bin !== 'jq' && bin !== 'curl', `${lane.slug} still declares ${bin}`);
      }
    }
  });

  test('http-reachable reports unreachable rather than throwing', async () => {
    const p = plan('ollama');
    const r = await probeLane(p, deps({ httpJson: async () => ({ ok: false, status: 0, body: '', error: 'ECONNREFUSED' }) }));
    assert.equal(r.available, false);
    assert.equal(r.reason, LANE_UNAVAILABLE.HOST_UNREACHABLE);
  });

  test('http-reachable treats any HTTP response (401, 404, 302) as available on a CONFIGURED host', async () => {
    for (const status of [401, 404, 302]) {
      const r = await probeLane(
        plan('ollama', { 'review.ollama_host': 'http://gateway.internal:11434' }),
        deps({ httpJson: async () => ({ ok: false, status, body: '' }) }),
      );
      assert.equal(r.available, true, `status ${status}`);
    }
  });

  describe('#5963 — a built-in default host must answer like the expected server', () => {
    const LISTING = JSON.stringify({ object: 'list', data: [{ id: 'm1', object: 'model' }] });
    const LANES = [
      ['llama_cpp', 'http://localhost:8080'],
      ['lm_studio', 'http://localhost:1234'],
      ['ollama', 'http://localhost:11434'],
    ];

    for (const [slug, host] of LANES) {
      test(`${slug}: 401, 404, 302, 200 non-listing and 500 on the default ${host} are unavailable`, async () => {
        const cases = [
          { status: 401, body: '' },
          { status: 404, body: 'not found' },
          { status: 302, body: '' },
          { status: 200, body: '<html>hello</html>' },
          { status: 200, body: '{"ok":true}' },
          { status: 500, body: LISTING },
        ];
        for (const c of cases) {
          const r = await probeLane(defaultHostPlan(slug), deps({ httpJson: async () => ({ ok: c.status < 300, ...c }) }));
          assert.equal(r.available, false, `${slug} ${c.status} ${c.body}`);
          assert.equal(r.reason, LANE_UNAVAILABLE.HOST_UNREACHABLE);
          assert.ok(r.detail.includes(host), 'the detail names the default host');
        }
      });

      test(`${slug}: a 200 OpenAI-style models listing on the default host is available`, async () => {
        const calls = [];
        const r = await probeLane(defaultHostPlan(slug), deps({
          httpJson: async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200, body: LISTING }; },
        }));
        assert.equal(r.available, true);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, `${host}/v1/models`);
        assert.equal(calls[0].opts.probe, true, 'redirects stay unfollowed');
        assert.equal(calls[0].opts.readBody, true);
      });

      test(`${slug}: a transport failure on the default host is still unreachable`, async () => {
        const r = await probeLane(defaultHostPlan(slug), deps({ httpJson: async () => ({ ok: false, status: 0, body: '', error: 'ECONNREFUSED' }) }));
        assert.equal(r.available, false);
        assert.equal(r.reason, LANE_UNAVAILABLE.HOST_UNREACHABLE);
        assert.ok(r.detail.includes('ECONNREFUSED'));
      });

      test(`${slug}: a configured host keeps "any answer" semantics and the status-only probe`, async () => {
        const calls = [];
        const p = plan(slug, { [`review.${slug}_host`]: 'http://gw.internal:9' });
        const r = await probeLane(p, deps({
          httpJson: async (url, opts) => { calls.push(opts); return { ok: false, status: 401, body: '' }; },
        }));
        assert.equal(r.available, true);
        assert.equal(calls[0].readBody, undefined, 'a configured host is never body-inspected');
      });

      test(`${slug}: an unavailable default host never receives the review prompt`, async () => {
        const p = defaultHostPlan(slug);
        const posts = [];
        const d = deps({
          files: { [p.promptPath]: 'review this' },
          httpJson: async (url, opts) => {
            if (opts.method === 'POST') posts.push(url);
            return { ok: false, status: 404, body: 'nope' };
          },
        });
        const r = await runLane(p, d, { repoRoot: ROOT });
        assert.equal(r.ok, false);
        assert.deepEqual(posts, []);
      });
    }

    test('a configured host equal to the default still counts as configured', async () => {
      const r = await probeLane(
        plan('ollama', { 'review.ollama_host': 'http://localhost:11434' }),
        deps({ httpJson: async () => ({ ok: false, status: 404, body: '' }) }),
      );
      assert.equal(r.available, true);
    });

    test('models-listing shape: accepted and rejected bodies (boundary: empty data, missing id)', async () => {
      const accept = [
        LISTING,
        JSON.stringify({ object: 'list', data: [] }),
        JSON.stringify({ object: 'list', data: [{ id: 'a' }, { id: 'b', owned_by: 'x' }], models: [] }),
      ];
      const reject = [
        '',
        'null',
        '[]',
        JSON.stringify({ data: [{ id: 'a' }] }),
        JSON.stringify({ object: 'list' }),
        JSON.stringify({ object: 'list', data: {} }),
        JSON.stringify({ object: 'list', data: [{ name: 'a' }] }),
        JSON.stringify({ object: 'list', data: [{ id: 1 }] }),
        JSON.stringify({ object: 'list', data: [null] }),
        JSON.stringify({ object: 'model', data: [] }),
      ];
      for (const body of accept) {
        assert.equal(isOpenAiModelsListing(body), true, body);
      }
      for (const body of reject) {
        assert.equal(isOpenAiModelsListing(body), false, body);
      }
    });

    test('property: a valid envelope with one corrupted field is rejected', () => {
      const ids = fc.array(fc.string(), { maxLength: 5 });
      const corrupt = fc.constantFrom(
        (e) => ({ ...e, object: 'model' }),
        (e) => ({ ...e, object: undefined }),
        (e) => ({ ...e, data: 'x' }),
        (e) => ({ ...e, data: [...e.data, { name: 'no-id' }] }),
        (e) => ({ ...e, data: [...e.data, 7] }),
        (e) => ({ ...e, data: [...e.data, { id: 7 }] }),
      );
      fc.assert(fc.property(ids, corrupt, (list, mutate) => {
        const ok = { object: 'list', data: list.map((id) => ({ id })) };
        return isOpenAiModelsListing(JSON.stringify(ok)) === true && isOpenAiModelsListing(JSON.stringify(mutate(ok))) === false;
      }));
    });

    test('property: any JSON value that is not a list envelope is rejected', () => {
      fc.assert(
        fc.property(fc.jsonValue(), (v) => {
          const isEnvelope =
            v !== null && typeof v === 'object' && !Array.isArray(v) && v.object === 'list' &&
            Array.isArray(v.data) && v.data.every((m) => m !== null && typeof m === 'object' && typeof m.id === 'string');
          return isOpenAiModelsListing(JSON.stringify(v)) === isEnvelope;
        }),
      );
    });
  });

  test('http-reachable never follows redirects (probe: true)', async () => {
    const p = plan('ollama');
    const calls = [];
    await probeLane(p, deps({ httpJson: async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200, body: '{}' }; } }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.probe, true);
  });

  test('http-reachable probes the resolved plan.host, not a raw "null" config sentinel', async () => {
    const p = plan('ollama', { 'review.ollama_host': 'null' });
    const urls = [];
    await probeLane(p, deps({
      httpJson: async (url) => { urls.push(url); return { ok: true, status: 200, body: '{}' }; },
    }));
    assert.equal(urls.length, 1);
    assert.ok(urls[0].startsWith('http://localhost:11434'), `probed ${urls[0]}, expected the descriptor default`);
  });

  test('probeHttpLanes: skips spawn lanes, honors selection, reports unresolvable lanes', async () => {
    const lanes = [
      { slug: 'a', transport: 'openai-http' },
      { slug: 'b', transport: 'openai-http' },
      { slug: 'c', transport: 'spawn' },
    ];
    const resolve = (lane) => (lane.slug === 'b' ? { ok: false, detail: 'bad host' } : { ok: true, plan: plan('ollama') });
    const d = deps({ httpJson: async () => ({ ok: true, status: 200, body: JSON.stringify({ object: 'list', data: [] }) }) });
    assert.deepEqual(await probeHttpLanes(lanes, [], resolve, d), { rows: ['a:available', 'b:missing'], warnings: ['b: bad host'] });
    assert.deepEqual((await probeHttpLanes(lanes, ['a'], resolve, d)).rows, ['a:available']);
  });
});

describe('runner — empty-output policy (#2494 / #2605 / #2794)', () => {
  test('a real review is written verbatim', () => {
    const p = plan('cursor');
    const d = deps();
    const r = writeReviewOrStub(p, '## Findings\nreal', d);
    assert.equal(r.stubbed, false);
    assert.ok(d.files[p.reviewPath].startsWith('## Findings'));
  });

  test('empty output writes a stub carrying the captured stderr', () => {
    const p = plan('cursor');
    const d = deps({ files: { [`${RUN}/gsd-review-cursor.err`]: 'auth failed' } });
    const r = writeReviewOrStub(p, '', d);
    assert.equal(r.stubbed, true);
    assert.ok(d.files[p.reviewPath].includes('failed or returned empty output'));
    assert.ok(d.files[p.reviewPath].includes('auth failed'));
  });

  test('whitespace-only output is stubbed on every lane', () => {
    // Before this, `[ ! -s file ]` counted bytes so "   " rendered as a clean review on five lanes.
    for (const slug of ['antigravity', 'claude', 'codex', 'qwen', 'cursor']) {
      const p = plan(slug);
      const d = deps();
      assert.equal(writeReviewOrStub(p, '   \n', d).stubbed, true, `${slug} accepted whitespace`);
    }
  });

  /**
   * A plan built through the SAME two steps the CLI runs (#4255): resolve the lane's review
   * effort, then expand it into argv. `plan()` above passes no effort at all, which is the right
   * default for rows that do not care — but a stub row asserting the effort must not invent it.
   */
  function planWithEffort(slug) {
    const lane = REVIEWER_LANES.find((l) => l.slug === slug);
    const eff = resolveLaneEffort(lane, () => undefined, (host, level) => ({
      argv: ['-c', `model_reasoning_effort=${level}`], value: level,
    }));
    const r = resolveLanePlan({
      lane, configGet: () => undefined, runDir: RUN, repoRoot: ROOT,
      effortArgs: eff.argv, effortValue: eff.value,
    });
    assert.equal(r.ok, true, `${slug} failed to resolve`);
    return r.plan;
  }

  test('#4255 — the stub names the effort and says the exit was clean', () => {
    // A crash, a timeout kill and a model that ended its turn without writing a final message all
    // reach the stub as the same zero bytes. The third is what a too-low reasoning effort produces
    // on a large source-grounded prompt, and it was indistinguishable from the first two — the
    // operator read "Codex failed" and went looking for a broken CLI. The stub now names the level
    // it ran at (the value they would change) and how the process actually ended.
    const p = planWithEffort('codex');
    const d = deps();
    writeReviewOrStub(p, '', d, undefined, { status: 0 });
    const out = d.files[p.reviewPath];
    assert.ok(out.includes('failed or returned empty output'),
      'the header every downstream reader greps for must be untouched');
    assert.ok(/ran at effort=high/.test(out), 'the stub must name the effort the lane ran at');
    assert.ok(/exited cleanly inside the timeout/.test(out));
    assert.ok(/ending its turn without writing a final message/.test(out),
      'a clean exit with no output must be named as the likeliest cause, not left reading as a crash');
    assert.ok(/most often/.test(out),
      'the cause is hedged on purpose: a clean empty exit is consistent with a stopped-short model '
      + 'AND with a CLI writing its output somewhere this lane did not read');
  });

  test('#4255 — a timeout kill and a crash are NOT reported as stopping short', () => {
    // The non-vacuity half: the stopped-short hint must be earned by a clean exit, or it is
    // advice that sends the operator to raise effort on a lane that was killed or crashed.
    const timedOut = deps();
    writeReviewOrStub(planWithEffort('codex'), '', timedOut, undefined, { status: null, errorCode: 'ETIMEDOUT' });
    const t = timedOut.files[planWithEffort('codex').reviewPath];
    assert.ok(/killed by the outer timeout/.test(t));
    assert.ok(!/most often/.test(t), 'a timeout is not a model stopping short');

    const crashed = deps();
    writeReviewOrStub(planWithEffort('codex'), '', crashed, undefined, { status: 127 });
    const c = crashed.files[planWithEffort('codex').reviewPath];
    assert.ok(/exited with status 127/.test(c));
    assert.ok(!/most often/.test(c), 'a non-zero exit is not a model stopping short');

    // `status` is null for a process that never started or died on a signal, exactly as it is for
    // a timeout kill. Reporting "status null" named nothing the operator could act on, and the
    // two must not collapse into one another (Codex review of #4255).
    for (const [label, out, expect] of [
      ['binary missing', { status: null, errorCode: 'ENOENT' }, /did not exit normally \(ENOENT\)/],
      ['killed by a signal', { status: null }, /did not exit normally \(killed by a signal\)/],
    ]) {
      const d = deps();
      writeReviewOrStub(planWithEffort('codex'), '', d, undefined, out);
      const text = d.files[planWithEffort('codex').reviewPath];
      assert.match(text, expect, `${label} must be named, not reported as "status null"`);
      assert.ok(!/status null/.test(text), `${label}: "status null" tells the operator nothing`);
      assert.ok(!/most often/.test(text), `${label} is not a model stopping short`);
    }
  });

  test('#4255 — an HTTP lane is not described as having a reviewer CLI', () => {
    // ollama is reached directly over HTTP: there is no CLI, so "the CLI's own configuration
    // applied" would be a lie about what ran (Codex review of #4255).
    const p = plan('ollama');
    const d = deps();
    writeReviewOrStub(p, '', d, undefined, { status: 0 });
    const out = d.files[p.reviewPath];
    assert.ok(/HTTP lane/.test(out));
    assert.ok(!/reviewer CLI/.test(out), 'an HTTP lane has no reviewer CLI to attribute anything to');
    assert.ok(!/effort=/.test(out), 'no level may be claimed for a transport that carries none');
  });

  test('#4255 — a lane that sent no effort argument says so, rather than naming a level', () => {
    // cursor declares no effort channel, so `plan.effort` is null. Printing a level there would
    // be a lie about what reached the CLI; the stub says the CLI's own configuration applied.
    const p = plan('cursor');
    const d = deps();
    writeReviewOrStub(p, '', d, undefined, { status: 0 });
    const out = d.files[p.reviewPath];
    assert.ok(/no effort argument, so the reviewer CLI's own configuration applied/.test(out));
    assert.ok(!/effort=/.test(out), 'no level may be claimed for a lane that sent none');
  });

  test('#4255 — the diagnosis is added even when the outcome is unknown', () => {
    // The HTTP path has no spawn outcome to pass. The effort half still applies, so the line is
    // still written — just without the exit clause it cannot honestly make.
    const p = planWithEffort('codex');
    const d = deps();
    writeReviewOrStub(p, '', d);
    assert.ok(/ran at effort=high/.test(d.files[p.reviewPath]));
  });

  test('the stub is distinguishable from a real review', () => {
    // The ambiguity between "failed" and "ran cleanly with nothing to report" IS the defect.
    const p = plan('cursor');
    const d = deps();
    writeReviewOrStub(p, '', d);
    assert.ok(/failed or returned empty output/.test(d.files[p.reviewPath]));
  });

  test('an http lane appends the raw response body', () => {
    // An OpenAI-compatible server reports errors with a 4xx/5xx and the JSON in the BODY, so
    // stderr alone is empty and the body is the only evidence. The bash piped it into jq and lost it.
    const p = plan('ollama');
    const d = deps();
    writeReviewOrStub(p, '', d, '{"error":{"message":"model not found"}}');
    assert.ok(d.files[p.reviewPath].includes('Raw response body:'));
    assert.ok(d.files[p.reviewPath].includes('model not found'));
  });

  test('a filesystem write failure degrades rather than crashing the run', () => {
    // Injected by making the seam throw — never chmod 0o000, which root bypasses.
    const p = plan('cursor');
    const d = deps({ writeFile: () => { throw new Error('EROFS'); } });
    assert.throws(() => writeReviewOrStub(p, 'x', d), /EROFS/);
  });
});

describe('runner — opencode handler (#1936)', () => {
  test('the review is rebuilt from assistant text parts', () => {
    const stream = [
      JSON.stringify({ type: 'text', part: { text: 'first' } }),
      JSON.stringify({ type: 'text', part: { text: 'second' } }),
    ].join('\n');
    assert.equal(handleOpencodeOutput(stream).review, 'first\nsecond');
  });

  test('a malformed line is skipped, not fatal to the whole review', () => {
    // Losing an entire review to one bad line would be strictly worse than the bug this fixes.
    const stream = [
      JSON.stringify({ type: 'text', part: { text: 'kept' } }),
      'NOT JSON AT ALL',
      '{"truncated":',
      JSON.stringify({ type: 'text', part: { text: 'also kept' } }),
    ].join('\n');
    assert.equal(handleOpencodeOutput(stream).review, 'kept\nalso kept');
  });

  test('a zero-output turn surfaces the stop reason and token count', () => {
    const stream = JSON.stringify({ type: 'step_finish', part: { reason: 'stop', tokens: { output: 0 } } });
    const r = handleOpencodeOutput(stream);
    assert.equal(r.review, '');
    assert.ok(r.diagnostic.includes('stop'));
    assert.ok(r.diagnostic.includes('0'));
  });

  test('the raw JSON envelope never becomes the review', async () => {
    // The regression this locks: a plain stdout copy would write the JSON stream into REVIEWS.md.
    // #3194: 'THE REVIEW' cites no file:line evidence, so the runner stamps it before
    // writing — the assertion is therefore anchored on the review BODY, not byte-exact
    // equality with the whole file.
    const p = plan('opencode');
    const stream = JSON.stringify({ type: 'text', part: { text: 'THE REVIEW' } });
    const d = deps({ spawn: () => ({ status: 0, stdout: stream, stderr: '' }) });
    await runLane(p, d, { repoRoot: ROOT });
    assert.ok(d.files[p.reviewPath].endsWith('THE REVIEW\n'));
    assert.ok(!d.files[p.reviewPath].includes('"type"'));
  });

  test('CRLF in the stream is handled', () => {
    const stream = [
      JSON.stringify({ type: 'text', part: { text: 'a' } }),
      JSON.stringify({ type: 'text', part: { text: 'b' } }),
    ].join('\r\n');
    assert.equal(handleOpencodeOutput(stream).review, 'a\nb');
  });
});

describe('runner — antigravity handler (#2073 / #2176)', () => {
  const CACHE = '/home/u/.gemini/antigravity-cli/cache/last_conversations.json';
  const TX = (id) => `/home/u/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`;
  const entry = (content) =>
    JSON.stringify({ source: 'MODEL', status: 'DONE', type: 'PLANNER_RESPONSE', content });

  test('the watermark prevents a PRIOR run’s response leaking in as this one', () => {
    // Without it the fallback reads the last PLANNER_RESPONSE regardless of when it was written,
    // silently presenting a stale review as the current one.
    const files = {
      [CACHE]: JSON.stringify({ [ROOT]: 'c1' }),
      [TX('c1')]: [entry('STALE FROM LAST RUN')].join('\n'),
    };
    const d = deps({ files });
    const got = antigravityTranscriptFallback(ROOT, { convId: 'c1', lines: 1 }, d);
    assert.equal(got, '', 'nothing was appended after the watermark, so nothing may be returned');
  });

  test('a response appended after the watermark IS returned', () => {
    const files = {
      [CACHE]: JSON.stringify({ [ROOT]: 'c1' }),
      [TX('c1')]: [entry('old'), entry('THIS RUN')].join('\n'),
    };
    const d = deps({ files });
    assert.equal(antigravityTranscriptFallback(ROOT, { convId: 'c1', lines: 1 }, d), 'THIS RUN');
  });

  test('a new conversation id means every line is new (skip 0)', () => {
    const files = {
      [CACHE]: JSON.stringify({ [ROOT]: 'c2' }),
      [TX('c2')]: [entry('FRESH SESSION')].join('\n'),
    };
    const d = deps({ files });
    assert.equal(antigravityTranscriptFallback(ROOT, { convId: 'c1', lines: 9 }, d), 'FRESH SESSION');
  });

  test('workspace lookup is case-insensitive', () => {
    const files = {
      [CACHE]: JSON.stringify({ '/REPO': 'c1' }),
      [TX('c1')]: [entry('found')].join('\n'),
    };
    assert.equal(antigravityTranscriptFallback('/repo', { convId: '', lines: 0 }, deps({ files })), 'found');
  });

  test('a missing cache or transcript degrades to empty, never throws', () => {
    assert.equal(antigravityTranscriptFallback(ROOT, { convId: '', lines: 0 }, deps()), '');
    const d = deps({ files: { [CACHE]: 'NOT JSON' } });
    assert.equal(antigravityTranscriptFallback(ROOT, { convId: '', lines: 0 }, d), '');
  });

  // ── antigravityWatermark (#3118) ───────────────────────────────────────────
  //
  // Every test above hands the fallback a HAND-WRITTEN mark. None of them calls
  // `antigravityWatermark`, so none says anything about whether the mark a real run produces is
  // correct. The producer had zero test references before this block; the fail-open below lived
  // entirely in that gap.
  describe('antigravityWatermark — the mark a real run actually produces', () => {
    test('returns an empty mark when the conversation cache is absent', () => {
      assert.deepEqual(antigravityWatermark(ROOT, deps()), { convId: '', lines: 0, fullLines: 0 });
    });

    test('returns an empty mark when the cache is not valid JSON', () => {
      const d = deps({ files: { [CACHE]: 'NOT JSON' } });
      assert.deepEqual(antigravityWatermark(ROOT, d), { convId: '', lines: 0, fullLines: 0 });
    });

    test('returns an empty mark when the workspace has no conversation', () => {
      const d = deps({ files: { [CACHE]: JSON.stringify({ '/somewhere/else': 'c9' }) } });
      assert.deepEqual(antigravityWatermark(ROOT, d), { convId: '', lines: 0, fullLines: 0 });
    });

    for (const [label, body] of [
      ['a number', '0'],
      ['a string', '"just a string"'],
      ['an array', '[]'],
      ['null', 'null'],
      ['a boolean', 'true'],
    ]) {
      test(`a conversation cache that is ${label} yields an empty mark`, () => {
        // Valid JSON that is not an object still reaches hasOwnProperty / Object.entries.
        const d = deps({ files: { [CACHE]: body } });
        assert.deepEqual(antigravityWatermark(ROOT, d), { convId: '', lines: 0, fullLines: 0 });
      });
    }

    test('ignores a non-string conversation id', () => {
      const d = deps({ files: { [CACHE]: JSON.stringify({ [ROOT]: 42 }) } });
      assert.equal(antigravityWatermark(ROOT, d).convId, '');
    });

    test('ignores an empty-string conversation id', () => {
      const d = deps({ files: { [CACHE]: JSON.stringify({ [ROOT]: '' }) } });
      assert.equal(antigravityWatermark(ROOT, d).convId, '');
    });

    test('resolves the workspace case-insensitively', () => {
      const d = deps({ files: { [CACHE]: JSON.stringify({ '/REPO': 'c1' }), [TX('c1')]: entry('x') } });
      assert.equal(antigravityWatermark('/repo', d).convId, 'c1');
    });

    test('keeps the conversation id when the transcript does not exist yet', () => {
      // Distinct from the cases above: the conversation is KNOWN, it simply has no transcript.
      const d = deps({ files: { [CACHE]: JSON.stringify({ [ROOT]: 'c1' }) } });
      assert.deepEqual(antigravityWatermark(ROOT, d), { convId: 'c1', lines: 0, fullLines: 0 });
    });

    test('counts the non-blank transcript lines', () => {
      const files = { [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX('c1')]: [entry('a'), entry('b')].join('\n') };
      assert.equal(antigravityWatermark(ROOT, deps({ files })).lines, 2);
    });

    test('fullLines counts transcript_full.jsonl independently of lines (#2295)', () => {
      // ONE MARK COVERS TWO FILES, and the whole reason a second field exists is that one count
      // cannot substitute for the other — assert that directly rather than merely locking a shape.
      const FULL_TX = (id) => `/home/u/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript_full.jsonl`;
      const files = {
        [CACHE]: JSON.stringify({ [ROOT]: 'c1' }),
        [TX('c1')]: [entry('a'), entry('b')].join('\n'), // 2 non-blank lines
        [FULL_TX('c1')]: [
          JSON.stringify({ model: 'x' }),
          '',
          JSON.stringify({ model: 'y' }),
          JSON.stringify({ model: 'z' }),
        ].join('\n'), // 3 non-blank lines
      };
      const mark = antigravityWatermark(ROOT, deps({ files }));
      assert.equal(mark.lines, 2, 'transcript.jsonl count must be unaffected by transcript_full.jsonl');
      assert.equal(mark.fullLines, 3, 'transcript_full.jsonl count must be unaffected by transcript.jsonl');
      assert.notEqual(mark.lines, mark.fullLines, 'the two counts must be free to diverge');
    });

    test('an empty transcript is zero lines, not an unreadable one', () => {
      // Negative space for the fix: a genuinely empty transcript must NOT degrade.
      const files = { [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX('c1')]: '' };
      const mark = antigravityWatermark(ROOT, deps({ files }));
      assert.equal(mark.lines, 0);
      assert.notEqual(mark.unreadable, true, 'an empty transcript is readable, just empty');
    });

    test('whitespace-only transcript lines are not counted', () => {
      const files = { [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX('c1')]: '\n   \n\t\n' };
      const mark = antigravityWatermark(ROOT, deps({ files }));
      assert.equal(mark.lines, 0);
      assert.notEqual(mark.unreadable, true);
    });

    test('counts CRLF transcript lines the same as LF', () => {
      const lf = { [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX('c1')]: [entry('a'), entry('b')].join('\n') };
      const crlf = { [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX('c1')]: [entry('a'), entry('b')].join('\r\n') };
      assert.equal(
        antigravityWatermark(ROOT, deps({ files: lf })).lines,
        antigravityWatermark(ROOT, deps({ files: crlf })).lines,
      );
    });

    test('does not report zero lines when the transcript could not be read', () => {
      // THE FAIL-OPEN. The transcript EXISTS and its conversation pre-dates this run, so its
      // content is definitionally stale — but the read threw, so the count is unknown. Returning
      // `lines: 0` is indistinguishable from "genuinely empty" and asserts a fact the function
      // could not verify.
      const files = { [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX('c1')]: 'unused' };
      const d = deps({ files });
      const realRead = d.readFile;
      d.readFile = (p) => {
        if (p === TX('c1')) throw new Error('EACCES');
        return realRead(p);
      };

      const mark = antigravityWatermark(ROOT, d);
      assert.equal(mark.convId, 'c1', 'the conversation id was resolved and stays trustworthy');
      assert.equal(mark.unreadable, true, 'an unreadable transcript must be distinguishable from an empty one');
    });

    test('the fallback declines when the watermark could not be established', () => {
      // The CONSEQUENCE of the branch above. The watermark read fails; the fallback's own read
      // then succeeds (transient EACCES, a concurrent writer, a partial flush). With `lines: 0`
      // and a matching convId the fallback skips nothing and returns a PREVIOUS run's review as
      // this run's — the precise failure the "never stale" docstring promises cannot happen.
      const files = { [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX('c1')]: entry('STALE FROM LAST RUN') };
      const marking = deps({ files });
      const realRead = marking.readFile;
      marking.readFile = (p) => {
        if (p === TX('c1')) throw new Error('EACCES');
        return realRead(p);
      };
      const mark = antigravityWatermark(ROOT, marking);

      assert.equal(
        antigravityTranscriptFallback(ROOT, mark, deps({ files })),
        '',
        'an unverified watermark must not license replaying the transcript',
      );
    });

    test('the fallback still skips exactly the pre-run lines when the mark is sound', () => {
      // Negative space for the fix: a sound mark must keep working end-to-end, producer included.
      const files = { [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX('c1')]: entry('old') };
      const mark = antigravityWatermark(ROOT, deps({ files }));
      assert.equal(mark.lines, 1);

      files[TX('c1')] = [entry('old'), entry('THIS RUN')].join('\n');
      assert.equal(antigravityTranscriptFallback(ROOT, mark, deps({ files })), 'THIS RUN');
    });
  });

  test('the blind-review marker is anchored to the head of the output', () => {
    assert.ok(stampBlindReview('REVIEWED-WITHOUT-REPO-ACCESS\nbody').startsWith('> [reviewed-without-repo-access]'));
  });

  test('a review that merely QUOTES the marker further down is NOT stamped', () => {
    // A grounded review of this very file would otherwise be mis-stamped and down-weighted.
    const quoting = ['1', '2', '3', '4', '5', '6', 'we look for REVIEWED-WITHOUT-REPO-ACCESS here'].join('\n');
    assert.ok(!stampBlindReview(quoting).startsWith('>'));
  });

  test('the scratch-dir tell requires a workspace DECLARATION, not a mention', () => {
    const declared = 'my working directory is /home/u/.gemini/antigravity-cli/scratch so I could not read';
    assert.ok(stampBlindReview(declared).startsWith('>'));
    const mention = 'the path .gemini/antigravity-cli/scratch appears in the plan under review';
    assert.ok(!stampBlindReview(mention).startsWith('>'));
  });

  test('a non-zero exit discards partial output so the fallback can take over', async () => {
    // The spawn APPENDS to the transcript, as the real `agy` does. That ordering is the whole
    // point of the watermark: only what this run wrote may be read back. A test that pre-seeds the
    // response instead would be asserting that a STALE entry leaks through — the exact bug the
    // watermark exists to prevent — so it must be written this way round.
    const p = plan('antigravity');
    const files = {
      [CACHE]: JSON.stringify({ [ROOT]: 'c1' }),
      [TX('c1')]: [entry('from a PREVIOUS run')].join('\n'),
    };
    const d = deps({
      files,
      spawn: () => {
        files[TX('c1')] = [entry('from a PREVIOUS run'), entry('FROM TRANSCRIPT')].join('\n');
        return { status: 124, stdout: 'partial garbage', stderr: '' };
      },
    });
    await runLane(p, d, { repoRoot: ROOT });
    assert.ok(d.files[p.reviewPath].includes('FROM TRANSCRIPT'));
    assert.ok(!d.files[p.reviewPath].includes('partial garbage'), 'rc!=0 must discard stdout');
    assert.ok(!d.files[p.reviewPath].includes('PREVIOUS'), 'the pre-run entry must stay invisible');
  });
});

describe('#5491 — antigravity proves it read each plan', () => {
  const PROMPT = `${RUN}/gsd-review-prompt.md`;
  const PLAN_PATH = '.planning/p/12.6-01-PLAN.md';
  const PLAN_BODY = '---\nwave: 1\ndepends_on: []\nrequirements: [REQ-01]\n---\n<task type="auto">t</task>\n';
  const RESTATED = 'READ-CHECK 12.6-01: requirements=[REQ-01]; wave=1; depends_on=[]; tasks=1\nsee src/a.ts:3';
  const laneFiles = () => ({ [PROMPT]: `#### ${PLAN_PATH}\n${PLAN_BODY}`, [`${ROOT}/${PLAN_PATH}`]: PLAN_BODY });
  // A readable agy session with nothing after the watermark: compaction is ruled out, not unknown.
  const SESSION = {
    '/home/u/.gemini/antigravity-cli/cache/last_conversations.json': JSON.stringify({ [ROOT]: 'c0' }),
    '/home/u/.gemini/antigravity-cli/brain/c0/.system_generated/logs/transcript.jsonl': '{"type":"USER_INPUT"}',
  };

  test('the agy prompt asks for the READ-CHECK line', async () => {
    const d = deps({ files: laneFiles(), spawn: (_bin, argv) => { d.spawns.push({ argv }); return { status: 0, stdout: RESTATED, stderr: '' }; } });
    await runLane(plan('antigravity'), d, { repoRoot: ROOT });
    assert.ok(d.spawns.some((s) => s.argv.some((a) => a.includes('READ-CHECK <plan id>:'))));
  });

  test('a prompt that names no plan header is not asked for READ-CHECK lines (#6286 Nit 2) (control)', async () => {
    const d = deps({
      files: { ...SESSION, [PROMPT]: 'Review this diff.\n```\n#### .planning/p/12.6-01-PLAN.md\n```\n' },
      spawn: (_bin, argv) => { d.spawns.push({ argv }); return { status: 0, stdout: 'Looks fine. see src/a.ts:3', stderr: '' }; },
    });
    const r = await runLane(plan('antigravity'), d, { repoRoot: ROOT });
    assert.ok(d.spawns.some((s) => s.argv.some((a) => a.includes('REVIEWED-WITHOUT-REPO-ACCESS'))), 'the agy prompt was built');
    assert.ok(!d.spawns.some((s) => s.argv.some((a) => a.includes('READ-CHECK'))));
    assert.equal(r.readCheck, undefined);
  });

  test('a prompt that names no plan, with no readable agy session, is not stamped (#6286 round 5 Minor 1) (control)', async () => {
    // No SESSION: the conversation cache is missing, so compaction is 'unknown'. With no plan named
    // there was nothing to restate, so there is nothing to check.
    const p = plan('antigravity');
    const d = deps({
      files: { [PROMPT]: 'Review this diff.\n' },
      spawn: () => ({ status: 0, stdout: 'Looks fine. see src/a.ts:3', stderr: '' }),
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.readCheck, undefined);
    assert.ok(!d.files[p.reviewPath].includes('[incomplete-read]'), d.files[p.reviewPath]);
  });

  test('no restatement → review stamped [incomplete-read] and readCheck in the result', async () => {
    const p = plan('antigravity');
    const d = deps({ files: { ...laneFiles(), ...SESSION }, spawn: () => ({ status: 0, stdout: 'Looks fine. see src/a.ts:3', stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.ok(d.files[p.reviewPath].startsWith('> [incomplete-read]'));
    assert.deepEqual(r.readCheck, { complete: false, truncated: false, compacted: false, missing: ['12.6-01'], mismatched: {}, unchecked: [], uncheckedTotal: 0 });
  });

  test('a blind review that fails the check keeps [reviewed-without-repo-access] as the leading marker (#6286 Major 1)', async () => {
    const p = plan('antigravity');
    const d = deps({ files: laneFiles(), spawn: () => ({ status: 0, stdout: 'REVIEWED-WITHOUT-REPO-ACCESS\nLooks fine. see src/a.ts:3', stderr: '' }) });
    await runLane(p, d, { repoRoot: ROOT });
    const blocks = d.files[p.reviewPath].split('\n\n');
    assert.ok(blocks[0].startsWith('> [reviewed-without-repo-access]'), blocks[0]);
    assert.ok(blocks[1].startsWith('> [incomplete-read]'), blocks[1]);
  });

  test('an uncited review that fails the check carries both [incomplete-read] and [reviewed-without-source-citations]', async () => {
    // The stamp's own text must not read as a file:line citation, or it would hide the ungrounded marker.
    const p = plan('antigravity');
    const d = deps({ files: laneFiles(), spawn: () => ({ status: 0, stdout: 'Looks fine.', stderr: '' }) });
    await runLane(p, d, { repoRoot: ROOT });
    const review = d.files[p.reviewPath];
    assert.ok(review.startsWith('> [reviewed-without-source-citations]'), review);
    assert.ok(review.split('\n\n')[1].startsWith('> [incomplete-read]'), review);
  });

  test('a correct restatement → no stamp, complete readCheck', async () => {
    const p = plan('antigravity');
    const d = deps({ files: { ...laneFiles(), ...SESSION }, spawn: () => ({ status: 0, stdout: RESTATED, stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.ok(!d.files[p.reviewPath].includes('[incomplete-read]'));
    assert.equal(r.readCheck.complete, true);
  });

  describe('compaction (a CHECKPOINT in this run\'s transcript)', () => {
    const CACHE = '/home/u/.gemini/antigravity-cli/cache/last_conversations.json';
    const TX = '/home/u/.gemini/antigravity-cli/brain/c1/.system_generated/logs/transcript.jsonl';
    const CHECKPOINT = JSON.stringify({ type: 'CHECKPOINT', content: 'summary' });
    const run = async (before, during) => {
      const p = plan('antigravity');
      const files = { ...laneFiles(), [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX]: before.join('\n') };
      const d = deps({ files, spawn: () => { files[TX] = [...before, ...during].join('\n'); return { status: 0, stdout: RESTATED, stderr: '' }; } });
      const r = await runLane(p, d, { repoRoot: ROOT });
      return { r, review: d.files[p.reviewPath] };
    };

    test('a compaction during this run flags the lane even with a correct restatement', async () => {
      const { r, review } = await run(['{"type":"USER_INPUT"}'], [CHECKPOINT, 'null', '{"type":"PLANNER_RESPONSE"}']);
      assert.equal(r.readCheck.compacted, true);
      assert.equal(r.readCheck.complete, false);
      assert.ok(review.startsWith('> [incomplete-read]'));
    });

    test('an unreadable watermark on the same conversation reports compaction as unknown (#6286 Nit 4)', async () => {
      const p = plan('antigravity');
      const files = { ...laneFiles(), [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX]: CHECKPOINT };
      const d = deps({
        files,
        readFile: (x) => {
          if (x === TX) throw new Error(`EACCES ${x}`);
          if (!(x in files)) throw new Error(`ENOENT ${x}`);
          return files[x];
        },
        spawn: () => ({ status: 0, stdout: RESTATED, stderr: '' }),
      });
      const r = await runLane(p, d, { repoRoot: ROOT });
      assert.equal(r.readCheck.compacted, 'unknown');
      assert.equal(r.readCheck.complete, false);
      assert.match(d.files[p.reviewPath], /^> \[incomplete-read\][^\n]*whether its session compacted its context could not be checked/);
    });

    // Code review 2: a session log that cannot be found or read cannot rule out a compaction.
    const unknownWhen = async (files, readFile) => {
      const p = plan('antigravity');
      const d = deps({ files, ...(readFile ? { readFile } : {}), spawn: () => ({ status: 0, stdout: RESTATED, stderr: '' }) });
      return (await runLane(p, d, { repoRoot: ROOT })).readCheck;
    };

    test('no conversation cache reports compaction as unknown', async () => {
      const r = await unknownWhen(laneFiles());
      assert.deepEqual({ compacted: r.compacted, complete: r.complete }, { compacted: 'unknown', complete: false });
    });

    test('an unparsable conversation cache reports compaction as unknown', async () => {
      const r = await unknownWhen({ ...laneFiles(), [CACHE]: '{not json' });
      assert.equal(r.compacted, 'unknown');
    });

    test('a conversation with no transcript reports compaction as unknown', async () => {
      const r = await unknownWhen({ ...laneFiles(), [CACHE]: JSON.stringify({ [ROOT]: 'c1' }) });
      assert.equal(r.compacted, 'unknown');
    });

    test('a transcript that cannot be read after the run reports compaction as unknown', async () => {
      const files = { ...laneFiles(), [CACHE]: JSON.stringify({ [ROOT]: 'c1' }), [TX]: '{"type":"USER_INPUT"}' };
      let reads = 0;
      const r = await unknownWhen(files, (x) => {
        if (x === TX && (reads += 1) > 1) throw new Error(`EIO ${x}`);
        if (!(x in files)) throw new Error(`ENOENT ${x}`);
        return files[x];
      });
      assert.equal(r.compacted, 'unknown');
    });

    test('a checkpoint from a PRIOR run in the same session does not', async () => {
      const { r } = await run([CHECKPOINT], ['{"type":"PLANNER_RESPONSE"}']);
      assert.equal(r.readCheck.compacted, false);
      assert.equal(r.readCheck.complete, true);
    });
  });

  test('other lanes are not checked (control)', async () => {
    const p = plan('cursor');
    const d = deps({ files: laneFiles(), spawn: () => ({ status: 0, stdout: 'Looks fine. see src/a.ts:3', stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.readCheck, undefined);
    assert.ok(!d.files[p.reviewPath].includes('[incomplete-read]'));
  });
});

describe('runner — openai-compatible handler', () => {
  test('the configured model is used and discovery is skipped', async () => {
    const p = plan('ollama', { 'review.models.ollama': 'pinned' });
    let posted = null;
    const d = deps({
      httpJson: async (url, o) => {
        if (o.method === 'POST') { posted = JSON.parse(o.body); return { ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: 'R' } }] }) }; }
        return { ok: true, status: 200, body: JSON.stringify({ data: [{ id: 'discovered' }] }) };
      },
    });
    const r = await runOpenAiCompatible(p, 'PROMPT', d);
    assert.equal(posted.model, 'pinned');
    assert.equal(r.review, 'R');
  });

  test('an unset model discovers the first from /v1/models', async () => {
    const p = plan('ollama');
    let posted = null;
    const d = deps({
      httpJson: async (url, o) => {
        if (o.method === 'POST') { posted = JSON.parse(o.body); return { ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: 'R' } }] }) }; }
        return { ok: true, status: 200, body: JSON.stringify({ data: [{ id: 'discovered' }] }) };
      },
    });
    await runOpenAiCompatible(p, 'P', d);
    assert.equal(posted.model, 'discovered');
  });

  test('discovery failure falls back to the declared fallbackModel', async () => {
    const p = plan('ollama');
    let posted = null;
    const d = deps({
      httpJson: async (url, o) => {
        if (o.method === 'POST') { posted = JSON.parse(o.body); return { ok: true, status: 200, body: '{}' }; }
        return { ok: false, status: 0, body: '', error: 'refused' };
      },
    });
    await runOpenAiCompatible(p, 'P', d);
    assert.equal(posted.model, 'llama3');
  });

  test('a served-model mismatch warns without failing the review', async () => {
    const p = plan('lm_studio', { 'review.models.lm_studio': 'asked' });
    const d = deps({
      httpJson: async () => ({ ok: true, status: 200, body: JSON.stringify({ model: 'served', choices: [{ message: { content: 'R' } }] }) }),
    });
    const r = await runOpenAiCompatible(p, 'P', d);
    assert.equal(r.review, 'R');
    assert.ok(d.warnings.some((w) => w.includes('served') && w.includes('asked')));
  });

  test('an HTTP error body is preserved for the stub', async () => {
    const p = plan('ollama');
    const d = deps({
      httpJson: async (url, o) =>
        o.method === 'POST'
          ? { ok: false, status: 404, body: '{"error":"no such model"}' }
          : { ok: false, status: 0, body: '' },
    });
    const r = await runOpenAiCompatible(p, 'P', d);
    assert.equal(r.review, '');
    assert.ok(r.rawBody.includes('no such model'));
  });

  test('a non-JSON response body does not throw', async () => {
    const p = plan('ollama');
    const d = deps({ httpJson: async () => ({ ok: true, status: 200, body: '<html>502</html>' }) });
    const r = await runOpenAiCompatible(p, 'P', d);
    assert.equal(r.review, '');
    assert.ok(r.rawBody.includes('502'));
  });
});

describe('runner — orchestration', () => {
  test('an unavailable lane requested EXPLICITLY is surfaced (D4 carve-out)', async () => {
    const p = plan('cursor');
    const d = deps({ hasBinary: () => false });
    const r = await runLane(p, d, { repoRoot: ROOT, explicitlyRequested: true });
    assert.equal(r.ok, false);
    assert.ok(d.warnings.some((w) => w.includes('explicitly requested')));
  });

  test('an unavailable lane nobody asked for is quiet but still reported', async () => {
    const p = plan('cursor');
    const d = deps({ hasBinary: () => false });
    const r = await runLane(p, d, { repoRoot: ROOT, explicitlyRequested: false });
    assert.equal(r.ok, false);
    assert.equal(r.reason, LANE_UNAVAILABLE.MISSING_BINARY);
    assert.deepStrictEqual(d.warnings, []);
  });

  test('a file-arg lane reads its review from the file, not stdout', async () => {
    // Codex writes via -o and its stdout carries Windows teardown noise after the final message
    // (#1698); a stdout redirect would append that to a non-empty file and slip past the guard.
    const p = plan('codex');
    const d = deps({
      files: { [`${RUN}/gsd-review-codex.md`]: 'FROM FILE' },
      spawn: () => ({ status: 0, stdout: 'TEARDOWN NOISE', stderr: '' }),
    });
    await runLane(p, d, { repoRoot: ROOT });
    assert.ok(d.files[p.reviewPath].includes('FROM FILE'));
    assert.ok(!d.files[p.reviewPath].includes('TEARDOWN NOISE'));
  });

  test('stderr is always captured to the sidecar, never discarded', async () => {
    const p = plan('cursor');
    const d = deps({ spawn: () => ({ status: 0, stdout: 'R', stderr: 'a warning' }) });
    await runLane(p, d, { repoRoot: ROOT });
    assert.equal(d.files[p.errPath], 'a warning');
  });

  test('the prompt reaches stdin for a stdin lane', async () => {
    const p = plan('qwen');
    const d = deps({
      files: { [`${RUN}/gsd-review-prompt.md`]: 'THE PLAN' },
      spawn: (b, a, o) => { d.spawns.push({ b, a, o }); return { status: 0, stdout: 'R', stderr: '' }; },
    });
    await runLane(p, d, { repoRoot: ROOT });
    assert.equal(d.spawns[0].o.stdinPath, p.promptPath);
    assert.equal('input' in d.spawns[0].o, false);
  });

  test('a prompt-less lane is fed nothing', async () => {
    const p = plan('coderabbit');
    const d = deps({
      files: { [`${RUN}/gsd-review-prompt.md`]: 'THE PLAN' },
      spawn: (b, a, o) => { d.spawns.push({ b, a, o }); return { status: 0, stdout: 'R', stderr: '' }; },
    });
    await runLane(p, d, { repoRoot: ROOT });
    assert.equal(d.spawns[0].o.stdinPath, undefined);
  });

  test('a stdin lane whose prompt file does not exist is given no stdin file', async () => {
    const p = plan('qwen');
    const d = deps({
      files: {},
      spawn: (b, a, o) => { d.spawns.push({ b, a, o }); return { status: 0, stdout: 'R', stderr: '' }; },
    });
    await runLane(p, d, { repoRoot: ROOT });
    assert.equal(d.spawns[0].o.stdinPath, undefined);
  });

  test('coderabbit findings printed with exit code 1 are kept and exit code is visible (#7644)', async () => {
    const p = plan('coderabbit');
    const findings = 'File: src/app.ts:10\nIssue: Missing null check\n';
    const d = deps({
      files: { [`${RUN}/gsd-review-prompt.md`]: 'THE PLAN' },
      spawn: (b, a, o) => {
        d.spawns.push({ b, a, o });
        return { status: 1, stdout: findings, stderr: 'partial review warning' };
      },
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.ok, true);
    assert.equal(r.stubbed, false);
    assert.equal(r.exitCode, 1);
    assert.deepStrictEqual(d.spawns[0].a, ['review', '--agent']);
    const written = d.files[p.reviewPath] || '';
    assert.ok(written.includes('Missing null check'), `findings must be kept; got: ${written}`);
    assert.ok(written.includes('status 1'), `exit code must be visible in review file; got: ${written}`);
  });

  test('coderabbit empty output with exit code 1 still writes the diagnostic stub with stderr (#7644)', async () => {
    const p = plan('coderabbit');
    const d = deps({
      files: { [`${RUN}/gsd-review-prompt.md`]: 'THE PLAN' },
      spawn: () => ({ status: 1, stdout: '', stderr: 'authentication failed' }),
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.ok, true);
    assert.equal(r.stubbed, true);
    assert.equal(r.exitCode, 1);
    const written = d.files[p.reviewPath] || '';
    assert.ok(written.includes('coderabbit review failed or returned empty output'), written);
    assert.ok(written.includes('authentication failed'), written);
    assert.ok(written.includes('exited with status 1'), written);
  });

  test('every spawn carries a positive timeout', async () => {
    // DEFECT.UNBOUNDED-SUBPROCESS: a frozen sync spawn cannot be interrupted and hangs a whole CI
    // chunk to its 10-minute kill with `# fail 0` and no `not ok`.
    for (const lane of REVIEWER_LANES.filter((l) => l.transport === 'spawn')) {
      const p = plan(lane.slug);
      const d = deps({ spawn: (b, a, o) => { d.spawns.push({ b, a, o }); return { status: 0, stdout: 'R', stderr: '' }; } });
      await runLane(p, d, { repoRoot: ROOT });
      for (const s of d.spawns) {
        assert.ok(s.o.timeoutMs > 0, `${lane.slug} spawned unbounded`);
      }
    }
  });
});

// #3086: spawn errors (ENOENT on Windows .cmd shims, ETIMEDOUT, etc.) must be
// surfaced in the err file so the stub reviewer output explains WHY the lane
// produced nothing, rather than silently dropping the error code.

describe('runner — #3086: spawn errorCode surfaced in err file', () => {
  test('a spawn ENOENT writes the error code to the err file', async () => {
    const p = plan('cursor');
    const d = deps({
      spawn: () => ({ status: null, stdout: '', stderr: '', errorCode: 'ENOENT' }),
    });
    await runLane(p, d, { repoRoot: ROOT });
    const errContent = d.files[p.errPath] || '';
    assert.ok(errContent.includes('ENOENT'),
      `err file must include the spawn error code; got: ${errContent}`);
  });

  test('a spawn ETIMEDOUT writes the error code to the err file', async () => {
    const p = plan('codex');
    const d = deps({
      spawn: () => ({ status: null, stdout: '', stderr: '', errorCode: 'ETIMEDOUT' }),
    });
    await runLane(p, d, { repoRoot: ROOT });
    const errContent = d.files[p.errPath] || '';
    assert.ok(errContent.includes('ETIMEDOUT'),
      `err file must include the spawn error code; got: ${errContent}`);
  });

  test('a successful spawn with stderr does NOT add a spawn error marker', async () => {
    const p = plan('cursor');
    const d = deps({
      spawn: () => ({ status: 0, stdout: '## Review\nok', stderr: 'some warning', errorCode: undefined }),
    });
    await runLane(p, d, { repoRoot: ROOT });
    const errContent = d.files[p.errPath] || '';
    assert.ok(!errContent.includes('[spawn error:'),
      `err file must NOT contain a spawn error marker on success; got: ${errContent}`);
    assert.ok(errContent.includes('some warning'),
      'legitimate stderr should still be written');
  });
});

// Folded from tests/fix-2494-review-claude-gemini-empty-guard.test.cjs (#3334/H3).
//
// #2494 — a failed reviewer lane must be diagnosable, never a silent drop. Before the fix, gemini
// and claude sent stderr to `/dev/null` and wrote nothing on failure. A failed lane — CLI missing,
// unauthenticated, rate-limited, crashed, any exit that writes no stdout — left a zero-byte file
// that `write_reviews` rendered as "a reviewer that ran cleanly with nothing to report", silently
// dropping a lane from the cross-AI consensus while `present_results` reported success. The policy
// is uniform across every lane now rather than fixed per-leg, so these assertions run over the
// whole spawn roster instead of the two legs the issue named.
describe('#2494 — a failed lane writes a diagnosable stub, not a zero-byte file', () => {
  /** Lanes whose empty-output policy is the shared stub (antigravity owns its own diagnostics). */
  const STUB_LANES = REVIEWER_LANES.filter(
    (l) => l.transport === 'spawn' && l.emptyOutput === 'stub-with-stderr',
  );

  function planFor(slug) {
    const lane = REVIEWER_LANES.find((l) => l.slug === slug);
    const r = resolveLanePlan({ lane, configGet: () => undefined, runDir: RUN, repoRoot: ROOT });
    assert.equal(r.ok, true, `${slug} failed to resolve`);
    return r.plan;
  }

  function deps(spawnResult, files = {}) {
    return {
      files,
      // `kimi-code` declares a `command-capability` probe, so the runner spawns `--help` BEFORE the
      // review. Answer that separately or the probe fails and the lane never reaches the invocation
      // this test is about.
      spawn: (binary, argv) =>
        argv && argv.length === 1 && argv[0] === '--help'
          ? { status: 0, stdout: '--output-format', stderr: '' }
          : spawnResult,
      httpJson: async () => ({ ok: true, status: 200, body: '{}' }),
      readFile: (p) => { if (!(p in files)) throw new Error(`ENOENT ${p}`); return files[p]; },
      writeFile: (p, c) => { files[p] = c; },
      exists: (p) => p in files,
      readPlanBounded: (p, max) => (p in files && files[p].length <= max ? files[p] : null),
      hasBinary: () => true,
      configGet: () => undefined,
      homeDir: '/home/u',
      warn: () => {},
    };
  }

  for (const lane of STUB_LANES) {
    test(`${lane.slug}: a lane that exits non-zero with no stdout is stubbed`, async () => {
      const p = planFor(lane.slug);
      const d = deps({ status: 127, stdout: '', stderr: 'command not found' });
      const r = await runLane(p, d, { repoRoot: ROOT });

      assert.equal(r.stubbed, true, 'a failed lane must be reported as stubbed');
      const review = d.files[p.reviewPath];
      assert.ok(review !== undefined, 'a review file must exist after a failed lane');
      assert.notStrictEqual(review.trim(), '', 'the review file must not be empty');
      assert.ok(
        review.includes('failed or returned empty output'),
        'the stub must be distinguishable from a real review',
      );
    });

    test(`${lane.slug}: stderr is captured to a .err sidecar, never discarded`, async () => {
      // The sidecar is the difference between "this lane failed" and "this lane failed BECAUSE…".
      // Without it every failure mode looks identical to every other.
      const p = planFor(lane.slug);
      const d = deps({ status: 1, stdout: '', stderr: 'HTTP 429 rate limited' });
      await runLane(p, d, { repoRoot: ROOT });

      assert.equal(d.files[p.errPath], 'HTTP 429 rate limited', 'stderr must reach the sidecar');
      assert.ok(
        d.files[p.reviewPath].includes('HTTP 429 rate limited'),
        'and must be surfaced in the stub, where a reader will actually see it',
      );
      assert.ok(p.reviewPath.endsWith('.md'), 'review output path unchanged');
    });
  }

  test('a successful review passes through untouched', async () => {
    const p = planFor('cursor');
    const d = deps({ status: 0, stdout: 'Looks good.\n', stderr: '' });
    const r = await runLane(p, d, { repoRoot: ROOT });

    assert.equal(r.stubbed, false);
    assert.ok(d.files[p.reviewPath].includes('Looks good.'));
    assert.ok(
      !d.files[p.reviewPath].includes('failed or returned empty output'),
      'a real review must never carry the failure header',
    );
  });

  test('no lane sends stderr to /dev/null — the sidecar is unconditional', async () => {
    // The original defect in one line, asserted over the whole roster rather than the two legs the
    // issue named: the policy is uniform now, and a future lane must not be able to opt out.
    for (const lane of STUB_LANES) {
      const p = planFor(lane.slug);
      const d = deps({ status: 0, stdout: 'ok', stderr: 'a warning' });
      await runLane(p, d, { repoRoot: ROOT });
      assert.equal(d.files[p.errPath], 'a warning', `${lane.slug} discarded stderr`);
    }
  });
});

// Folded from tests/fix-2605-review-local-server-empty-guard.test.cjs (#3334/H3).
//
// #2605 — the local OpenAI-compatible lanes (ollama / lm_studio / llama.cpp) dropped silently. The
// original defects, all of which made a failed lane indistinguishable from a clean empty review:
// bare `curl -s` suppressed curl's own error text; the response was piped straight into `jq` so the
// BODY — where an OpenAI-compatible server puts its error JSON on an HTTP 4xx/5xx while curl still
// exits 0 — was discarded unread; nothing was written when content was empty, so the file never
// existed and `write_reviews` omitted the section entirely; and a whitespace-only reply passed the
// byte-counting `[ ! -s … ]` guard as a successful review.
describe('#2605 local OpenAI-compatible lanes produce diagnosable output', () => {
  const HTTP_LANES = REVIEWER_LANES.filter((l) => l.transport === 'openai-http');

  function planFor(slug, config = {}) {
    const lane = REVIEWER_LANES.find((l) => l.slug === slug);
    const r = resolveLanePlan({ lane, configGet: (k) => config[k], runDir: RUN, repoRoot: ROOT });
    assert.equal(r.ok, true);
    return r.plan;
  }

  /**
   * These lanes declare an `http-reachable` probe, so the runner performs a GET on /v1/models BEFORE
   * the chat call. The stub must answer that separately — otherwise the lane is reported unreachable
   * and never reaches the invocation these tests are actually about.
   */
  function reachableThen(chatResponse) {
    return async (url, opts) =>
      opts.method === 'GET'
        ? { ok: true, status: 200, body: JSON.stringify({ object: 'list', data: [{ id: 'stub-model' }] }) }
        : (typeof chatResponse === 'function' ? chatResponse(url, opts) : chatResponse);
  }

  function deps(httpJson, files = { [`${RUN}/gsd-review-prompt.md`]: 'PLAN' }) {
    const warnings = [];
    return {
      files,
      warnings,
      spawn: () => ({ status: 0, stdout: '', stderr: '' }),
      httpJson,
      readFile: (p) => { if (!(p in files)) throw new Error(`ENOENT ${p}`); return files[p]; },
      writeFile: (p, c) => { files[p] = c; },
      exists: (p) => p in files,
      readPlanBounded: (p, max) => (p in files && files[p].length <= max ? files[p] : null),
      hasBinary: () => true,
      configGet: () => undefined,
      homeDir: '/home/u',
      warn: (m) => warnings.push(m),
    };
  }

  const okBody = (content) => ({
    ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content } }] }),
  });

  for (const lane of HTTP_LANES) {
    test(`${lane.slug}: an unreachable endpoint produces a stub carrying the transport error`, async () => {
      const p = planFor(lane.slug);
      const d = deps(reachableThen({ ok: false, status: 0, body: '', error: 'ECONNREFUSED' }));
      const r = await runLane(p, d, { repoRoot: ROOT });
      assert.equal(r.stubbed, true);
      assert.ok(d.files[p.reviewPath].includes('ECONNREFUSED'),
        'the transport error must be visible — bare `curl -s` used to swallow it');
    });

    test(`${lane.slug}: an HTTP error body is preserved in the stub`, async () => {
      // The body is the ONLY evidence on a 4xx/5xx: such a server returns its error JSON there and
      // curl still exits 0, so stderr is empty. The old pipe into jq discarded it.
      const p = planFor(lane.slug);
      const d = deps(reachableThen({ ok: false, status: 404, body: '{"error":"model not found"}' }));
      await runLane(p, d, { repoRoot: ROOT });
      assert.ok(d.files[p.reviewPath].includes('Raw response body:'));
      assert.ok(d.files[p.reviewPath].includes('model not found'));
    });

    test(`${lane.slug}: an empty 200 response still produces a file`, async () => {
      // Previously nothing was written, so the file never existed, write_reviews omitted the
      // section, and the result was indistinguishable from the reviewer never being selected.
      const p = planFor(lane.slug);
      const d = deps(reachableThen(okBody('')));
      const r = await runLane(p, d, { repoRoot: ROOT });
      assert.equal(r.stubbed, true);
      assert.ok(d.files[p.reviewPath] !== undefined, 'a file must exist even on an empty reply');
      assert.ok(d.files[p.reviewPath].includes('failed or returned empty output'));
    });

    test(`${lane.slug}: a whitespace-only response is empty, not a successful review`, async () => {
      // `[ ! -s … ]` counted BYTES, so "   " passed as a real review.
      const p = planFor(lane.slug);
      const d = deps(reachableThen(okBody('   \n\t ')));
      const r = await runLane(p, d, { repoRoot: ROOT });
      assert.equal(r.stubbed, true);
    });

    test(`${lane.slug}: a reply that is exactly an echo option is NOT misclassified`, async () => {
      // `echo "$VAR"` would write 0 bytes for `-n`/`-e`/`-E`. Nothing here goes through echo, so
      // this is structurally impossible now — locked anyway.
      const p = planFor(lane.slug);
      const d = deps(reachableThen(okBody('-n')));
      const r = await runLane(p, d, { repoRoot: ROOT });
      assert.equal(r.stubbed, false);
      assert.ok(d.files[p.reviewPath].includes('-n'));
      assert.ok(!d.files[p.reviewPath].includes('failed or returned empty output'));
    });

    test(`${lane.slug}: a successful review passes through untouched`, async () => {
      const p = planFor(lane.slug);
      const d = deps(reachableThen(okBody('## Findings\nreal review')));
      const r = await runLane(p, d, { repoRoot: ROOT });
      assert.equal(r.stubbed, false);
      assert.ok(d.files[p.reviewPath].includes('## Findings'));
      assert.ok(!d.files[p.reviewPath].includes('failed or returned empty output'));
    });
  }

  // NOTE: 'a served-model mismatch is warned about, not silently accepted' (originally in
  // fix-2605-review-local-server-empty-guard.test.cjs) was DROPPED here as a genuine duplicate of
  // "runner — openai-compatible handler > a served-model mismatch warns without failing the review"
  // above: same lane (lm_studio), same call path (runOpenAiCompatible directly), same assertion
  // shape (review content + a warning naming both the served and asked-for model), differing only
  // in the literal string labels used for the mismatched model names.

  test('neither jq nor curl is required by any of these lanes', () => {
    // The dependency is gone, not merely satisfied: parsing is JSON.parse and the request is
    // in-process. `jq` is absent on stock Windows/Git-Bash (#2589), which gated these lanes.
    for (const lane of HTTP_LANES) {
      assert.deepStrictEqual([...lane.requiresBinaries], [], `${lane.slug} still declares a binary`);
    }
  });
});

// Folded from tests/fix-2794-review-qwen-empty-guard.test.cjs (#3334/H3).
//
// #2794 — the qwen reviewer leg was the last one still sending stderr to /dev/null. Every other lane
// captured stderr to a `.err` sidecar and appended it to the stub (#2494/#2605); qwen wrote a bare
// "failed or returned empty output." with no diagnostic at all, so a missing binary, an auth prompt
// and a rate-limit were indistinguishable from each other AND from a clean empty review.
describe('#2794 qwen reviewer stderr capture', () => {
  function planFor(slug) {
    const lane = REVIEWER_LANES.find((l) => l.slug === slug);
    const r = resolveLanePlan({ lane, configGet: () => undefined, runDir: RUN, repoRoot: ROOT });
    assert.equal(r.ok, true);
    return r.plan;
  }

  function deps(spawnResult, files = {}, hasBinary = () => true) {
    return {
      files,
      spawn: () => spawnResult,
      httpJson: async () => ({ ok: true, status: 200, body: '{}' }),
      readFile: (p) => { if (!(p in files)) throw new Error(`ENOENT ${p}`); return files[p]; },
      writeFile: (p, c) => { files[p] = c; },
      exists: (p) => p in files,
      readPlanBounded: (p, max) => (p in files && files[p].length <= max ? files[p] : null),
      hasBinary,
      configGet: () => undefined,
      homeDir: '/home/u',
      warn: () => {},
    };
  }

  test('writes the review on success', async () => {
    const p = planFor('qwen');
    const d = deps({ status: 0, stdout: '## Qwen findings\nall good\n', stderr: '' });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.stubbed, false);
    assert.ok(d.files[p.reviewPath].includes('## Qwen findings'));
  });

  test('a failed lane surfaces its stderr in the review stub', async () => {
    const p = planFor('qwen');
    const d = deps({ status: 1, stdout: '', stderr: 'auth required: run `qwen login`' });
    await runLane(p, d, { repoRoot: ROOT });
    assert.ok(d.files[p.reviewPath].includes('auth required'),
      'the diagnostic must reach the review, not just the sidecar');
    assert.equal(d.files[p.errPath], 'auth required: run `qwen login`');
  });

  test('a silently empty lane still produces a diagnosable stub', async () => {
    const p = planFor('qwen');
    const d = deps({ status: 0, stdout: '', stderr: '' });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.stubbed, true);
    assert.ok(d.files[p.reviewPath].includes('failed or returned empty output'));
  });

  test('a missing qwen binary reports unavailable rather than an empty review', async () => {
    // Stronger than the original: the lane is now reported with a TYPED reason before it is ever
    // spawned, instead of producing a stub that looked the same as every other failure.
    const p = planFor('qwen');
    const d = deps({ status: 0, stdout: '', stderr: '' }, {}, () => false);
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'missing_binary');
    assert.equal(d.files[p.reviewPath], undefined, 'no review file for a lane that never ran');
  });

  test('the sidecar is structural — no lane can opt out of it', async () => {
    // The #2794 defect was one lane diverging from a convention every other lane followed. There is
    // no per-lane place to diverge any more; this asserts that directly.
    for (const lane of REVIEWER_LANES.filter((l) => l.transport === 'spawn')) {
      const p = planFor(lane.slug);
      assert.ok(p.errPath.endsWith('.err'), `${lane.slug} must declare a stderr sidecar`);
      assert.notEqual(p.errPath, '/dev/null');
    }
  });
});

// #3194 — a source-grounded lane's grounding is VERIFIED from its review output, never trusted
// from its declaration. The cursor lane declares evidenceClass 'source-grounded', but nothing at
// invocation obliged grounding and nothing verified it, so measured plan-only reviews (zero real
// file:line citations, invented PLAN-line references) rode the declared class at full consensus
// weight — the weakest review getting the strongest weight, silently. The fix stamps a
// down-weight marker onto a citation-free review BEFORE it reaches {run_dir}/gsd-review-<slug>.md,
// and the Consensus Summary step recognizes the marker exactly as it already recognizes
// [reviewed-without-repo-access] (#2176).
describe('#3194 — evidence grounding is verified from review output, not declared', () => {
  const MARKER = '[reviewed-without-source-citations]';

  // The measured failure shape: a review of the pasted plan text only, restating the plan's own
  // claims with invented plan-line references — "line 42", "L12-L18" — and NO file path anywhere,
  // which is what separates a plan-line reference from a source citation.
  const PLAN_ONLY = [
    '## Review',
    '',
    'The plan looks broadly sound. Per step 2 (see line 42) the executor writes the phase',
    'artifact, and the roadmap item at line 5 is already covered by step 1 (L12-L18).',
    'One concern: the verification at line 77 lacks a timeout.',
  ].join('\n');

  const CITED = `${PLAN_ONLY}\n\nHowever, src/executor/run-phase.cts:214 has no timeout guard.`;

  describe('stampUngroundedReview — the citation check, table-tested at 0 vs 1', () => {
    test('a plan-only review with invented plan-line references IS stamped', () => {
      const out = stampUngroundedReview(PLAN_ONLY);
      assert.ok(out.startsWith(`> ${MARKER}`), 'the marker must be prepended to the head');
      assert.ok(/down-weight/i.test(out), 'the stamp must instruct down-weighting');
      assert.ok(out.endsWith(PLAN_ONLY), 'the review body must survive verbatim after the stamp');
    });

    test('a single real file:line citation keeps the review at full weight', () => {
      assert.equal(stampUngroundedReview(CITED), CITED, 'a grounded review passes through untouched');
    });

    test('citation shapes: paths, backticks, root files, ranges, windows separators, absolutes', () => {
      for (const body of [
        'see src/foo.cts:42 for the guard',
        'see `src/foo.cts:42` for the guard',
        'README.md:12 documents the flag',
        'a/b/c.py:7-9 duplicates the loop',
        'src\\foo.cts:42 windows path',
        '(src/foo.cts:42) in parens',
        'absolute /Users/u/repo/src/x.ts:9 citation',
      ]) {
        assert.ok(!stampUngroundedReview(body).includes(MARKER), `${body} must count as grounded`);
      }
    });

    test('non-citations: bare line refs, times, URLs — none count as grounding', () => {
      for (const body of [
        'see line 42',
        'plan line 5 says',
        'the run took 12:30',
        'server at http://localhost:8080 responded',
        'fetch https://example.com/x first',
      ]) {
        assert.ok(stampUngroundedReview(body).includes(MARKER), `${body} must not count as grounded`);
      }
    });

    test('empty and whitespace-only reviews pass through unstamped', () => {
      // The empty-output policy owns that case with a diagnostic stub; the stamp must not
      // decorate a stub.
      assert.equal(stampUngroundedReview(''), '');
      assert.equal(stampUngroundedReview('  \n'), '  \n');
    });

    test('an already-stamped review is not stamped twice', () => {
      const once = stampUngroundedReview(PLAN_ONLY);
      assert.ok(once.includes(MARKER));
      assert.equal(stampUngroundedReview(once), once, 'stamping must be idempotent');
    });
  });

  describe('runLane — the stamp reaches {run_dir}/gsd-review-<slug>.md', () => {
    test('cursor: zero citations → the review file carries the down-weight marker', async () => {
      const p = plan('cursor');
      const d = deps({ spawn: () => ({ status: 0, stdout: PLAN_ONLY, stderr: '' }) });
      await runLane(p, d, { repoRoot: ROOT });
      assert.ok(
        d.files[p.reviewPath].startsWith(`> ${MARKER}`),
        'the marker must be prepended before the review is written',
      );
    });

    test('cursor: one citation → full weight, no marker', async () => {
      const p = plan('cursor');
      const d = deps({ spawn: () => ({ status: 0, stdout: CITED, stderr: '' }) });
      await runLane(p, d, { repoRoot: ROOT });
      assert.ok(!d.files[p.reviewPath].includes(MARKER));
    });

    test('coderabbit (diff-only): NOT stamped — its existing weighting must not change', async () => {
      // Out-of-scope surface: CodeRabbit is already down-weighted via its declared diff-only
      // class; the citation check must not add a second, redundant signal on top.
      const p = plan('coderabbit');
      const d = deps({ spawn: () => ({ status: 0, stdout: PLAN_ONLY, stderr: '' }) });
      await runLane(p, d, { repoRoot: ROOT });
      assert.ok(!d.files[p.reviewPath].includes(MARKER));
    });

    test('ollama (openai-http, source-grounded): the http path stamps too', async () => {
      // The probe GET on /v1/models must be answered separately or the lane never reaches the
      // chat call these assertions are about (same shape as the #2605 suite's reachableThen).
      const laneDeps = (content) => deps({
        httpJson: async (url, opts) =>
          opts.method === 'GET'
            ? { ok: true, status: 200, body: JSON.stringify({ object: 'list', data: [{ id: 'stub-model' }] }) }
            : {
                ok: true, status: 200,
                body: JSON.stringify({ choices: [{ message: { content } }] }),
              },
      });

      const d0 = laneDeps(PLAN_ONLY);
      const p0 = plan('ollama');
      await runLane(p0, d0, { repoRoot: ROOT });
      assert.ok(
        d0.files[p0.reviewPath].startsWith(`> ${MARKER}`),
        'zero citations must stamp on the http path',
      );

      const d1 = laneDeps(CITED);
      const p1 = plan('ollama');
      await runLane(p1, d1, { repoRoot: ROOT });
      assert.ok(!d1.files[p1.reviewPath].includes(MARKER), 'a citation must not stamp');
    });
  });

  test('the resolved plan carries the declared evidenceClass (#3194 seam)', () => {
    // The runner gates the stamp on this field; before #3194 the plan did not carry it at all,
    // so the executor had no access to the declaration it was supposed to verify.
    assert.equal(plan('cursor').evidenceClass, 'source-grounded');
    assert.equal(plan('ollama').evidenceClass, 'source-grounded');
    assert.equal(plan('coderabbit').evidenceClass, 'diff-only');
  });

  test('the Consensus Summary step recognizes the marker, like [reviewed-without-repo-access]', () => {
    // The down-weight only happens if the consensus instruction knows the marker. This locks
    // the review.md prose to the runner's stamp so the two cannot drift apart silently.
    const prose = fs.readFileSync(REVIEW_MD, 'utf-8');
    const step = prose.slice(prose.indexOf('## Consensus Summary'));
    assert.ok(step.length > 0, 'review.md must carry a Consensus Summary step');
    assert.ok(step.includes(MARKER), 'the consensus step must name the ungrounded marker');
    assert.ok(
      step.includes('[reviewed-without-repo-access]'),
      'the existing blind-review recognition must survive alongside it',
    );
    assert.ok(step.includes('[incomplete-read]'), 'the #5491 proof-of-reading marker must be recognized too');
  });
});

/* ------------------------------------------------------------------ *
 * #2295 — the resolved model, recorded per lane
 * ------------------------------------------------------------------ */

/** A `transcript_full.jsonl` body: one compact JSON value per line. */
const jsonl = (...entries) => entries.map((e) => JSON.stringify(e)).join('\n');

/** The Antigravity on-disk paths, both of them, for a given conversation id. */
const CACHE = '/home/u/.gemini/antigravity-cli/cache/last_conversations.json';
const fullPath = (id) => `/home/u/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript_full.jsonl`;
const txPath = (id) => `/home/u/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`;

describe('#2295 — MODEL_SOURCE contract', () => {
  test('the member set is locked — adding one is three coordinated changes', () => {
    // Same discipline PARITY_VIOLATION and LANE_UNAVAILABLE already carry: enum + emitting site
    // + this assertion. A new source that never reaches a caller is not a feature.
    assert.deepEqual(Object.keys(MODEL_SOURCE).sort(), [
      'BANNER', 'PINNED', 'REQUESTED', 'SERVED', 'TRANSCRIPT', 'UNKNOWN',
    ]);
    assert.equal(Object.isFrozen(MODEL_SOURCE), true, 'the enum must be frozen');
  });

  test('the unresolved sentinel satisfies the value-source biconditional', () => {
    // The biconditional is the whole readability contract of the frontmatter block: a reader must
    // be able to tell "nothing recorded" from "nothing to look at" without a second lookup.
    assert.equal(UNRESOLVED_MODEL.value, null);
    assert.equal(UNRESOLVED_MODEL.source, MODEL_SOURCE.UNKNOWN);
    assert.equal(Object.isFrozen(UNRESOLVED_MODEL), true);
  });
});

describe('#2295 — parseModelBanner', () => {
  test('parses a bare banner line', () => {
    assert.equal(parseModelBanner('model: gpt-5.6-sol'), 'gpt-5.6-sol');
  });

  test('tolerates banner chrome and leading whitespace', () => {
    const banner = [
      '  OpenAI Codex  (v0.144.3)',
      '--------',
      '  model: gpt-5.6-sol',
      'workdir: /repo',
    ].join('\n');
    assert.equal(parseModelBanner(banner), 'gpt-5.6-sol');
  });

  test('an adjacent reasoning-effort line is not absorbed into the value', () => {
    assert.equal(parseModelBanner('model: gpt-5.6-sol\nreasoning effort: high'), 'gpt-5.6-sol');
  });

  test('CRLF parses identically to LF', () => {
    assert.equal(parseModelBanner('model: gpt-5.6-sol\r\nworkdir: /repo\r\n'), 'gpt-5.6-sol');
  });

  test('no model line yields null', () => {
    assert.equal(parseModelBanner('OpenAI Codex\nworkdir: /repo'), null);
  });

  test('an empty or whitespace-only value yields null', () => {
    assert.equal(parseModelBanner('model:'), null);
    assert.equal(parseModelBanner('model:    '), null);
  });

  test('TWO DIFFERENT values are ambiguous and yield null — never first-wins', () => {
    // Postel's modern caveat: liberal must not mean "guess silently". Two candidates is an
    // ambiguity, and picking one would attribute the review to a model on a coin flip.
    assert.equal(parseModelBanner('model: gpt-5.6-sol\nmodel: o4-mini'), null);
  });

  test('two IDENTICAL values are not ambiguous', () => {
    assert.equal(parseModelBanner('model: gpt-5.6-sol\nmodel: gpt-5.6-sol'), 'gpt-5.6-sol');
  });

  test('the scan window boundary holds at limit-1, limit and limit+1', () => {
    const at = (n) => parseModelBanner([...Array(n).fill('noise'), 'model: gpt-5.6-sol'].join('\n'));
    assert.equal(at(BANNER_SCAN_LINES - 2), 'gpt-5.6-sol', 'limit-1 is inside the window');
    assert.equal(at(BANNER_SCAN_LINES - 1), 'gpt-5.6-sol', 'limit is inside the window');
    assert.equal(at(BANNER_SCAN_LINES), null, 'limit+1 is outside the window');
  });

  test('an over-long value is rejected rather than truncated', () => {
    assert.equal(
      parseModelBanner(`model: ${'m'.repeat(MODEL_VALUE_MAX - 1)}`),
      'm'.repeat(MODEL_VALUE_MAX - 1),
      'one under the cap is still a model',
    );
    assert.equal(
      parseModelBanner(`model: ${'m'.repeat(MODEL_VALUE_MAX)}`),
      'm'.repeat(MODEL_VALUE_MAX),
      'exactly at the cap is still a model',
    );
    assert.equal(parseModelBanner(`model: ${'m'.repeat(MODEL_VALUE_MAX + 1)}`), null);
  });

  test('degenerate inputs yield null without throwing', () => {
    for (const input of ['', '\n', '\r\n', '   ', 'x'.repeat(100000)]) {
      assert.equal(parseModelBanner(input), null);
    }
  });

  test('a hostile value is recorded inert, never interpreted', () => {
    // The value is data on its way to a markdown frontmatter field. It is never re-emitted as
    // argv and never shell-interpolated, so the contract is simply "verbatim or rejected".
    assert.equal(parseModelBanner('model: $(rm -rf /)'), '$(rm -rf /)');
    assert.equal(parseModelBanner('model: `id`; echo pwned'), '`id`; echo pwned');
  });

  test('the unset sentinels are not models', () => {
    // Shared with the config path rather than re-derived — one source for "what counts as
    // unset", so the two can never disagree.
    for (const v of ['null', 'undefined']) assert.equal(parseModelBanner(`model: ${v}`), null);
  });

  test('a control character in the value is rejected — DEL and unit separator', () => {
    // The line-split already isolates `\n`/`\r` before a banner value is ever built, so those
    // two are covered structurally here; the remaining C0/DEL range still reaches
    // `normalizeModelValue` inside one line and must be refused the same way.
    assert.equal(parseModelBanner(`model: gpt-5${String.fromCharCode(127)}`), null, 'DEL');
    assert.equal(parseModelBanner(`model: gpt-5${String.fromCharCode(31)}`), null, 'unit separator');
    assert.equal(parseModelBanner(`model: gpt-5${String.fromCharCode(9)}sol`), null, 'tab');
  });

  test('a colon-bearing model id still parses in full — the fix must not over-reject', () => {
    assert.equal(parseModelBanner('model: llama3:70b'), 'llama3:70b');
  });
});

describe('#2295 — parseTranscriptModel', () => {
  test('parses a top-level settings model', () => {
    assert.equal(
      parseTranscriptModel(jsonl({ type: 'SETTINGS', model: 'Gemini 3.5 Flash (Medium)' })),
      'Gemini 3.5 Flash (Medium)',
    );
  });

  test('parses a model nested one level under a settings wrapper', () => {
    // Depth is BOUNDED AT TWO and stated, not recursive: the wrapper key name is not knowable
    // without guessing, but the depth is. Anything deeper degrades to unknown.
    assert.equal(
      parseTranscriptModel(jsonl({ type: 'SETTINGS', settings: { model: 'Gemini 3.5 Flash (Medium)' } })),
      'Gemini 3.5 Flash (Medium)',
    );
  });

  test('a model buried at depth three is NOT found', () => {
    assert.equal(parseTranscriptModel(jsonl({ a: { b: { model: 'too-deep' } } })), null);
  });

  test('the LAST settings entry wins', () => {
    const body = jsonl(
      { type: 'SETTINGS', model: 'first' },
      { source: 'MODEL', content: 'a review' },
      { type: 'SETTINGS', model: 'second' },
    );
    assert.equal(parseTranscriptModel(body), 'second');
  });

  test('prose merely containing the word model is ignored', () => {
    const body = jsonl({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'the model: gpt-5 is wrong here' });
    assert.equal(parseTranscriptModel(body), null);
  });

  test('a line parsing to null is ignored (typeof null === object)', () => {
    assert.equal(parseTranscriptModel(['null', JSON.stringify({ model: 'real' })].join('\n')), 'real');
    assert.equal(parseTranscriptModel('null'), null);
  });

  test('array, scalar and string lines are ignored', () => {
    assert.equal(parseTranscriptModel(jsonl([{ model: 'in-an-array' }], 7, 'a string')), null);
  });

  test('one unparseable line does not poison the file', () => {
    const body = ['{not json', JSON.stringify({ model: 'survivor' }), 'also{ not'].join('\n');
    assert.equal(parseTranscriptModel(body), 'survivor');
  });

  test('a non-string model value is ignored, never coerced', () => {
    assert.equal(parseTranscriptModel(jsonl({ model: 0 }, { model: true }, { model: { id: 'x' } })), null);
  });

  test('prototype keys never resolve as a model', () => {
    // Own-property lookup only. A transcript is third-party JSON on a trust boundary; a
    // `constructor`-shaped entry must not walk up to Object.prototype.
    assert.equal(parseTranscriptModel('{"__proto__":{"model":"polluted"}}'), null);
    assert.equal(parseTranscriptModel('{"constructor":{"model":"polluted"}}'), null);
    assert.equal({}.model, undefined, 'no global prototype was mutated');
  });

  test('degenerate transcripts yield null without throwing', () => {
    for (const input of ['', '\n\n', '   \r\n  ', '[]', '{}']) {
      assert.equal(parseTranscriptModel(input), null);
    }
  });

  test('CRLF transcripts parse identically', () => {
    assert.equal(parseTranscriptModel(`${JSON.stringify({ model: 'crlf-ok' })}\r\n`), 'crlf-ok');
  });

  test('a newline in a recovered value cannot forge a frontmatter key', () => {
    // The sharpest reach of this defect: a value carrying `\n` lands verbatim in REVIEWS.md YAML
    // frontmatter, so this exact shape forges a `reviewers:` sibling key if not refused.
    const NL = String.fromCharCode(10);
    const hostile = JSON.stringify({ model: `gemini${NL}reviewers: [forged]${NL}model_sources:` });
    assert.equal(parseTranscriptModel(hostile), null);
  });

  test('every C0 control, DEL and every C1 control is rejected the same way', () => {
    for (const code of [10, 13, 9, 31, 127, 128, 159]) {
      const hostile = JSON.stringify({ model: `gemini${String.fromCharCode(code)}x` });
      assert.equal(parseTranscriptModel(hostile), null, `code ${code}`);
    }
  });

  test('a colon-bearing and a space-bearing model id still parse — the fix must not over-reject', () => {
    assert.equal(parseTranscriptModel(jsonl({ model: 'llama3:70b' })), 'llama3:70b');
    assert.equal(parseTranscriptModel(jsonl({ model: 'Gemini 3.5 Flash (Medium)' })), 'Gemini 3.5 Flash (Medium)');
  });
});

describe('#2295 — resolveLanePlan records only a model that was APPLIED', () => {
  test('a configured model that reached argv is recorded on the plan', () => {
    const p = plan('cursor', { 'review.models.cursor': 'cursor-3-pro' });
    assert.equal(p.model, 'cursor-3-pro');
    assert.ok(p.argv.includes('cursor-3-pro'), 'and it really is in argv');
  });

  test('an unset config yields no plan model', () => {
    assert.equal(plan('cursor').model, null);
  });

  test('a lane declaring no modelConfigKey records no model', () => {
    assert.equal(plan('qwen').model, null);
    assert.equal(plan('coderabbit').model, null);
  });

  test('the unset sentinels do not become a model', () => {
    for (const v of ['', '   ', 'null', 'undefined']) {
      assert.equal(plan('cursor', { 'review.models.cursor': v }).model, null, `sentinel ${JSON.stringify(v)}`);
    }
  });

  test('a non-string config value is not coerced into a model', () => {
    for (const v of [0, 42, true, { id: 'x' }, ['x']]) {
      assert.equal(plan('cursor', { 'review.models.cursor': v }).model, null);
    }
  });

  test('a lane with a modelConfigKey but NO modelArg records nothing — it never reached argv', () => {
    // The gap this closes: a third-party overlay body can declare a model key and forget the
    // argument that carries it. The CLI then reviews with its own default while the config says
    // otherwise. Recording the config value here would assert a model that never ran — the
    // inverse of the very failure #2295 exists to end.
    const cursor = REVIEWER_LANES.find((l) => l.slug === 'cursor');
    const lane = {
      ...cursor,
      slug: 'noarg',
      modelConfigKey: 'review.models.noarg',
      invoke: { ...cursor.invoke, modelArg: null },
    };
    const r = resolveLanePlan({
      lane,
      configGet: (k) => (k === 'review.models.noarg' ? 'ghost-model' : undefined),
      runDir: RUN,
      repoRoot: ROOT,
    });
    assert.equal(r.ok, true);
    assert.equal(r.plan.model, null, 'a model that never reached argv is not a resolved model');
    assert.ok(!r.plan.argv.includes('ghost-model'), 'and it really is absent from argv');
  });

  test('the http plan model field is unchanged', () => {
    assert.equal(plan('ollama', { 'review.models.ollama': 'llama3' }).model, 'llama3');
    assert.equal(plan('ollama').model, null);
  });
});

describe('#2295 — runLane reports the resolved model', () => {
  test('a pinned spawn model is reported as pinned', async () => {
    const p = plan('cursor', { 'review.models.cursor': 'cursor-3-pro' });
    const d = deps({ spawn: () => ({ status: 0, stdout: 'a review with src/x.ts:10 evidence', stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'cursor-3-pro', source: MODEL_SOURCE.PINNED });
  });

  test('a file-output lane recovers its model from the stdout banner', async () => {
    const p = plan('codex');
    const d = deps({
      spawn: () => ({ status: 0, stdout: 'model: gpt-5.6-sol\nworkdir: /repo', stderr: '' }),
      files: { [p.outputTarget.path]: 'a review citing src/x.ts:10' },
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'gpt-5.6-sol', source: MODEL_SOURCE.BANNER });
  });

  test('a file-output lane recovers its model from the stderr banner', async () => {
    const p = plan('codex');
    const d = deps({
      spawn: () => ({ status: 0, stdout: '', stderr: 'model: gpt-5.6-sol' }),
      files: { [p.outputTarget.path]: 'a review citing src/x.ts:10' },
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'gpt-5.6-sol', source: MODEL_SOURCE.BANNER });
  });

  test('a pinned model outranks a banner', async () => {
    const p = plan('codex', { 'review.models.codex': 'o4-mini' });
    const d = deps({
      spawn: () => ({ status: 0, stdout: 'model: gpt-5.6-sol', stderr: '' }),
      files: { [p.outputTarget.path]: 'a review citing src/x.ts:10' },
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'o4-mini', source: MODEL_SOURCE.PINNED });
  });

  test('a STDOUT lane never parses its own review text as a banner', async () => {
    // The headline negative. A stdout lane's review lands in exactly the buffer the banner scan
    // would read, so a review that DISCUSSES a model would be recorded as that lane's model.
    const p = plan('cursor');
    const d = deps({
      spawn: () => ({ status: 0, stdout: 'model: gpt-5 is the wrong choice, see src/x.ts:10', stderr: '' }),
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, UNRESOLVED_MODEL, 'review prose is not a banner');
  });

  test('an unavailable lane reports unknown and still reports its reason', async () => {
    const p = plan('cursor');
    const r = await runLane(p, deps({ hasBinary: () => false }), { repoRoot: ROOT });
    assert.equal(r.ok, false);
    assert.equal(r.reason, LANE_UNAVAILABLE.MISSING_BINARY);
    assert.deepEqual(r.model, UNRESOLVED_MODEL);
  });

  test('a lane blocked on egress reports unknown and spawns nothing', async () => {
    const p = plan('ollama');
    const d = deps();
    const r = await runLane(p, d, { repoRoot: ROOT, consentedHost: 'http://elsewhere:1234' });
    assert.equal(r.ok, false);
    assert.equal(r.reason, LANE_UNAVAILABLE.EGRESS_HOST_CHANGED);
    assert.deepEqual(r.model, UNRESOLVED_MODEL);
    assert.equal(d.spawns.length, 0);
  });

  test('#7971: a lane consented with no host is blocked and names the command that asks again', async () => {
    const { NO_HOST_AT_CONSENT } = require('../gsd-core/bin/lib/review-lane-invocation.cjs');
    const p = plan('ollama');
    const d = deps();
    const r = await runLane(p, d, { repoRoot: ROOT, consentedHost: NO_HOST_AT_CONSENT, capabilityId: 'acme-reviewer' });
    assert.equal(typeof NO_HOST_AT_CONSENT, 'string');
    assert.equal(r.reason, LANE_UNAVAILABLE.EGRESS_HOST_CHANGED);
    assert.equal(r.consentedHost, NO_HOST_AT_CONSENT);
    assert.equal(r.consentCommand, 'gsd_exec capability update acme-reviewer --scope project');
  });

  test('a stubbed lane still reports the model it invoked', async () => {
    // #2073 mode 2 is exactly this shape: a pinned model that 404s server-side exits 0 with empty
    // output. The model is the diagnosis, so dropping it on the stub path throws away the evidence.
    const p = plan('codex', { 'review.models.codex': 'does-not-exist' });
    const d = deps({ spawn: () => ({ status: 0, stdout: '', stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.stubbed, true);
    assert.deepEqual(r.model, { value: 'does-not-exist', source: MODEL_SOURCE.PINNED });
  });

  test('a review.models.cursor configured with an embedded newline records UNRESOLVED_MODEL, not pinned', async () => {
    // `configString` (review-lane-invocation.cjs) is pre-existing and out of scope — it does not
    // strip control characters, so `plan.model` itself still carries the hostile value. The
    // rejection MUST happen at the `resolveSpawnModel` pinned arm, the one choke point every
    // recorded model routes through, so a control character configured into `review.models.<slug>`
    // never reaches the REVIEWS.md frontmatter as a `pinned` value.
    const NL = String.fromCharCode(10);
    const hostile = `cursor-3-pro${NL}reviewers: [forged]`;
    const p = plan('cursor', { 'review.models.cursor': hostile });
    assert.equal(p.model, hostile, 'the pre-existing configString gate is unchanged — out of scope here');
    const d = deps({ spawn: () => ({ status: 0, stdout: 'a review citing src/x.ts:10', stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, UNRESOLVED_MODEL, 'refused at the recordedModel choke point, not silently rewritten');
  });
});

describe('#2295 — resolveLanePlan records effort only when it actually expanded', () => {
  test('effortArgs + effortValue on an argv-effort-channel lane sets plan.effort', () => {
    const lane = REVIEWER_LANES.find((l) => l.slug === 'codex');
    assert.equal(lane.invoke.effortChannel, 'argv');
    const r = resolveLanePlan({
      lane,
      configGet: () => undefined,
      runDir: RUN,
      repoRoot: ROOT,
      effortArgs: ['-c', 'model_reasoning_effort=low'],
      effortValue: 'low',
    });
    assert.equal(r.ok, true);
    assert.equal(r.plan.effort, 'low');
  });

  test('the same lane with an empty effortArgs records no effort', () => {
    const lane = REVIEWER_LANES.find((l) => l.slug === 'codex');
    const r = resolveLanePlan({
      lane,
      configGet: () => undefined,
      runDir: RUN,
      repoRoot: ROOT,
      effortArgs: [],
      effortValue: 'low',
    });
    assert.equal(r.ok, true);
    assert.equal(r.plan.effort, null);
  });

  test('a lane whose effortChannel is not argv records no effort, even with an effortValue passed', () => {
    const lane = REVIEWER_LANES.find((l) => l.slug === 'cursor');
    assert.equal(lane.invoke.effortChannel, 'none', 'cursor must declare no argv effort channel for this test to be meaningful');
    const r = resolveLanePlan({
      lane,
      configGet: () => undefined,
      runDir: RUN,
      repoRoot: ROOT,
      effortArgs: ['-c', 'model_reasoning_effort=low'],
      effortValue: 'low',
    });
    assert.equal(r.ok, true);
    assert.equal(r.plan.effort, null);
  });
});

describe('#2295 — the recorded model carries an applied reasoning effort', () => {
  /** A plan with an effort really expanded into argv, built the same way `resolveLanePlan` is in production. */
  function planWithEffort(slug, config, effortValue) {
    const lane = REVIEWER_LANES.find((l) => l.slug === slug);
    const r = resolveLanePlan({
      lane,
      configGet: (k) => config[k],
      runDir: RUN,
      repoRoot: ROOT,
      effortArgs: ['--effort', effortValue],
      effortValue,
    });
    assert.equal(r.ok, true, `${slug} failed to resolve`);
    return r.plan;
  }

  test('a lane with no applied effort records the bare model id, unchanged (regression guard)', async () => {
    const p = plan('cursor', { 'review.models.cursor': 'cursor-3-pro' });
    assert.equal(p.effort, null);
    const d = deps({ spawn: () => ({ status: 0, stdout: 'a review with src/x.ts:10 evidence', stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'cursor-3-pro', source: MODEL_SOURCE.PINNED });
  });

  test('a pinned codex model plus an applied effort records "o4-mini (reasoning=low)"', async () => {
    const p = planWithEffort('codex', { 'review.models.codex': 'o4-mini' }, 'low');
    const d = deps({
      spawn: () => ({ status: 0, stdout: '', stderr: '' }),
      files: { [p.outputTarget.path]: 'a review citing src/x.ts:10' },
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'o4-mini (reasoning=low)', source: MODEL_SOURCE.PINNED });
  });

  test('a banner-recovered model plus an applied effort records "gpt-5.6-sol (reasoning=low)"', async () => {
    const p = planWithEffort('codex', {}, 'low');
    const d = deps({
      spawn: () => ({ status: 0, stdout: 'model: gpt-5.6-sol', stderr: '' }),
      files: { [p.outputTarget.path]: 'a review citing src/x.ts:10' },
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'gpt-5.6-sol (reasoning=low)', source: MODEL_SOURCE.BANNER });
  });

  test('an applied effort with no recoverable model still records UNRESOLVED_MODEL — never a bare (reasoning=low)', async () => {
    const p = planWithEffort('codex', {}, 'low');
    const d = deps({
      spawn: () => ({ status: 0, stdout: 'no banner line here', stderr: '' }),
      files: { [p.outputTarget.path]: 'a review citing src/x.ts:10' },
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, UNRESOLVED_MODEL);
  });

  test('an effort value carrying a control character is refused — bare model id, no suffix', async () => {
    const NL = String.fromCharCode(10);
    const p = planWithEffort('codex', { 'review.models.codex': 'o4-mini' }, `low${NL}evil`);
    const d = deps({
      spawn: () => ({ status: 0, stdout: '', stderr: '' }),
      files: { [p.outputTarget.path]: 'a review citing src/x.ts:10' },
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'o4-mini', source: MODEL_SOURCE.PINNED });
  });
});

describe('#2295 — antigravity recovers its model from transcript_full.jsonl', () => {
  const CONV = 'conv-1';
  const settings = (m) => JSON.stringify({ type: 'SETTINGS', model: m });
  const response = (c) => JSON.stringify({ source: 'MODEL', status: 'DONE', type: 'PLANNER_RESPONSE', content: c });

  /** deps with both transcripts seeded; `full` is the transcript_full body. */
  const agyDeps = (full, { tx = '', cache = { [ROOT]: CONV } } = {}) =>
    deps({
      files: {
        [CACHE]: JSON.stringify(cache),
        [txPath(CONV)]: tx,
        [fullPath(CONV)]: full,
      },
      spawn: () => ({ status: 0, stdout: 'a review citing src/x.ts:10', stderr: '' }),
    });

  test("a settings entry written AFTER the watermark is this run's model", async () => {
    const before = settings('Gemini 3.5 Flash (Medium)');
    const d = agyDeps(before);
    // The watermark is taken pre-spawn; the spawn appends the real settings line.
    d.spawn = () => {
      d.files[fullPath(CONV)] = [before, settings('Gemini 3.5 Pro')].join('\n');
      return { status: 0, stdout: 'a review citing src/x.ts:10', stderr: '' };
    };
    const r = await runLane(plan('antigravity'), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'Gemini 3.5 Pro', source: MODEL_SOURCE.TRANSCRIPT });
  });

  test("a same-session PRE-watermark entry is accepted — the session model is still this run's", async () => {
    // Deliberately looser than the review body's staleness rule, and for a stated reason:
    // last_conversations.json is keyed by WORKSPACE, so a matching conv-id means agy reused the
    // same session. That session's model IS the model this run ran under. A strict
    // post-watermark-only scan would report `unknown` for most real runs.
    const r = await runLane(plan('antigravity'), agyDeps(settings('Gemini 3.5 Flash (Medium)')), { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'Gemini 3.5 Flash (Medium)', source: MODEL_SOURCE.TRANSCRIPT });
  });

  test('an unreadable full transcript declines rather than guessing', async () => {
    // #3118's fail-closed shape, applied to the model arm: a file that indisputably exists but
    // could not be read is not the same fact as an absent one.
    const d = agyDeps(settings('Gemini 3.5 Pro'));
    const realRead = d.readFile;
    d.readFile = (p) => {
      if (p === fullPath(CONV)) throw new Error('EACCES');
      return realRead(p);
    };
    const r = await runLane(plan('antigravity'), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, UNRESOLVED_MODEL);
  });

  test('a read failure never fails the lane — the review is still written', async () => {
    const d = agyDeps(settings('Gemini 3.5 Pro'));
    const realRead = d.readFile;
    d.readFile = (p) => {
      if (p === fullPath(CONV)) throw new Error('EACCES');
      return realRead(p);
    };
    const p = plan('antigravity');
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.ok, true);
    assert.ok(d.files[p.reviewPath], 'the review must still land on disk');
  });

  test('an absent cache, an absent transcript and a corrupt cache all yield unknown', async () => {
    const noCache = deps({ spawn: () => ({ status: 0, stdout: 'a review citing src/x.ts:10', stderr: '' }) });
    assert.deepEqual((await runLane(plan('antigravity'), noCache, { repoRoot: ROOT })).model, UNRESOLVED_MODEL);

    const noTx = deps({
      files: { [CACHE]: JSON.stringify({ [ROOT]: CONV }) },
      spawn: () => ({ status: 0, stdout: 'a review citing src/x.ts:10', stderr: '' }),
    });
    assert.deepEqual((await runLane(plan('antigravity'), noTx, { repoRoot: ROOT })).model, UNRESOLVED_MODEL);

    for (const corrupt of ['null', '[]', '{not json']) {
      const d = deps({
        files: { [CACHE]: corrupt, [fullPath(CONV)]: settings('never-read') },
        spawn: () => ({ status: 0, stdout: 'a review citing src/x.ts:10', stderr: '' }),
      });
      assert.deepEqual(
        (await runLane(plan('antigravity'), d, { repoRoot: ROOT })).model,
        UNRESOLVED_MODEL,
        `corrupt cache ${corrupt}`,
      );
    }
  });

  test('the workspace lookup stays case-insensitive', async () => {
    const d = agyDeps(settings('Gemini 3.5 Pro'), { cache: { [ROOT.toUpperCase()]: CONV } });
    const r = await runLane(plan('antigravity'), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'Gemini 3.5 Pro', source: MODEL_SOURCE.TRANSCRIPT });
  });

  test('a pinned agy model short-circuits the transcript arm entirely', async () => {
    const d = agyDeps(settings('Gemini 3.5 Flash (Medium)'));
    const p = plan('antigravity', { 'review.models.agy': 'Gemini 3.5 Pro' });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'Gemini 3.5 Pro', source: MODEL_SOURCE.PINNED });
  });

  test('a transcript whose only entries are responses yields unknown', async () => {
    const r = await runLane(plan('antigravity'), agyDeps(response('a review')), { repoRoot: ROOT });
    assert.deepEqual(r.model, UNRESOLVED_MODEL);
  });
});

describe('#2295 — openai-http reports what the server actually served', () => {
  const httpDeps = (body, { status = 200, ok = true, models } = {}) =>
    deps({
      httpJson: async (url) =>
        url.endsWith('/v1/models')
          ? { ok: true, status: 200, body: JSON.stringify({ data: models ? [{ id: models }] : [] }) }
          : { ok, status, body },
    });

  const completion = (extra) => JSON.stringify({
    ...extra,
    choices: [{ message: { content: 'a review citing src/x.ts:10' } }],
  });

  test('a served model is recorded as served', async () => {
    const d = httpDeps(completion({ model: 'llama3:70b' }), { models: 'llama3:8b' });
    const r = await runLane(plan('ollama'), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'llama3:70b', source: MODEL_SOURCE.SERVED });
  });

  test('served outranks pinned AND the existing mismatch warning still fires', async () => {
    const d = httpDeps(completion({ model: 'llama3:70b' }));
    const r = await runLane(plan('ollama', { 'review.models.ollama': 'llama3:8b' }), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'llama3:70b', source: MODEL_SOURCE.SERVED },
      'what actually ran beats what was asked for');
    assert.ok(d.warnings.some((w) => w.includes('served model')), 'the ADR-2782 mismatch warning must survive');
  });

  test('a discovered model with no served echo is recorded as requested', async () => {
    const d = httpDeps(completion({}), { models: 'llama3:8b' });
    const r = await runLane(plan('ollama'), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'llama3:8b', source: MODEL_SOURCE.REQUESTED });
  });

  test('the declared fallbackModel is recorded as requested when discovery finds nothing', async () => {
    const d = httpDeps(completion({}));
    const p = plan('ollama');
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: p.fallbackModel, source: MODEL_SOURCE.REQUESTED });
  });

  test('an unparseable body still records what was requested', async () => {
    const d = httpDeps('<html>502 Bad Gateway</html>', { models: 'llama3:8b' });
    const r = await runLane(plan('ollama'), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'llama3:8b', source: MODEL_SOURCE.REQUESTED });
  });

  test('an http failure with an empty body still records what was requested', async () => {
    const d = httpDeps('', { ok: false, status: 500, models: 'llama3:8b' });
    const r = await runLane(plan('ollama'), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'llama3:8b', source: MODEL_SOURCE.REQUESTED });
  });

  test('a non-string served model is ignored, never coerced', async () => {
    const d = httpDeps(completion({ model: 42 }), { models: 'llama3:8b' });
    const r = await runLane(plan('ollama'), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'llama3:8b', source: MODEL_SOURCE.REQUESTED });
  });

  test('a server echoing a control-character-bearing model falls back to requested, never a forged served value', async () => {
    // The sharpest reach of this defect: an OpenAI-compatible server is REMOTE-controlled, and its
    // response body's `model` field lands verbatim in REVIEWS.md frontmatter as `served` unless
    // refused at the same choke point as every other arm.
    const NL = String.fromCharCode(10);
    const d = httpDeps(completion({ model: `llama3:70b${NL}reviewers: [forged]` }), { models: 'llama3:8b' });
    const r = await runLane(plan('ollama'), d, { repoRoot: ROOT });
    assert.deepEqual(r.model, { value: 'llama3:8b', source: MODEL_SOURCE.REQUESTED });
  });
});

describe('#2295 — properties (pinned seed, bounded runs)', () => {
  /** Deterministic: pinned seed, bounded runs, replay data printed on failure. */
  const FC = { seed: 2295, numRuns: 300 };

  const wellFormed = (v) =>
    v === null || (typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= MODEL_VALUE_MAX);

  test('parseModelBanner is total and its output is always well-formed', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.string({ unit: 'grapheme' }),
          fc.array(fc.string(), { maxLength: 60 }).map((a) => a.join('\n')),
        ),
        (input) => wellFormed(parseModelBanner(input)),
      ),
      FC,
    );
  });

  test('parseTranscriptModel is total and its output is always well-formed', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.array(fc.jsonValue(), { maxLength: 20 }).map((vs) => vs.map((v) => JSON.stringify(v)).join('\n')),
        ),
        (input) => wellFormed(parseTranscriptModel(input)),
      ),
      FC,
    );
  });

  test('every reported spawn model satisfies the value-source biconditional', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('claude', 'codex', 'antigravity', 'cursor', 'coderabbit'),
        fc.option(fc.string(), { nil: undefined }),
        fc.string(),
        (slug, configured, stdout) => {
          const lane = REVIEWER_LANES.find((l) => l.slug === slug);
          const key = lane.modelConfigKey;
          const r = resolveLanePlan({
            lane,
            configGet: (k) => (key && k === key ? configured : undefined),
            runDir: RUN,
            repoRoot: ROOT,
          });
          if (!r.ok) return true;
          const reported = resolveSpawnModel(
            r.plan,
            { stdout, stderr: '' },
            { convId: '', lines: 0, fullLines: 0 },
            deps(),
            ROOT,
          );
          const isUnknown = reported.source === MODEL_SOURCE.UNKNOWN;
          return isUnknown === (reported.value === null) && wellFormed(reported.value);
        },
      ),
      FC,
    );
  });
});

describe('#5963 — readCappedBody bounds a probe body read', () => {
  const { readCappedBody, probeBody } = require('../gsd-core/bin/lib/http-body-cap.cjs');
  const CAP = 16;
  const respond = (text) => new Response(text);

  test('limit-1, limit and limit+1 bytes: whole body up to the cap, truncated beyond it', async () => {
    assert.equal((await readCappedBody(respond('a'.repeat(CAP - 1)), CAP)).length, CAP - 1);
    assert.equal((await readCappedBody(respond('a'.repeat(CAP)), CAP)).length, CAP);
    assert.equal((await readCappedBody(respond('a'.repeat(CAP + 1)), CAP)).length, CAP);
  });

  test('a truncated body fails the models-listing shape check, an in-cap one passes', async () => {
    const listing = JSON.stringify({ object: 'list', data: [{ id: 'm' }] });
    assert.equal(isOpenAiModelsListing(await readCappedBody(respond(listing), listing.length)), true);
    assert.equal(isOpenAiModelsListing(await readCappedBody(respond(listing), listing.length - 1)), false);
  });

  test('an endless stream is cancelled after the cap, not drained', async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(c) { pulls += 1; c.enqueue(new TextEncoder().encode('a'.repeat(8))); },
      cancel() { cancelled = true; },
    });
    const out = await readCappedBody(new Response(stream), CAP);
    assert.equal(out.length, CAP);
    await new Promise((r) => setImmediate(r));
    assert.equal(cancelled, true);
    assert.ok(pulls < 10, `stream pulled ${pulls} times`);
  });

  test('multi-chunk bodies: a chunk straddling the cap is trimmed to it', async () => {
    const enc = new TextEncoder();
    const chunked = (parts) => new Response(new ReadableStream({
      start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); },
    }));
    assert.equal(await readCappedBody(chunked(['a'.repeat(10), 'b'.repeat(10)]), CAP), 'a'.repeat(10) + 'b'.repeat(6));
    assert.equal(await readCappedBody(chunked(['a'.repeat(8), 'b'.repeat(8), 'c']), CAP), 'a'.repeat(8) + 'b'.repeat(8));
  });

  test('probeBody: a 2xx body is read only when readBody is set; non-2xx and status-only return empty', async () => {
    const ok = () => new Response('hello', { status: 200 });
    assert.equal(await probeBody(ok(), true), 'hello');
    assert.equal(await probeBody(ok(), false), '');
    assert.equal(await probeBody(new Response('nope', { status: 404 }), true), '');
    assert.equal(await probeBody(new Response('x', { status: 500 }), true), '');
    assert.equal(await probeBody(new Response(null, { status: 204 }), true), '');
  });

  test('a response with no body reads as empty', async () => {
    assert.equal(await readCappedBody({ body: null }, CAP), '');
  });
});

// #6488: a lane that ran and answered must report where its review and error output were written, or the
// code-review workflow's `results.filter((r) => r.ok && r.reviewPath)` drops every lane and the external
// evidence block is always empty. The dispatcher tests stub `invoke` with a reviewPath, which hid the gap.
describe('runner — a lane result reports its review and error file locations (#6488)', () => {
  test('a spawn lane that answered carries reviewPath and errPath', async () => {
    const p = plan('qwen');
    const d = deps({ spawn: () => ({ status: 0, stdout: '# Review\n- finding', stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.ok, true);
    assert.equal(r.reviewPath, p.reviewPath);
    assert.equal(r.errPath, p.errPath);
  });

  test('a spawn lane that wrote a diagnostic stub still reports where the stub is', async () => {
    const p = plan('qwen');
    const d = deps({ spawn: () => ({ status: 0, stdout: '', stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.ok, true);
    assert.equal(r.stubbed, true);
    assert.equal(r.reviewPath, p.reviewPath);
    assert.equal(r.errPath, p.errPath);
    assert.ok(p.reviewPath in d.files, 'the reported file exists');
  });

  test('an antigravity lane that wrote its diagnostic stub still reports where it is', async () => {
    const p = plan('antigravity');
    const d = deps({ spawn: () => ({ status: 0, stdout: '', stderr: '' }) });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.ok, true);
    assert.equal(r.stubbed, true);
    assert.equal(r.reviewPath, p.reviewPath);
    assert.equal(r.errPath, p.errPath);
    assert.ok(p.reviewPath in d.files, 'the reported file exists');
  });

  test('an http lane that answered carries reviewPath and errPath', async () => {
    const p = plan('ollama');
    const d = deps({
      httpJson: async (_url, opts) => (opts.method === 'GET'
        ? { ok: true, status: 200, body: JSON.stringify({ data: [{ id: 'm1' }] }) }
        : { ok: true, status: 200, body: JSON.stringify({ model: 'm1', choices: [{ message: { content: '# Review\n- finding' } }] }) }),
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.ok, true);
    assert.equal(r.reviewPath, p.reviewPath);
    assert.equal(r.errPath, p.errPath);
  });

  test('a lane that did not run (blocked egress) reports no locations', async () => {
    const p = plan('ollama');
    const r = await runLane(p, deps(), { consentedHost: 'http://elsewhere.example', repoRoot: ROOT });
    assert.equal(r.ok, false);
    assert.equal(r.reviewPath, undefined);
    assert.equal(r.errPath, undefined);
  });
});

/* ------------------------------------------------------------------ *
 * #4811 — a present citation must resolve against the file it names
 * ------------------------------------------------------------------ */

describe('#4811 — citation-resolution check', () => {
  // A plan set of one 386-line plan, the shape the issue observed: the review cites a line that only
  // exists as an offset into the assembled combined prompt.
  const PLAN_REL = '.planning/phases/02-x/02-32-PLAN.md';
  const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const PROMPT = `## Plans to Review\n#### ${PLAN_REL}\n${lines(386)}`;
  const repoFiles = (extra = {}) => ({ [`${ROOT}/${PLAN_REL}`]: lines(386), [`${ROOT}/src/a.ts`]: lines(10), ...extra });

  const spawnDeps = (review, extra = {}) => {
    const p = plan('claude');
    const d = deps({
      files: { ...repoFiles(extra), [p.promptPath]: PROMPT },
      spawn: () => ({ status: 0, stdout: review, stderr: '' }),
    });
    return { p, d };
  };

  test('a spawn lane notes a citation past the end of its file, with the real line count', async () => {
    const { p, d } = spawnDeps(`HIGH: the guard is missing (${PLAN_REL}:2489-2525).\n`);
    await runLane(p, d, { repoRoot: ROOT });
    const out = d.files[p.reviewPath];
    assert.ok(out.includes(UNRESOLVED_CITATIONS_MARKER), out);
    assert.ok(out.includes(`${PLAN_REL}:2489-2525`), out);
    assert.ok(out.includes('386 lines'), out);
  });

  test('an openai-http lane notes the same citation', async () => {
    const p = plan('ollama');
    const review = `HIGH: see ${PLAN_REL}:2489.`;
    const d = deps({
      files: { ...repoFiles(), [p.promptPath]: PROMPT },
      httpJson: async (url, o) =>
        o.method === 'POST'
          ? { ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: review } }] }) }
          : { ok: true, status: 200, body: JSON.stringify({ data: [{ id: 'm' }] }) },
    });
    const r = await runLane(p, d, { repoRoot: ROOT });
    assert.equal(r.ok, true);
    const out = d.files[p.reviewPath];
    assert.ok(out.includes(UNRESOLVED_CITATIONS_MARKER), out);
    assert.ok(out.includes(`${PLAN_REL}:2489`) && out.includes('386 lines'), out);
  });

  test('a review whose citations all resolve is written unchanged', async () => {
    const review = `Strength: ${PLAN_REL}:386 and src/a.ts:1-10 hold.\n`;
    const { p, d } = spawnDeps(review);
    await runLane(p, d, { repoRoot: ROOT });
    assert.equal(d.files[p.reviewPath], review);
  });

  test('a citation to a file missing from the repo is noted, not thrown', async () => {
    const { p, d } = spawnDeps('Concern: src/missing.ts:4 is wrong.\n');
    await runLane(p, d, { repoRoot: ROOT });
    const out = d.files[p.reviewPath];
    assert.ok(out.includes('src/missing.ts:4'), out);
    assert.ok(out.includes('no such file in the repo'), out);
  });

  test('the file\'s last line resolves; one past it does not', () => {
    const d = deps({ files: repoFiles() });
    const at = (n) => noteUnresolvedCitations(`see src/a.ts:${n}`, ROOT, d);
    assert.equal(at(9), 'see src/a.ts:9');
    assert.equal(at(10), 'see src/a.ts:10');
    assert.ok(at(11).includes(UNRESOLVED_CITATIONS_MARKER));
    assert.ok(at(11).includes('src/a.ts:11 (src/a.ts has 10 lines)'));
  });

  test('line 0 does not resolve', () => {
    const d = deps({ files: repoFiles() });
    assert.ok(noteUnresolvedCitations('see src/a.ts:0', ROOT, d).includes(UNRESOLVED_CITATIONS_MARKER));
  });

  test('a range is checked at both ends', () => {
    const d = deps({ files: repoFiles() });
    assert.equal(noteUnresolvedCitations('see src/a.ts:2-10', ROOT, d), 'see src/a.ts:2-10');
    assert.ok(noteUnresolvedCitations('see src/a.ts:2-11', ROOT, d).includes('src/a.ts:2-11'));
  });

  test('a path outside the repo is noted and never read', () => {
    const reads = [];
    const d = deps({ files: { ...repoFiles(), '/etc/hosts': 'x\n', '/x.ts': 'x\n' } });
    d.readPlanBounded = (p, max) => { reads.push(p); return p in d.files && d.files[p].length <= max ? d.files[p] : null; };
    const out = noteUnresolvedCitations('see /etc/hosts:1 and ../x.ts:1 and src/a.ts:1', ROOT, d);
    assert.ok(out.includes('/etc/hosts:1 (no such file in the repo)'), out);
    assert.ok(out.includes('../x.ts:1 (no such file in the repo)'), out);
    assert.deepEqual(reads, [`${ROOT}/src/a.ts`]);
  });

  test('an absolute path inside the repo is checked like a relative one', () => {
    const d = deps({ files: repoFiles() });
    assert.equal(noteUnresolvedCitations(`see ${ROOT}/src/a.ts:3`, ROOT, d), `see ${ROOT}/src/a.ts:3`);
    assert.ok(noteUnresolvedCitations(`see ${ROOT}/src/a.ts:30`, ROOT, d).includes('has 10 lines'));
  });

  test('a file that cannot be read within bounds is not flagged', () => {
    const d = deps({ files: repoFiles() });
    d.readPlanBounded = () => null; // a directory, a FIFO, or a file over the cap
    assert.equal(noteUnresolvedCitations('see src/a.ts:999', ROOT, d), 'see src/a.ts:999');
  });

  test('a throwing filesystem seam never throws out of the check', () => {
    const d = deps({ files: repoFiles() });
    d.exists = () => { throw new Error('EACCES'); };
    assert.equal(noteUnresolvedCitations('see src/a.ts:999', ROOT, d), 'see src/a.ts:999');
    const d2 = deps({ files: repoFiles() });
    d2.readPlanBounded = () => { throw new Error('EIO'); };
    assert.equal(noteUnresolvedCitations('see src/a.ts:999', ROOT, d2), 'see src/a.ts:999');
  });


  test('a file cited twice is read once and each bad citation is listed once', () => {
    const reads = [];
    const d = deps({ files: repoFiles() });
    d.readPlanBounded = (p) => { reads.push(p); return d.files[p] ?? null; };
    const out = noteUnresolvedCitations('src/a.ts:20, src/a.ts:20, src/a.ts:21', ROOT, d);
    assert.deepEqual(reads, [`${ROOT}/src/a.ts`]);
    const note = out.slice(out.indexOf(`> ${UNRESOLVED_CITATIONS_MARKER}`));
    assert.equal(note.split('src/a.ts:20 (').length - 1, 1, note);
    assert.equal(note.split('src/a.ts:21 (').length - 1, 1, note);
  });


  test('wrapped and backslash citations resolve to the named file', () => {
    const d = deps({ files: repoFiles() });
    for (const text of ['`src/a.ts:12`', '(src/a.ts:12)', '[src/a.ts:12]', '**src/a.ts:12**', 'src\\a.ts:12']) {
      const out = noteUnresolvedCitations(`see ${text}`, ROOT, d);
      assert.ok(out.includes('src/a.ts:12 (src/a.ts has 10 lines)'), `${text} -> ${out}`);
    }
  });

  test('the line count matches an editor\'s for CRLF, no trailing newline, and an empty file', () => {
    const d = deps({ files: { [`${ROOT}/crlf.md`]: 'a\r\nb\r\nc\r\n', [`${ROOT}/bare.md`]: 'a\nb\nc', [`${ROOT}/empty.md`]: '' } });
    assert.equal(noteUnresolvedCitations('crlf.md:3 bare.md:3', ROOT, d), 'crlf.md:3 bare.md:3');
    assert.ok(noteUnresolvedCitations('crlf.md:4', ROOT, d).includes('crlf.md has 3 lines'));
    assert.ok(noteUnresolvedCitations('bare.md:4', ROOT, d).includes('bare.md has 3 lines'));
    assert.ok(noteUnresolvedCitations('empty.md:1', ROOT, d).includes('empty.md has 0 lines'));
  });

  test('URLs, times, versions and bare line references are not citations', () => {
    for (const text of ['https://host/a/b.ts:12', 'http://localhost:8080', 'at 12:30 today', 'node v1.2:3', 'see line 42', 'L12-L18', 'C:\\x\\a.ts:3']) {
      assert.deepEqual(extractCitations(text), [], text);
    }
  });

  test('a bare plan filename resolves through the prompt\'s plan headers', async () => {
    const { p, d } = spawnDeps('HIGH: 02-32-PLAN.md:2489 is unsafe.\n');
    await runLane(p, d, { repoRoot: ROOT });
    const out = d.files[p.reviewPath];
    assert.ok(out.includes('02-32-PLAN.md:2489') && out.includes('386 lines'), out);
  });

  test('a bare filename that is not at the root is looked up among the files git lists', () => {
    const d = deps({ files: repoFiles({ [`${ROOT}/src/index.ts`]: lines(10) }), repoFiles: () => ['src/index.ts', 'README.md'] });
    assert.equal(noteUnresolvedCitations('see index.ts:5', ROOT, d), 'see index.ts:5');
    const out = noteUnresolvedCitations('see index.ts:11', ROOT, d);
    assert.ok(out.includes('index.ts:11 (index.ts has 10 lines)'), out);
  });

  test('a bare filename that two plans share, or that no file has, is noted with a request for its path', () => {
    const d = deps({ files: repoFiles(), repoFiles: () => ['src/a.ts'] });
    const two = noteUnresolvedCitations('see 02-32-PLAN.md:1', ROOT, d, { planPaths: ['a/02-32-PLAN.md', 'b/02-32-PLAN.md'] });
    assert.ok(two.includes('02-32-PLAN.md:1 (names more than one reviewed plan; cite the repo-relative path)'), two);
    const none = noteUnresolvedCitations('see review.md:220', ROOT, d);
    assert.ok(none.includes('review.md:220 (no file of that name in the repo)'), none);
  });

  test('a bare filename that two tracked files share is noted with a request for its path', () => {
    const d = deps({ files: repoFiles(), repoFiles: () => ['src/index.ts', 'lib/index.ts'] });
    const out = noteUnresolvedCitations('see index.ts:1', ROOT, d);
    assert.ok(out.includes('index.ts:1 (names more than one file in the repo; cite the repo-relative path)'), out);
  });

  test('prose that reads as a bare filename is noted as no file of that name', () => {
    const d = deps({ files: repoFiles(), repoFiles: () => ['src/a.ts', 'README.md'] });
    const out = noteUnresolvedCitations('Connect to example.com:443 on Node.js:18', ROOT, d);
    assert.ok(out.includes('example.com:443 (no file of that name in the repo)'), out);
    assert.ok(out.includes('Node.js:18 (no file of that name in the repo)'), out);
  });

  test('a bare filename is unchecked when git cannot list the files: absent, null or throwing seam', () => {
    const review = 'see index.ts:5';
    assert.equal(noteUnresolvedCitations(review, ROOT, deps({ files: repoFiles() })), review);
    assert.equal(noteUnresolvedCitations(review, ROOT, deps({ files: repoFiles(), repoFiles: () => null })), review);
    const throwing = deps({ files: repoFiles(), repoFiles: () => { throw new Error('git missing'); } });
    assert.equal(noteUnresolvedCitations(review, ROOT, throwing), review);
  });

  test('the repo is listed at most once per review, however many bare names are cited', () => {
    let calls = 0;
    const d = deps({ files: repoFiles(), repoFiles: () => { calls += 1; return ['src/a.ts']; } });
    noteUnresolvedCitations('x.md:1 y.md:2 z.md:3 w.md:4', ROOT, d);
    assert.equal(calls, 1);
    const none = deps({ files: repoFiles(), repoFiles: () => { calls += 1; return null; } });
    noteUnresolvedCitations('x.md:1 y.md:2 z.md:3', ROOT, none);
    assert.equal(calls, 2, 'a null listing is not retried within one review');
  });

  test('a control character never reaches the note and never joins a citation path', () => {
    const d = deps({ files: repoFiles() });
    const out = noteUnresolvedCitations('see src/a\x1b[31m.ts:99 and src/zz.ts:5', ROOT, d);
    const note = out.slice(out.indexOf(`> ${UNRESOLVED_CITATIONS_MARKER}`));
    assert.ok(note.startsWith('> '), out);
    assert.ok(!note.includes('\x1b'), JSON.stringify(note));
    assert.deepEqual(extractCitations('x\x1ba.ts:3').map((c) => c.path), ['a.ts']);
    for (const c of extractCitations('src/a\x1b[31m.ts:99 \x07b.ts:1 \x7fc.ts:2')) {
      assert.ok([...c.path].every((ch) => ch.charCodeAt(0) > 0x1f && ch.charCodeAt(0) !== 0x7f), JSON.stringify(c));
    }
    const c1 = noteUnresolvedCitations('see src/a\u009bb.ts:99 src/c\u202ed.ts:98', ROOT, deps({ files: repoFiles(), repoFiles: () => [] }));
    const note1 = c1.slice(c1.indexOf(`> ${UNRESOLVED_CITATIONS_MARKER}`));
    assert.ok(note1.startsWith('> '), c1);
    assert.ok(!note1.includes('\u009b') && !note1.includes('\u202e'), JSON.stringify(note1));
    assert.ok(note1.includes('b.ts:99 (no file of that name in the repo)') && note1.includes('d.ts:98 (no file of that name in the repo)'), JSON.stringify(note1));
  });

  test('a path git lists once per merge stage is one file, not several', () => {
    const d = deps({
      files: repoFiles({ [`${ROOT}/src/index.ts`]: lines(3) }),
      repoFiles: () => ['src/index.ts', 'src/index.ts', 'src/index.ts'],
    });
    assert.equal(noteUnresolvedCitations('see index.ts:2', ROOT, d), 'see index.ts:2');
    const out = noteUnresolvedCitations('see index.ts:9', ROOT, d);
    assert.ok(out.includes('index.ts has 3 lines'), out);
    assert.ok(!out.includes('names more than one file'), out);
  });

  test('a listed path containing a backslash is matched verbatim', () => {
    const d = deps({ files: repoFiles(), repoFiles: () => ['dir/a\\b.ts'] });
    const out = noteUnresolvedCitations('see b.ts:1', ROOT, d);
    assert.ok(out.includes('b.ts:1 (no file of that name in the repo)'), out);
  });

  test('the note never becomes a leading discount marker', async () => {
    const review = `> [reviewed-without-repo-access] blind.\n\nHIGH: ${PLAN_REL}:2489.\n`;
    const d = deps({ files: repoFiles() });
    const out = noteUnresolvedCitations(review, ROOT, d);
    assert.ok(out.startsWith(review), out);
    assert.ok(out.includes(UNRESOLVED_CITATIONS_MARKER));
    const flagged = noteUnresolvedCitations(`HIGH: ${PLAN_REL}:2489.`, ROOT, d);
    assert.ok(flagged.startsWith('HIGH:'), flagged);
    assert.ok(!/^> \[(?:reviewed-without-repo-access|reviewed-without-source-citations|incomplete-read)\]/m.test(flagged), flagged);
  });

  test('diff-only lanes are not checked', async () => {
    const p = plan('coderabbit');
    const review = `src/a.ts:999 has an issue\n`;
    const d = deps({ files: repoFiles(), spawn: () => ({ status: 0, stdout: review, stderr: '' }) });
    await runLane(p, d, { repoRoot: ROOT });
    assert.equal(d.files[p.reviewPath], review);
  });

  test('an empty review gets the stub, not a note', async () => {
    const { p, d } = spawnDeps('');
    await runLane(p, d, { repoRoot: ROOT });
    assert.ok(!d.files[p.reviewPath].includes(UNRESOLVED_CITATIONS_MARKER));
  });

  test('extractCitations is total: it never throws and always returns an array', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        assert.ok(Array.isArray(extractCitations(s)));
      }),
      { seed: 4811, numRuns: 500 },
    );
  });

  test('a review citing only in-range lines is never changed', () => {
    const d = deps({ files: repoFiles() });
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 10 }), { maxLength: 8 }), fc.string({ maxLength: 40 }), (ns, filler) => {
        const safe = filler.replace(/[:/\\.]/g, ' ');
        const review = `${safe} ${ns.map((n) => `src/a.ts:${n}`).join(' ')}`;
        assert.equal(noteUnresolvedCitations(review, ROOT, d), review);
      }),
      { seed: 4811, numRuns: 300 },
    );
  });
});

describe('#4811 — citation check bounds, parity and linearity', () => {
  const lines10 = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

  const capRun = (n) => {
    const files = {};
    const cites = [];
    for (let i = 0; i < n; i += 1) {
      files[`${ROOT}/f${i}.ts`] = 'one\n';
      cites.push(`f${i}.ts:5`);
    }
    const reads = [];
    const d = deps({ files });
    d.readPlanBounded = (p) => { reads.push(p); return files[p] ?? null; };
    return { reads, out: noteUnresolvedCitations(cites.join(' '), ROOT, d) };
  };

  test('distinct cited files are read up to the cap and no further', () => {
    assert.equal(capRun(MAX_CITED_FILES - 1).reads.length, MAX_CITED_FILES - 1);
    assert.equal(capRun(MAX_CITED_FILES).reads.length, MAX_CITED_FILES);
    const past = capRun(MAX_CITED_FILES + 1);
    assert.equal(past.reads.length, MAX_CITED_FILES);
    assert.ok(!past.reads.includes(`${ROOT}/f${MAX_CITED_FILES}.ts`));
    assert.ok(!past.out.includes(`f${MAX_CITED_FILES}.ts:5 (`), 'a file past the cap is unchecked, not flagged');
  });

  test('the note names UNRESOLVED_SHOWN citations and counts only what is past that', () => {
    const d = deps({ files: { [`${ROOT}/src/a.ts`]: lines10 } });
    const note = (n) => {
      const cites = Array.from({ length: n }, (_, i) => `src/a.ts:${100 + i}`).join(' ');
      const out = noteUnresolvedCitations(cites, ROOT, d);
      return out.slice(out.indexOf(`> ${UNRESOLVED_CITATIONS_MARKER}`));
    };
    assert.equal(UNRESOLVED_SHOWN, 10);
    const atCap = note(UNRESOLVED_SHOWN);
    assert.ok(atCap.includes(`src/a.ts:${100 + UNRESOLVED_SHOWN - 1} (`) && !atCap.includes('more'), atCap);
    const below = note(UNRESOLVED_SHOWN - 1);
    assert.ok(!below.includes('more'), below);
    const over = note(UNRESOLVED_SHOWN + 1);
    assert.ok(!over.includes(`src/a.ts:${100 + UNRESOLVED_SHOWN} (`) && over.includes('and 1 more'), over);
  });

  test('reads are bounded per file and stop once the shared byte budget is spent', () => {
    // Each file is exactly the per-file cap, so the budget is spent by the last file that fits.
    const perFile = MAX_CITED_FILE_BYTES;
    const fit = MAX_TOTAL_CITED_BYTES / perFile;
    const body = 'x\n'.repeat(perFile / 2);
    const files = {};
    const cites = [];
    for (let i = 0; i <= fit; i += 1) {
      files[`${ROOT}/big${i}.md`] = body;
      cites.push(`big${i}.md:${perFile}`);
    }
    const maxes = [];
    const misses = [];
    const d = deps({ files });
    d.readPlanBounded = (p, max) => { if (!(p in files)) { misses.push(p); return null; } maxes.push(max); return files[p].length <= max ? files[p] : null; };
    const out = noteUnresolvedCitations(cites.join(' '), ROOT, d);
    assert.deepEqual(misses, [], 'every read names a fake file');
    assert.equal(maxes.length, fit, 'the file past the budget is not read');
    assert.ok(maxes.every((m) => m <= perFile));
    assert.ok(out.includes(`big${fit - 1}.md:${perFile} (big${fit - 1}.md has ${perFile / 2} lines)`), out.slice(-400));
    assert.ok(!out.includes(`big${fit}.md:${perFile} (`), 'a file past the budget is unchecked, not flagged');
  });

  test('a flagged review leaves the read check\'s marker detection unchanged', () => {
    const d = deps({ files: { [`${ROOT}/src/a.ts`]: lines10 } });
    const flagged = noteUnresolvedCitations('HIGH: src/a.ts:99 is unsafe.\n', ROOT, d);
    assert.ok(flagged.includes(UNRESOLVED_CITATIONS_MARKER));
    const check = { complete: false, truncated: true, compacted: false, missing: [], mismatched: {}, unchecked: [], uncheckedTotal: 0 };
    // No leading discount marker is detected, so the read-check stamp goes first, ahead of the review.
    assert.ok(stampIncompleteRead(flagged, check).startsWith('> [incomplete-read]'));
    assert.ok(stampIncompleteRead(flagged, check).endsWith(flagged));
  });

  // The pre-#4811 presence pattern, kept here as the oracle the linear scan must agree with.
  const PRESENCE_ORACLE = /(?<![/:])(?:[^\s:]*[/\\][^\s:]*|[^\s:]*\.[A-Za-z0-9]{1,16}):[0-9]+/;
  const alphabet = fc.constantFrom('a', 'b', '/', '\\', '.', ':', '1', '9', '-', ' ', '\n', '`', '(', ')', 'ts', 'md', 'h', 'p', '–', '*', '\x1b', '\x07', '\x7f', '\u009b', '\u202e', '[');
  const shortText = fc.array(alphabet, { maxLength: 40 }).map((a) => a.join(''));

  test('hasSourceCitation agrees with the former presence pattern on every input', () => {
    fc.assert(
      fc.property(shortText, (s) => hasSourceCitation(s) === PRESENCE_ORACLE.test(s)),
      { seed: 4811, numRuns: 5000 },
    );
    for (const s of ['see src/a.ts:3', 'x:a/b.ts:3', 'http://localhost:8080', 'a.ts:1', 'line 42', '', ':/a:1']) {
      assert.equal(hasSourceCitation(s), PRESENCE_ORACLE.test(s), s);
    }
  });

  test('every extracted citation is faithful to the text and counted by hasSourceCitation', () => {
    fc.assert(
      fc.property(fc.oneof(shortText, fc.string({ maxLength: 200 })), (s) => {
        const found = extractCitations(s);
        const normalized = s.replace(/\\/g, '/').replace(/–/g, '-');
        for (const c of found) {
          assert.ok(normalized.includes(c.text), `${JSON.stringify(s)} -> ${c.text}`);
          assert.ok(Number.isInteger(c.line) && c.line >= 0);
          assert.ok(c.end === null || Number.isInteger(c.end));
        }
        if (found.length > 0) assert.equal(hasSourceCitation(s), true, JSON.stringify(s));
      }),
      { seed: 4811, numRuns: 3000 },
    );
  });

  test('a long hostile token is scanned in one pass, not backtracked', () => {
    // The former presence pattern backtracked cubically here: 5,000 characters took seconds and
    // this length would not finish, so a regression hangs this test instead of passing it.
    const token = 'a/'.repeat(100_000);
    assert.equal(hasSourceCitation(`x ${token}`), false);
    assert.deepEqual(extractCitations(`x ${token}`), []);
    assert.equal(hasSourceCitation(`x ${'b.'.repeat(100_000)}`), false);
    assert.equal(hasSourceCitation(`${token}a.ts:1`), true);
  });

  test('colon-dense hostile text is scanned and noted in one pass', () => {
    const d = deps({ files: {}, repoFiles: () => [] });
    for (const hostile of ['a:'.repeat(100_000), 'a/a:'.repeat(25_000), 'a/a:1'.repeat(20_000)]) {
      assert.ok(Array.isArray(extractCitations(hostile)));
      assert.equal(typeof noteUnresolvedCitations(hostile, ROOT, d), 'string');
    }
  });

  test('a partly spent byte budget bounds the next read to what is left, and a spent one reads nothing', () => {
    assert.equal(MAX_TOTAL_CITED_BYTES, 8 * MAX_CITED_FILE_BYTES);
    const sized = (n) => 'x'.repeat(n - 1) + '\n';
    const files = {};
    const order = [];
    for (let i = 0; i < 7; i += 1) { files[`${ROOT}/full${i}.md`] = sized(MAX_CITED_FILE_BYTES); order.push(`full${i}.md`); }
    files[`${ROOT}/rest.md`] = sized(MAX_CITED_FILE_BYTES - 10);
    files[`${ROOT}/a11.md`] = sized(11);
    files[`${ROOT}/b10.md`] = sized(10);
    files[`${ROOT}/c1.md`] = sized(1);
    order.push('rest.md', 'a11.md', 'b10.md', 'c1.md');
    const maxes = {};
    const misses = [];
    const d = deps({ files });
    d.readPlanBounded = (p, max) => {
      if (!(p in files)) { misses.push(p); return null; }
      maxes[p] = max;
      return Buffer.byteLength(files[p], 'utf8') > max ? null : files[p];
    };
    const out = noteUnresolvedCitations(order.map((n) => `${n}:2`).join(' '), ROOT, d);
    assert.deepEqual(misses, [], 'every read names a fake file');
    assert.equal(maxes[`${ROOT}/a11.md`], 10);
    assert.ok(!out.includes('a11.md:2 ('), 'a file over the remaining budget is unchecked');
    assert.ok(out.includes('b10.md:2 (b10.md has 1 line)'), out.slice(-300));
    assert.ok(!out.includes('c1.md:2 ('), 'a spent budget leaves the file unchecked');
    assert.ok(!(`${ROOT}/c1.md` in maxes), 'a spent budget reads nothing');
  });
});

describe('#4811 — listRepoFiles against a real git repo', () => {
  const git = (cwd, args) => runGit(args, { cwd, env: { ...scrubGitLocationEnv(process.env), GIT_TERMINAL_PROMPT: '0' } });

  test('lists tracked and untracked-not-ignored files, and is null outside a repo', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-4811-'));
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-4811-'));
    try {
      assert.equal(git(dir, ['init', '-q']).exitCode, 0);
      fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n');
      fs.mkdirSync(path.join(dir, 'src'));
      fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'a\n');
      fs.writeFileSync(path.join(dir, 'ignored.txt'), 'x\n');
      fs.writeFileSync(path.join(dir, 'untracked.md'), 'u\n');
      const unborn = listRepoFiles(dir);
      assert.ok(Array.isArray(unborn) && unborn.includes('untracked.md'), JSON.stringify(unborn));
      assert.equal(git(dir, ['add', 'src/a.ts', '.gitignore']).exitCode, 0);
      const listed = listRepoFiles(dir);
      assert.ok(Array.isArray(listed));
      for (const f of ['src/a.ts', '.gitignore', 'untracked.md']) assert.ok(listed.includes(f), `${f} in ${JSON.stringify(listed)}`);
      assert.ok(!listed.includes('ignored.txt'));
      const sub = listRepoFiles(path.join(dir, 'src'));
      assert.ok(Array.isArray(sub) && sub.includes('a.ts'), JSON.stringify(sub));
      assert.equal(listRepoFiles(plain), null);
    } finally {
      cleanup(dir);
      cleanup(plain);
    }
  });
});

'use strict';

/**
 * Platform-sensitive tests split out of tests/config.test.cjs (#5074).
 *
 * scripts/gen-platform-conformance-tier.cjs selects whole files for the real-OS
 * (Windows/macOS) conformance tier. The tests below carry the platform signal, so
 * they live here; tests/config.test.cjs stays signal-free and runs on Linux only.
 * Linux lanes run both files. Add a new platform-sensitive test HERE, not in the
 * base file — the generator fails if a split base regains a platform signal.
 *
 * Moved tests and why each needs a real OS:
 * - #4976 config-new-project (nine tests) and init new-project (two tests) —
 *   defaults, migration writes and provider keys must resolve through GSD_HOME
 *   instead of the separate OS home (USERPROFILE on Windows). These regressions
 *   are introduced by PR #5015 and live in this platform suite; they were not
 *   part of the upstream config.test.cjs / init.test.cjs platform split.
 * - #5268 config-new-project (three tests) — the deferred depth -> granularity
 *   rewrite of the user defaults file must land in $GSD_HOME, not in the OS home
 *   that HOME and USERPROFILE point at (USERPROFILE on Windows), and only once
 *   config.json is written.
 * - "detects Brave Search from file-based key" — reads brave_api_key from the
 *   sandboxed home directory, resolved via USERPROFILE on Windows (windows-env-var)
 * - "detects Tavily Search from env var" — asserts TAVILY_API_KEY detection resolved
 *   against the sandboxed home directory (windows-env-var)
 * - "tavily_search is false when env var absent and no key file" — asserts absence
 *   against the sandboxed home — on Windows only USERPROFILE keeps a real key file
 *   from leaking in (windows-env-var)
 * - "detects Tavily Search from file-based key" — reads tavily_api_key from the
 *   sandboxed home directory, resolved via USERPROFILE on Windows (windows-env-var)
 * - "detects Ref Search from env var" — asserts REF_API_KEY detection resolved
 *   against the sandboxed home directory (windows-env-var)
 * - "ref_search is false when env var absent and no key file" — asserts absence
 *   against the sandboxed home — on Windows only USERPROFILE keeps a real key file
 *   from leaking in (windows-env-var)
 * - "detects Ref Search from file-based key" — reads ref_api_key from the sandboxed
 *   home directory, resolved via USERPROFILE on Windows (windows-env-var)
 * - "detects Perplexity from env var" — asserts PERPLEXITY_API_KEY detection resolved
 *   against the sandboxed home directory (windows-env-var)
 * - "perplexity is false when env var absent and no key file" — asserts absence
 *   against the sandboxed home — on Windows only USERPROFILE keeps a real key file
 *   from leaking in (windows-env-var)
 * - "detects Perplexity from file-based key" — reads perplexity_api_key from the
 *   sandboxed home directory, resolved via USERPROFILE on Windows (windows-env-var)
 * - "detects Jina from env var" — asserts JINA_API_KEY detection resolved against
 *   the sandboxed home directory (windows-env-var)
 * - "jina is false when env var absent and no key file" — asserts absence against
 *   the sandboxed home — on Windows only USERPROFILE keeps a real key file from
 *   leaking in (windows-env-var)
 * - "detects Jina from file-based key" — reads jina_api_key from the sandboxed home
 *   directory, resolved via USERPROFILE on Windows (windows-env-var)
 * - "detects Serply Search from env var" — asserts SERPLY_API_KEY detection
 *   resolved against the sandboxed home directory (windows-env-var)
 * - "serply_search is false when env var absent and no key file" — asserts the
 *   opt-in default against the sandboxed home — on Windows only USERPROFILE keeps
 *   a real key file from leaking in (windows-env-var)
 * - "detects Serply Search from file-based key" — reads serply_api_key from the
 *   sandboxed home directory, resolved via USERPROFILE on Windows (windows-env-var)
 * - "detects Keenable Search from env var" — asserts KEENABLE_API_KEY detection
 *   resolved against the sandboxed home directory (windows-env-var)
 * - "keenable_search is false when env var absent and no key file" — asserts the
 *   opt-in default against the sandboxed home — on Windows only USERPROFILE keeps
 *   a real key file from leaking in (windows-env-var)
 * - "detects Keenable Search from file-based key" — reads keenable_api_key from the
 *   sandboxed home directory, resolved via USERPROFILE on Windows (windows-env-var)
 * - "webrouter_search defaults to false with no key to detect" — asserts the
 *   opt-in default against the sandboxed home (windows-env-var)
 * - "webrouter_search stays false when a webrouter_api_key file exists" — no key
 *   detection: a key file in the sandboxed home, resolved via USERPROFILE on
 *   Windows, does not turn it on (windows-env-var)
 * - "webrouter_search is turned on from defaults.json (control)" — reads defaults.json from
 *   the sandboxed home directory, resolved via USERPROFILE on Windows (windows-env-var)
 * - "merges user defaults from defaults.json" — reads defaults.json from the
 *   sandboxed home directory, resolved via USERPROFILE on Windows (windows-env-var)
 * - "merges nested workflow keys from defaults.json preserving unset keys" — same
 *   defaults.json read from the sandboxed home directory, resolved via USERPROFILE
 *   on Windows (windows-env-var)
 * - #5681 "a symlinked store is written through, and the link survives" — creates
 *   a real file symlink at defaults.json; creation needs privilege on Windows
 *   (symlink-keyword)
 * - #5681 "a dangling symlinked store is refused, and the link is left as it was"
 *   — creates a real dangling file symlink (symlink-keyword)
 * - #5681 "a FIFO at defaults.json is refused instead of waited on" and the two
 *   "planted at the old predictable temp name" rows — create real named pipes with
 *   `mkfifo` and a real file symlink; there is no FIFO on Windows and the temp-file
 *   hardening they pin (#5759) is POSIX link semantics (process-platform,
 *   raw-child-process, symlink-keyword). Skipped on win32.
 * - #5681 "a save keeps the store file mode", "a save over a read-only 0400 store
 *   succeeds and keeps its mode" and "a save whose mode lookup fails does not widen the
 *   store" — assert POSIX mode bits (0600, 0400) on the replaced store under a child-set
 *   umask; Windows has no such bits (process-platform). Skipped on win32.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, createTempDir, cleanup, homeSandboxEnv, installSpawnEnv, suppressFdAsync, TOOLS_PATH } = require('./helpers.cjs');
const { runNode, OUTCOME, requireExited } = require('./helpers/process-seam.cjs');
const { defaultsStoreHome, unusableStoreWarned } = require('./helpers/defaults-store.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const configLib = require('../gsd-core/bin/lib/config.cjs');
const configLoader = require('../gsd-core/bin/lib/config-loader.cjs');
const { createFixture } = require('./fixtures/index.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

// A child script's way to the context `cmdConfigSaveDefaults` takes (#6897).
const LOAD_CONTEXT_STUB = `const { stubProjectContext } = require(${JSON.stringify(require.resolve('./helpers/project-context-stub.cjs'))});`;

function readConfig(tmpDir) {
  const configPath = path.join(tmpDir, '.planning', 'config.json');
  return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
}

// #4976: GSD_HOME and the OS home contain distinct stores; both setup commands
// must use the GSD-owned store for defaults and provider-key detection.
describe('#4976: config-new-project resolves the global-defaults store through GSD_HOME', () => {
  let tmpDir;
  let gsdHome;
  let decoyHome;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4976-project-');
    gsdHome = createTempDir('gsd-4976-gsd-home-');
    decoyHome = createTempDir('gsd-4976-os-home-');
  });

  afterEach(() => {
    cleanup(tmpDir);
    cleanup(gsdHome);
    cleanup(decoyHome);
  });

  // Every per-provider probe: the key file, the config key it sets, and the env
  // var that would otherwise satisfy it (blanked so only the file can).
  const API_KEY_PROBES = [
    { file: 'brave_api_key', key: 'brave_search', env: 'BRAVE_API_KEY' },
    { file: 'firecrawl_api_key', key: 'firecrawl', env: 'FIRECRAWL_API_KEY' },
    { file: 'exa_api_key', key: 'exa_search', env: 'EXA_API_KEY' },
    { file: 'tavily_api_key', key: 'tavily_search', env: 'TAVILY_API_KEY' },
    { file: 'ref_api_key', key: 'ref_search', env: 'REF_API_KEY' },
    { file: 'perplexity_api_key', key: 'perplexity', env: 'PERPLEXITY_API_KEY' },
    { file: 'jina_api_key', key: 'jina', env: 'JINA_API_KEY' },
    { file: 'serply_api_key', key: 'serply_search', env: 'SERPLY_API_KEY' },
    { file: 'keenable_api_key', key: 'keenable_search', env: 'KEENABLE_API_KEY' },
  ];

  function writeStoreFile(home, name, content) {
    fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gsd', name), content, 'utf-8');
  }

  function readStoreDefaults(home) {
    return JSON.parse(fs.readFileSync(path.join(home, '.gsd', 'defaults.json'), 'utf-8'));
  }

  // withGsdHome: false leaves GSD_HOME blank: isolatedEnv strips the ambient
  // GSD_* and testEnvBase blanks GSD_HOME — and a blank GSD_HOME is unset
  // under `GSD_HOME || homedir()`.
  function storeEnv({ withGsdHome = true } = {}) {
    const override = {};
    if (withGsdHome) override.GSD_HOME = gsdHome;
    for (const probe of API_KEY_PROBES) override[probe.env] = '';
    return isolatedEnv({ home: decoyHome, override });
  }

  test('seeds the project config from $GSD_HOME/.gsd/defaults.json, not the home directory copy', () => {
    writeStoreFile(gsdHome, 'defaults.json', JSON.stringify({
      model_profile: 'budget',
      commit_docs: false,
      workflow: { research: false },
    }));
    writeStoreFile(decoyHome, 'defaults.json', JSON.stringify({
      model_profile: 'quality',
      commit_docs: true,
      workflow: { research: true },
    }));

    const result = runGsdTools(['config-new-project', '{}'], tmpDir, storeEnv());
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.model_profile, 'budget');
    assert.strictEqual(config.commit_docs, false);
    assert.strictEqual(config.workflow.research, false);
  });

  test('seeds the same defaults.json the config loader resolves in the same run', (t) => {
    // `init new-project` outside any project resolves through the loader's
    // global-defaults branch — the /gsd-new-project step that precedes
    // config-new-project, and the file the #3532 shadow warning later names.
    const bareDir = createTempDir('gsd-4976-bare-');
    t.after(() => cleanup(bareDir));
    writeStoreFile(gsdHome, 'defaults.json', JSON.stringify({ commit_docs: false }));
    writeStoreFile(decoyHome, 'defaults.json', JSON.stringify({ commit_docs: true }));

    const loaderRun = runGsdTools(['init', 'new-project'], bareDir, storeEnv());
    assert.ok(loaderRun.success, `init new-project failed: ${loaderRun.error}`);
    const created = runGsdTools(['config-new-project', '{}'], tmpDir, storeEnv());
    assert.ok(created.success, `config-new-project failed: ${created.error}`);

    assert.strictEqual(JSON.parse(loaderRun.output).commit_docs, false);
    assert.strictEqual(readConfig(tmpDir).commit_docs, false);
  });

  test('detects every provider from a key file under $GSD_HOME/.gsd', () => {
    for (const probe of API_KEY_PROBES) writeStoreFile(gsdHome, probe.file, 'gsd-home-key');

    const result = runGsdTools(['config-new-project', '{}'], tmpDir, storeEnv());
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    for (const probe of API_KEY_PROBES) {
      assert.strictEqual(config[probe.key], true, `${probe.key} must come from $GSD_HOME/.gsd/${probe.file}`);
    }
  });

  test('ignores key files in the home directory store when GSD_HOME is set', () => {
    for (const probe of API_KEY_PROBES) writeStoreFile(decoyHome, probe.file, 'decoy-key');

    const result = runGsdTools(['config-new-project', '{}'], tmpDir, storeEnv());
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    for (const probe of API_KEY_PROBES) {
      assert.strictEqual(config[probe.key], false, `${probe.key} must not be read from the home directory store`);
    }
  });

  test('writes the depth -> granularity migration back to $GSD_HOME and leaves the home directory copy untouched', () => {
    writeStoreFile(gsdHome, 'defaults.json', JSON.stringify({ depth: 'quick' }));
    writeStoreFile(decoyHome, 'defaults.json', JSON.stringify({ depth: 'comprehensive' }));

    const result = runGsdTools(['config-new-project', '{}'], tmpDir, storeEnv());
    assert.ok(result.success, `Command failed: ${result.error}`);

    assert.strictEqual(readConfig(tmpDir).granularity, 'coarse');
    assert.deepStrictEqual(readStoreDefaults(gsdHome), { granularity: 'coarse' });
    assert.deepStrictEqual(readStoreDefaults(decoyHome), { depth: 'comprehensive' });
  });

  test('without GSD_HOME the home directory store still seeds the config and the key probes', () => {
    writeStoreFile(decoyHome, 'defaults.json', JSON.stringify({ model_profile: 'quality', commit_docs: false }));
    writeStoreFile(decoyHome, 'tavily_api_key', 'home-key');

    const result = runGsdTools(['config-new-project', '{}'], tmpDir, storeEnv({ withGsdHome: false }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.model_profile, 'quality');
    assert.strictEqual(config.commit_docs, false);
    assert.strictEqual(config.tavily_search, true);
  });

  // Baseline for the degraded-input cases below: a project seeded while BOTH
  // stores are empty, i.e. from the built-in defaults alone.
  function builtInDefaultsConfig(t) {
    const baselineDir = createTempProject('gsd-4976-baseline-');
    t.after(() => cleanup(baselineDir));
    const baseline = runGsdTools(['config-new-project', '{}'], baselineDir, storeEnv());
    assert.ok(baseline.success, `Baseline config-new-project failed: ${baseline.error}`);
    return readConfig(baselineDir);
  }

  function writeDecoyStore() {
    writeStoreFile(decoyHome, 'defaults.json', JSON.stringify({ model_profile: 'quality', commit_docs: false }));
    for (const probe of API_KEY_PROBES) writeStoreFile(decoyHome, probe.file, 'decoy-key');
  }

  // QA matrix — missing input: GSD_HOME names a directory that does not exist.
  test('a GSD_HOME without a store yields the built-in defaults, never the home directory store', (t) => {
    const expected = builtInDefaultsConfig(t);
    writeDecoyStore();
    const missingHome = path.join(gsdHome, 'does-not-exist');

    const result = runGsdTools(['config-new-project', '{}'], tmpDir, { ...storeEnv(), GSD_HOME: missingHome });
    assert.ok(result.success, `Command failed: ${result.error}`);

    assert.deepStrictEqual(readConfig(tmpDir), expected);
    assert.strictEqual(fs.existsSync(missingHome), false, 'seeding must not create a store under GSD_HOME');
  });

  // QA matrix — malformed input: an unparseable $GSD_HOME/.gsd/defaults.json
  // degrades to the built-in defaults; it must not fall through to the home store.
  test('an unparseable $GSD_HOME defaults.json degrades to the built-in defaults, not the home directory copy', (t) => {
    const expected = builtInDefaultsConfig(t);
    writeDecoyStore();
    writeStoreFile(gsdHome, 'defaults.json', '{"model_profile": "budget"');

    const result = runGsdTools(['config-new-project', '{}'], tmpDir, storeEnv());
    assert.ok(result.success, `Command failed: ${result.error}`);

    assert.deepStrictEqual(readConfig(tmpDir), expected);
  });

  // QA matrix — cross-platform path: spaces and non-ASCII characters in GSD_HOME.
  test('a GSD_HOME path containing spaces and non-ASCII characters is honored', (t) => {
    const spacedHome = createTempDir('gsd 4976 höme ');
    t.after(() => cleanup(spacedHome));
    writeStoreFile(spacedHome, 'defaults.json', JSON.stringify({ model_profile: 'budget' }));
    writeStoreFile(decoyHome, 'defaults.json', JSON.stringify({ model_profile: 'quality' }));

    const result = runGsdTools(['config-new-project', '{}'], tmpDir, { ...storeEnv(), GSD_HOME: spacedHome });
    assert.ok(result.success, `Command failed: ${result.error}`);

    assert.strictEqual(readConfig(tmpDir).model_profile, 'budget');
  });
});

// #5268: config-new-project rewrites the user defaults file only after
// config.json is written. HOME and USERPROFILE point at the project dir and
// GSD_HOME at a separate store, so a rewrite resolved through the OS home
// instead of GSD_HOME fails these.
describe('#5268: config-new-project defers the user-defaults rewrite until config.json is written', () => {
  let dirs;

  beforeEach(() => { dirs = []; });
  afterEach(() => { dirs.forEach((dir) => cleanup(dir)); });

  // A bare directory: no .planning/, so a refusal that created anything shows.
  function bareDir() {
    const dir = createTempDir();
    dirs.push(dir);
    return dir;
  }

  function assertNothingWritten(dir) {
    assert.strictEqual(fs.existsSync(path.join(dir, '.planning')), false, '.planning must not be created');
  }

  test('--dry-run leaves the user defaults file unmigrated', () => {
    const dir = bareDir();
    const gsdHome = bareDir();
    const defaultsPath = path.join(gsdHome, '.gsd', 'defaults.json');
    const defaultsBefore = JSON.stringify({ depth: 'quick' });
    fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
    fs.writeFileSync(defaultsPath, defaultsBefore);

    const result = runGsdTools(['config-new-project', '{}', '--dry-run'], dir, { ...homeSandboxEnv(dir), GSD_HOME: gsdHome });

    assert.ok(result.success, `Command failed: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).config.granularity, 'coarse');
    assert.strictEqual(fs.readFileSync(defaultsPath, 'utf-8'), defaultsBefore);
    assertNothingWritten(dir);
  });

  test('a payload refused while the config is built leaves the user defaults file unmigrated', () => {
    const dir = bareDir();
    const gsdHome = bareDir();
    const defaultsPath = path.join(gsdHome, '.gsd', 'defaults.json');
    // The choices are valid; the user defaults are not (their contents are
    // not validated as choices), so the builder's own array check refuses.
    const defaultsBefore = JSON.stringify({ depth: 'quick', ship: { pr_body_sections: 'not-a-list' } });
    fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
    fs.writeFileSync(defaultsPath, defaultsBefore);

    const result = runGsdTools(['config-new-project', JSON.stringify({ mode: 'yolo' })], dir, { ...homeSandboxEnv(dir), GSD_HOME: gsdHome });

    assert.strictEqual(result.success, false);
    assert.match(result.error, /Invalid ship\.pr_body_sections value/);
    assert.strictEqual(fs.readFileSync(defaultsPath, 'utf-8'), defaultsBefore);
    assertNothingWritten(dir);
  });

  test('a successful creation migrates the user defaults file', () => {
    const dir = bareDir();
    const gsdHome = bareDir();
    const defaultsPath = path.join(gsdHome, '.gsd', 'defaults.json');
    fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
    fs.writeFileSync(defaultsPath, JSON.stringify({ depth: 'quick' }));

    const result = runGsdTools(['config-new-project', '{}'], dir, { ...homeSandboxEnv(dir), GSD_HOME: gsdHome });

    assert.ok(result.success, `Command failed: ${result.error}`);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(defaultsPath, 'utf-8')), { granularity: 'coarse' });
  });
});

describe('cmdInitNewProject: API-key probes resolve through GSD_HOME (#4976)', () => {
  let tmpDir;
  let gsdHome;
  let decoyHome;

  beforeEach(() => {
    tmpDir = createFixture();
    gsdHome = createTempDir('gsd-4976-gsd-home-');
    decoyHome = createTempDir('gsd-4976-os-home-');
  });

  afterEach(() => {
    cleanup(tmpDir);
    cleanup(gsdHome);
    cleanup(decoyHome);
  });

  const API_KEY_PROBES = [
    { file: 'brave_api_key', field: 'brave_search_available', env: 'BRAVE_API_KEY' },
    { file: 'firecrawl_api_key', field: 'firecrawl_available', env: 'FIRECRAWL_API_KEY' },
    { file: 'exa_api_key', field: 'exa_search_available', env: 'EXA_API_KEY' },
  ];

  function writeKeyFiles(home) {
    fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
    for (const probe of API_KEY_PROBES) {
      fs.writeFileSync(path.join(home, '.gsd', probe.file), 'test-key', 'utf-8');
    }
  }

  function probeEnv() {
    const override = { GSD_HOME: gsdHome };
    for (const probe of API_KEY_PROBES) override[probe.env] = '';
    return isolatedEnv({ home: decoyHome, override });
  }

  test('reports a provider available from a key file under $GSD_HOME/.gsd', () => {
    writeKeyFiles(gsdHome);

    const result = runGsdTools('init new-project', tmpDir, probeEnv());
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    for (const probe of API_KEY_PROBES) {
      assert.strictEqual(output[probe.field], true, `${probe.field} must come from $GSD_HOME/.gsd/${probe.file}`);
    }
  });

  test('ignores key files in the home directory store when GSD_HOME is set', () => {
    writeKeyFiles(decoyHome);

    const result = runGsdTools('init new-project', tmpDir, probeEnv());
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    for (const probe of API_KEY_PROBES) {
      assert.strictEqual(output[probe.field], false, `${probe.field} must not be read from the home directory store`);
    }
  });
});

// ─── config-ensure-section (home-resolved API-key / defaults.json tests) ──────

describe('config-ensure-section command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('detects Brave Search from file-based key', () => {
    // runGsdTools sandboxes HOME=tmpDir, so brave_api_key is written there —
    // no real filesystem side effects, cleanup happens via afterEach.
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'brave_api_key'), 'test-key', 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.brave_search, true);
  });

  test('detects Tavily Search from env var', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { TAVILY_API_KEY: 'test-key' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.tavily_search, true);
  });

  test('tavily_search is false when env var absent and no key file', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { TAVILY_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.tavily_search, false);
  });

  test('detects Tavily Search from file-based key', () => {
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'tavily_api_key'), 'test-key', 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { TAVILY_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.tavily_search, true);
  });

  test('detects Ref Search from env var', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { REF_API_KEY: 'test-key' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.ref_search, true);
  });

  test('ref_search is false when env var absent and no key file', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { REF_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.ref_search, false);
  });

  test('detects Ref Search from file-based key', () => {
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'ref_api_key'), 'test-key', 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { REF_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.ref_search, true);
  });

  test('detects Perplexity from env var', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { PERPLEXITY_API_KEY: 'test-key' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.perplexity, true);
  });

  test('perplexity is false when env var absent and no key file', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { PERPLEXITY_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.perplexity, false);
  });

  test('detects Perplexity from file-based key', () => {
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'perplexity_api_key'), 'test-key', 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { PERPLEXITY_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.perplexity, true);
  });

  test('detects Jina from env var', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { JINA_API_KEY: 'test-key' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.jina, true);
  });

  test('jina is false when env var absent and no key file', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { JINA_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.jina, false);
  });

  test('detects Jina from file-based key', () => {
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'jina_api_key'), 'test-key', 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { JINA_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.jina, true);
  });

  test('detects Serply Search from env var', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { SERPLY_API_KEY: 'test-key' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.serply_search, true);
  });

  test('serply_search is false when env var absent and no key file', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { SERPLY_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.serply_search, false);
  });

  test('detects Serply Search from file-based key', () => {
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'serply_api_key'), 'test-key', 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { SERPLY_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.serply_search, true);
  });

  test('detects Keenable Search from env var', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { KEENABLE_API_KEY: 'test-key' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.keenable_search, true);
  });

  test('keenable_search is false when env var absent and no key file', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { KEENABLE_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.keenable_search, false);
  });

  test('detects Keenable Search from file-based key', () => {
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'keenable_api_key'), 'test-key', 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { KEENABLE_API_KEY: '' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.keenable_search, true);
  });

  test('webrouter_search defaults to false with no key to detect', () => {
    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.webrouter_search, false);
  });

  test('webrouter_search stays false when a webrouter_api_key file exists', () => {
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'webrouter_api_key'), 'test-key', 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir, override: { WEBROUTER_API_KEY: 'test-key' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.webrouter_search, false);
  });

  test('webrouter_search is turned on from defaults.json (control)', () => {
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'defaults.json'), JSON.stringify({
      webrouter_search: true,
    }), 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.webrouter_search, true);
  });

  test('merges user defaults from defaults.json', () => {
    // runGsdTools sandboxes HOME=tmpDir, so defaults.json is written there —
    // no real filesystem side effects, cleanup happens via afterEach.
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'defaults.json'), JSON.stringify({
      model_profile: 'quality',
      commit_docs: false,
    }), 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.model_profile, 'quality', 'model_profile should be overridden');
    assert.strictEqual(config.commit_docs, false, 'commit_docs should be overridden');
    assert.ok(config.git && typeof config.git === 'object', 'git should be an object');
    assert.strictEqual(typeof config.git.branching_strategy, 'string', 'git.branching_strategy should be a string');
  });

  test('merges nested workflow keys from defaults.json preserving unset keys', () => {
    // runGsdTools sandboxes HOME=tmpDir, so defaults.json is written there —
    // no real filesystem side effects, cleanup happens via afterEach.
    const gsdDir = path.join(tmpDir, '.gsd');
    fs.mkdirSync(gsdDir, { recursive: true });
    fs.writeFileSync(path.join(gsdDir, 'defaults.json'), JSON.stringify({
      workflow: { research: false },
    }), 'utf-8');

    const result = runGsdTools('config-ensure-section', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const config = readConfig(tmpDir);
    assert.strictEqual(config.workflow.research, false, 'research should be overridden');
    assert.strictEqual(typeof config.workflow.plan_check, 'boolean', 'plan_check should be a boolean');
    assert.strictEqual(typeof config.workflow.verifier, 'boolean', 'verifier should be a boolean');
  });
});

describe('#5681: a symlinked defaults store', () => {
  test('a symlinked store is written through, and the link survives', { skip: process.platform === 'win32' }, (t) => {
    const gsdHome = createTempDir('gsd-5681-link-');
    const dotfiles = createTempDir('gsd-5681-dotfiles-');
    t.after(() => { cleanup(gsdHome); cleanup(dotfiles); });
    const real = path.join(dotfiles, 'defaults.json');
    fs.writeFileSync(real, JSON.stringify({ runtime: 'codex', model_profile: 'quality' }));
    const defaultsPath = path.join(gsdHome, '.gsd', 'defaults.json');
    fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
    fs.symlinkSync(real, defaultsPath);

    const result = runGsdTools(['config-save-defaults', JSON.stringify({ model_profile: 'balanced' })], gsdHome, { GSD_HOME: gsdHome });
    assert.ok(result.success, result.error);
    assert.ok(fs.lstatSync(defaultsPath).isSymbolicLink(), 'the store must still be a symlink after a save');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(real, 'utf-8')), { runtime: 'codex', model_profile: 'balanced' },
      'the save must land in the link target, merged');
  });

  // existsSync follows a link, so a dangling one must not read as a missing
  // store: the write would replace the link with a regular file.
  test('a dangling symlinked store is refused, and the link is left as it was', { skip: process.platform === 'win32' }, (t) => {
    const gsdHome = createTempDir('gsd-5681-dangling-');
    t.after(() => cleanup(gsdHome));
    const missing = path.join(gsdHome, 'unmounted', 'defaults.json');
    const defaultsPath = path.join(gsdHome, '.gsd', 'defaults.json');
    fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
    fs.symlinkSync(missing, defaultsPath);

    const result = runGsdTools(['--json-errors', 'config-save-defaults', JSON.stringify({ model_profile: 'balanced' })], gsdHome, { GSD_HOME: gsdHome });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.exitCode, 1);
    assert.strictEqual(JSON.parse(result.error).reason, 'config_defaults_invalid');
    assert.ok(fs.lstatSync(defaultsPath).isSymbolicLink(), 'the link must survive a refused save');
    assert.strictEqual(fs.readlinkSync(defaultsPath), missing);
    assert.ok(!fs.existsSync(missing), 'nothing is written at the missing target');
  });
});

// The store is a config file like any other (#5759): it is read as a bounded regular
// file, so a FIFO there cannot block the save, and it is replaced through a temp file
// created exclusively under a random name, so nothing planted beside it is opened.
describe('#5681: the defaults store is read bounded and replaced through an exclusive temp file', {
  skip: process.platform === 'win32' ? 'no FIFOs on Windows' : false,
}, () => {
  const CONFIG_LIB_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'config.cjs');
  const PATCH = JSON.stringify({ model_profile: 'balanced' });

  const seedStore = (t, contents) => defaultsStoreHome(t, contents, { makeDir: true });

  // mkfifo runs inside a node child, so the spawn goes through the process seam.
  function makeFifo(fifoPath) {
    const r = runNode(['-e', 'require("node:child_process").execFileSync("mkfifo", [process.argv[1]])', fifoPath], {
      env: installSpawnEnv({}),
    });
    assert.strictEqual(r.exitCode, 0, `mkfifo must succeed: ${r.summary}`);
  }

  test('a FIFO at defaults.json is refused instead of waited on, and is left a FIFO', (t) => {
    const { gsdHome, defaultsPath } = seedStore(t);
    makeFifo(defaultsPath);

    const r = runNode([TOOLS_PATH, '--json-errors', 'config-save-defaults', PATCH], {
      cwd: gsdHome,
      env: installSpawnEnv({ GSD_HOME: gsdHome }),
    });

    assert.strictEqual(r.outcome, OUTCOME.EXITED, `the save must return, not block on the FIFO: ${r.summary}`);
    assert.strictEqual(r.exitCode, 1, r.summary);
    assert.strictEqual(JSON.parse(r.stderr.trim()).reason, 'config_defaults_invalid');
    assert.ok(fs.lstatSync(defaultsPath).isFIFO(), 'the FIFO is left as it was');
  });

  // New-project creation reads the store as the save does, so a FIFO there
  // cannot block project creation either, and is reported as a store it cannot use.
  test('a FIFO at defaults.json does not block config-new-project, and is reported as unusable', async (t) => {
    const { gsdHome, defaultsPath } = seedStore(t);
    makeFifo(defaultsPath);
    const newProjectDir = () => {
      const dir = createTempDir('gsd-5681-proj-');
      t.after(() => cleanup(dir));
      return dir;
    };

    // In a child first: a read that blocked on the FIFO would hang this process.
    const projectDir = newProjectDir();
    const r = runNode([TOOLS_PATH, 'config-new-project', '{}'], {
      cwd: projectDir,
      env: installSpawnEnv({ GSD_HOME: gsdHome }),
    });

    assert.strictEqual(r.outcome, OUTCOME.EXITED, `project creation must return, not block on the FIFO: ${r.summary}`);
    assert.strictEqual(r.exitCode, 0, r.summary);
    assert.ok(fs.existsSync(path.join(projectDir, '.planning', 'config.json')), 'the project config is written');
    assert.ok(fs.lstatSync(defaultsPath).isFIFO(), 'the FIFO is left as it was');

    // Then in-process, where the loader's record of the stores it warned about can be read.
    const savedGsdHome = process.env.GSD_HOME;
    process.env.GSD_HOME = gsdHome;
    configLoader._resetRuntimeWarningCacheForTests();
    t.after(() => {
      if (savedGsdHome === undefined) delete process.env.GSD_HOME;
      else process.env.GSD_HOME = savedGsdHome;
      configLoader._resetRuntimeWarningCacheForTests();
    });
    // The verb's result goes to fd 1; the loader's warning goes through process.stderr.write.
    t.mock.method(process.stderr, 'write', () => true);
    await suppressFdAsync(1, () => {
      configLib.cmdConfigNewProject(stubProjectContext(newProjectDir()), '{}', false);
    });

    assert.strictEqual(unusableStoreWarned(defaultsPath), true, 'the FIFO is reported as a store that could not be used');
  });

  // The pre-fix temp name was `<store>.tmp-<pid>`, so the child plants its own
  // pid-keyed entry before it saves. A random-suffixed exclusive temp never meets it.
  const PLANTED_TMP_SCRIPT = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const { execFileSync } = require("node:child_process");',
    'const config = require(process.argv[1]);',
    'const gsdHome = process.argv[2];',
    LOAD_CONTEXT_STUB,
    'const planted = path.join(gsdHome, ".gsd", "defaults.json") + ".tmp-" + process.pid;',
    'if (process.argv[3] === "fifo") execFileSync("mkfifo", [planted]);',
    'else fs.symlinkSync(process.argv[4], planted);',
    'config.cmdConfigSaveDefaults(stubProjectContext(gsdHome), process.argv[5], false);',
  ].join('\n');

  function saveWithPlanted(gsdHome, kind, victim = '') {
    return requireExited(runNode(['-e', PLANTED_TMP_SCRIPT, CONFIG_LIB_PATH, gsdHome, kind, victim, PATCH], {
      cwd: gsdHome,
      env: installSpawnEnv({ GSD_HOME: gsdHome }),
    }), `save with a planted ${kind}`);
  }

  test('a symlink planted at the old predictable temp name is not written through', (t) => {
    const { gsdHome, defaultsPath } = seedStore(t, JSON.stringify({ runtime: 'codex' }));
    const victim = path.join(gsdHome, 'victim.txt');
    fs.writeFileSync(victim, 'ORIGINAL');

    const r = saveWithPlanted(gsdHome, 'symlink', victim);

    assert.strictEqual(r.outcome, OUTCOME.EXITED, r.summary);
    assert.strictEqual(r.exitCode, 0, r.summary);
    assert.strictEqual(fs.readFileSync(victim, 'utf-8'), 'ORIGINAL', 'the link target is never written');
    assert.ok(fs.lstatSync(defaultsPath).isFile(), 'the store is a regular file, not the planted link');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(defaultsPath, 'utf-8')), { runtime: 'codex', model_profile: 'balanced' });
  });

  // The store is replaced by rename, so the replacement's creation mode is what the
  // store ends with: a private store must not come back group- and world-readable.
  // The child sets umask 022 itself, so the row does not depend on the runner's
  // umask (under 077 a default-mode replacement is 0600 anyway). With "stat-fails",
  // the child makes the mode lookup on the store fail, as a store swapped or
  // unmounted between the read and the lookup would.
  const MODE_SCRIPT = [
    'const fs = require("node:fs");',
    'const config = require(process.argv[1]);',
    'const gsdHome = process.argv[2];',
    LOAD_CONTEXT_STUB,
    'if (process.argv[3] === "stat-fails") {',
    '  const store = fs.realpathSync(require("node:path").join(gsdHome, ".gsd", "defaults.json"));',
    '  const statSync = fs.statSync;',
    '  fs.statSync = function (p, ...rest) {',
    '    if (String(p) === store) throw Object.assign(new Error("EIO: simulated stat failure"), { code: "EIO" });',
    '    return statSync.call(fs, p, ...rest);',
    '  };',
    '}',
    'process.umask(0o022);',
    'config.cmdConfigSaveDefaults(stubProjectContext(gsdHome), process.argv[4], false);',
  ].join('\n');

  // A 0400 store can be read but not opened for writing; the save replaces it by rename.
  for (const [label, kind, mode] of [['a save keeps the store file mode', 'plain', 0o600],
    ['a save over a read-only 0400 store succeeds and keeps its mode', 'plain', 0o400],
    ['a save whose mode lookup fails does not widen the store', 'stat-fails', 0o600]]) {
    test(label, (t) => {
      const { gsdHome, defaultsPath } = seedStore(t, JSON.stringify({ runtime: 'codex' }));
      fs.chmodSync(defaultsPath, mode);

      const r = runNode(['-e', MODE_SCRIPT, CONFIG_LIB_PATH, gsdHome, kind, PATCH], {
        cwd: gsdHome,
        env: installSpawnEnv({ GSD_HOME: gsdHome }),
      });

      assert.strictEqual(r.outcome, OUTCOME.EXITED, r.summary);
      assert.strictEqual(r.exitCode, 0, r.summary);
      if (process.platform !== 'win32') {
        assert.strictEqual(fs.statSync(defaultsPath).mode & 0o777, mode);
      }
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(defaultsPath, 'utf-8')), { runtime: 'codex', model_profile: 'balanced' });
    });
  }

  test('a FIFO planted at the old predictable temp name does not hang the save', (t) => {
    const { gsdHome, defaultsPath } = seedStore(t, JSON.stringify({ runtime: 'codex' }));

    const r = saveWithPlanted(gsdHome, 'fifo');

    assert.strictEqual(r.outcome, OUTCOME.EXITED, `the save must return, not block on the planted FIFO: ${r.summary}`);
    assert.strictEqual(r.exitCode, 0, r.summary);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(defaultsPath, 'utf-8')), { runtime: 'codex', model_profile: 'balanced' });
  });
});

describe('#5681: config-save-defaults names the live process that holds the lock', () => {
  // The holder is a process this test spawns and keeps alive until the test ends,
  // so the lock names a live pid other than the saver's on any host. The save runs
  // in a child that takes the lock with no wait, so a held lock is refused on the
  // first look instead of after the 30 s default.
  const CONFIG_LIB_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'config.cjs');
  const INSTALLER_MIGRATIONS_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'installer-migrations.cjs');
  const CLI_EXIT_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'cli-exit.cjs');
  const HELD_LOCK_SCRIPT = [
    'const [configPath, migrationsPath, cliExitPath, gsdHome, settings] = process.argv.slice(1);',
    LOAD_CONTEXT_STUB,
    'const installerMigrations = require(migrationsPath);',
    'const realAcquire = installerMigrations.acquireInstallMigrationLock;',
    'installerMigrations.acquireInstallMigrationLock = (dir) => realAcquire(dir, { timeoutMs: 0 });',
    'const cliExit = require(cliExitPath);',
    'cliExit.setJsonErrorMode(true);',
    'try {',
    '  require(configPath).cmdConfigSaveDefaults(stubProjectContext(gsdHome), settings, false);',
    '} catch (err) {',
    '  if (!(err instanceof cliExit.ExitError)) throw err;',
    '  process.exitCode = 1;',
    '}',
  ].join('\n');

  function liveHolderPid(t) {
    const { spawn } = require('node:child_process');
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
    t.after(() => holder.kill('SIGKILL'));
    return holder.pid;
  }

  function heldStore(t, lockPayload) {
    const gsdHome = createTempDir('gsd-5681-held-');
    t.after(() => cleanup(gsdHome));
    const defaultsPath = path.join(gsdHome, '.gsd', 'defaults.json');
    const lockPath = path.join(gsdHome, '.gsd', require(INSTALLER_MIGRATIONS_PATH).INSTALL_MIGRATION_LOCK_NAME);
    fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
    fs.writeFileSync(defaultsPath, '{"mode":"interactive"}');
    fs.writeFileSync(lockPath, JSON.stringify(lockPayload) + '\n');
    const save = () => requireExited(runNode(['-e', HELD_LOCK_SCRIPT, CONFIG_LIB_PATH, INSTALLER_MIGRATIONS_PATH, CLI_EXIT_PATH, gsdHome, '{"mode":"yolo"}'], {
      cwd: gsdHome,
      env: installSpawnEnv({ GSD_HOME: gsdHome }),
    }), 'save under a held lock');
    return { defaultsPath, lockPath, save };
  }

  test('a lock held by another live process is a typed refusal that names the holder, and nothing is written', (t) => {
    const pid = liveHolderPid(t);
    const { defaultsPath, lockPath, save } = heldStore(t, { pid, acquiredAt: '2026-11-07T00:00:00.000Z' });

    const r = save();

    assert.strictEqual(r.outcome, OUTCOME.EXITED, r.summary);
    assert.strictEqual(r.exitCode, 1, r.summary);
    const error = JSON.parse(r.stderr.trim());
    assert.strictEqual(error.reason, 'config_defaults_lock_unavailable');
    assert.deepStrictEqual({ pid: error.holder_pid, since: error.holder_since }, { pid, since: '2026-11-07T00:00:00.000Z' });
    assert.strictEqual(error.lock_path, lockPath);
    // The same refusal reaches a lock whose owner has exited but could not be
    // reclaimed (a read-only .gsd/), so it also says when to remove it.
    assert.ok(error.message.includes('Save again when that GSD install or settings save has finished'), error.message);
    assert.ok(error.message.includes(`if pid ${pid} is not running, remove ${lockPath} and save again`), error.message);
    assert.strictEqual(fs.readFileSync(defaultsPath, 'utf-8'), '{"mode":"interactive"}');
    assert.ok(fs.existsSync(lockPath), "another process's lock is left in place");
  });

  test('a lock that names a pid but no start time is refused without an undefined field or text', (t) => {
    const pid = liveHolderPid(t);
    const { save } = heldStore(t, { pid });

    const r = save();

    assert.strictEqual(r.exitCode, 1, r.summary);
    const error = JSON.parse(r.stderr.trim());
    assert.strictEqual(error.reason, 'config_defaults_lock_unavailable');
    assert.strictEqual(error.holder_pid, pid);
    assert.strictEqual(Object.hasOwn(error, 'holder_since'), false);
    assert.doesNotMatch(error.message, /undefined/);
  });
});

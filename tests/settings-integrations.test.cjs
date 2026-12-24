'use strict';

// allow-test-rule: source-text-is-the-product
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * #2529 — /gsd-settings-integrations: configure third-party search and review integrations.
 *
 * Covers:
 *   - Artifacts exist (command, workflow, skill stub) with correct frontmatter
 *   - Workflow references the four search API key fields
 *   - Workflow exposes review.models.{claude,codex,opencode} routing
 *   - Workflow exposes agent_skills.<agent-type> injection input
 *   - #3651: workflow states the registry-derived review.models settable rule (no
 *     dynamic-pattern claim) and enumerates exactly the registry's settable lanes
 *   - #3651: workflow prescribes the JSON array agent_skills write form (never a
 *     comma-joined string); behavioral pins for array/comma/single shapes
 *   - Masking convention (****last4) is documented in the workflow and the displayed
 *     confirmation pattern does not echo plaintext
 *   - config-set round-trips all integration keys through VALID_CONFIG_KEYS,
 *     dynamic patterns, and the federated capability registry
 *   - Config merge preserves unrelated keys
 *   - /gsd:settings confirmation output mentions /gsd:settings-integrations
 *   - Negative: invalid agent-type name (path traversal / special char) is rejected
 *   - Negative: malformed review.models key is rejected
 *   - Logging: plaintext API keys do not appear in any file written under .planning/
 *     by the config-set flow other than config.json itself
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, createTempDir, cleanup, runGsdTools, homeSandboxEnv } = require('./helpers.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { SECRET_CONFIG_KEYS } = require('../gsd-core/bin/lib/secrets.cjs');
const { readConfigFilesQuiet } = require('../gsd-core/bin/lib/config-loader.cjs');
const { setCapabilityState } = require('../gsd-core/bin/lib/capability-writer.cjs');
const { readGsdEffectiveEffortConfig } = require('../gsd-core/bin/lib/install-effort-resolver.cjs');
const { runGapAnalysis } = require('../gsd-core/bin/lib/gap-checker.cjs');
const { applyRepairs, REMEDY_ACTION, REMEDY_RISK, SEVERITY } = require('../gsd-core/bin/lib/health-diagnostic.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const {
  VALID_CONFIG_KEYS,
  isValidConfigKey,
} = require('../gsd-core/bin/lib/config-schema.cjs');

const REPO_ROOT = path.join(__dirname, '..');
// #2790: settings-integrations.md was consolidated into config.md as the --integrations flag.
const COMMAND_PATH = path.join(REPO_ROOT, 'commands', 'gsd', 'config.md');
const WORKFLOW_PATH = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'settings-integrations.md');
const SKILL_PATH = path.join(REPO_ROOT, '.claude', 'skills', 'gsd-settings-integrations.md');
const SETTINGS_WORKFLOW_PATH = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'settings.md');

// ─── Artifacts ───────────────────────────────────────────────────────────────

describe('#2529 artifacts', () => {
  test('consolidated config.md command exists (#2790: settings-integrations absorbed)', () => {
    // #2790: settings-integrations.md was absorbed into config.md as the --integrations flag.
    assert.ok(fs.existsSync(COMMAND_PATH), `missing ${COMMAND_PATH}`);
  });

  test('config.md frontmatter declares name gsd:config and routes to --integrations', () => {
    const src = fs.readFileSync(COMMAND_PATH, 'utf-8');
    // #2790: consolidated command uses gsd:config name
    assert.match(src, /name:\s*gsd:config/);
    assert.match(src, /description:\s*.+/);
    assert.match(src, /allowed-tools:/);
    assert.match(src, /AskUserQuestion/);
  });

  test('workflow exists at gsd-core/workflows/settings-integrations.md', () => {
    assert.ok(fs.existsSync(WORKFLOW_PATH), `missing ${WORKFLOW_PATH}`);
  });

  test('skill stub or canonical command surface ships (#2790: via config.md --integrations)', () => {
    // #2790: The command surface is now config.md + settings-integrations.md workflow.
    const hasStub = fs.existsSync(SKILL_PATH);
    const hasCanonical =
      fs.existsSync(COMMAND_PATH) && fs.existsSync(WORKFLOW_PATH);
    assert.ok(
      hasStub || hasCanonical,
      `neither ${SKILL_PATH} nor the canonical command/workflow pair exists`
    );
  });

  test('config.md routes --integrations to the settings-integrations workflow', () => {
    const src = fs.readFileSync(COMMAND_PATH, 'utf-8');
    assert.ok(
      src.includes('workflows/settings-integrations.md') || src.includes('--integrations'),
      'config.md must reference settings-integrations workflow or --integrations flag'
    );
  });
});

// ─── Content: search API keys ────────────────────────────────────────────────

describe('#2529 workflow — search integrations', () => {
  test('workflow references all four search fields', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    for (const key of ['brave_search', 'firecrawl', 'exa_search', 'search_gitignored']) {
      assert.ok(src.includes(key), `workflow must reference ${key}`);
    }
  });
});

// ─── Content: review.models routing ──────────────────────────────────────────

describe('#2529 workflow — review.models routing', () => {
  test('workflow references all three reviewer CLIs', () => {
    // #4709: the gemini reviewer lane was retired (Google sunset Gemini CLI), and the
    // integrations wizard's AskUserQuestion options dropped its "Gemini" choice along with it —
    // the workflow's `AskUserQuestion` block at settings-integrations.md:198-200 now offers
    // exactly Claude, Codex, OpenCode.
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    for (const cli of ['claude', 'codex', 'opencode']) {
      assert.ok(
        src.includes(`review.models.${cli}`),
        `workflow must reference review.models.${cli}`
      );
    }
  });

  test('review.models.<cli> keys validate via the federated capability registry', () => {
    // #3651: these pass because the capability registry federates each lane's
    // modelConfigKey into the valid-key set — NOT via a dynamicKeyPatterns regex
    // (no such pattern exists; see the #3651 describe below).
    // #4709: gemini dropped from this list along with the retired lane — review.models.gemini
    // no longer validates because REVIEWER_LANES no longer declares a gemini modelConfigKey.
    for (const cli of ['claude', 'codex', 'opencode']) {
      assert.ok(
        isValidConfigKey(`review.models.${cli}`),
        `review.models.${cli} must pass isValidConfigKey`
      );
    }
  });
});

// ─── Content: agent_skills.<agent-type> injection ────────────────────────────

describe('#2529 workflow — agent_skills injection', () => {
  test('workflow references agent_skills.<agent-type> injection concept', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(src.includes('agent_skills'), 'workflow must reference agent_skills');
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses maintainer-authored workflow markdown, bounded prose, not adversarial input
      /agent_skills\.<[^>]+>|agent_skills\.\w+/.test(src),
      'workflow must reference agent_skills.<agent-type> or concrete agent_skills.<slug>'
    );
  });

  test('agent_skills.<valid-slug> passes validator', () => {
    assert.ok(isValidConfigKey('agent_skills.gsd-executor'));
    assert.ok(isValidConfigKey('agent_skills.gsd-planner'));
    assert.ok(isValidConfigKey('agent_skills.my_custom_agent'));
  });
});

// ─── #3651: prescribed writes must match the real config-set contract ───────

// The set `config-set` actually accepts for review.models.*: the frozen
// first-party registry's configSchema — the exact map isCapabilityConfigKey
// consults (hasOwnProperty), so this helper cannot drift from the validator.
function collectReviewerModelConfigKeys() {
  const registry = require('../gsd-core/bin/lib/capability-registry.cjs');
  const schema = registry.configSchema || {};
  return new Set(
    Object.keys(schema)
      .filter((k) => k.startsWith('review.models.'))
      .map((k) => k.slice('review.models.'.length))
  );
}

// Shared shape for the #3651 behavioral rows: write agent_skills for a slug,
// then read back the resolver's structured diagnostic.
function resolveSkillsCount(tmp, slug) {
  const diag = runGsdTools(['agent-skills', slug, '--json'], tmp);
  assert.ok(diag.success, `agent-skills failed: ${diag.error}`);
  return JSON.parse(diag.output);
}

describe('#3651 workflow — review.models settable-set rule', () => {
  test('workflow states the registry-derived review.models rule, not a dynamic-pattern claim (#3651)', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(
      !src.includes('^review\\.models\\.'),
      'workflow must not claim a review.models dynamic-key pattern — dynamicKeyPatterns has no review.models entry'
    );
    assert.ok(
      /modelConfigKey/.test(src),
      'workflow must name the per-lane modelConfigKey rule'
    );
    assert.ok(
      /capability registry/i.test(src),
      'workflow must state that the settable set is derived from the capability registry'
    );
  });

  test("workflow enumerates exactly the registry's settable review.models lanes (#3651)", () => {
    const registryKeys = collectReviewerModelConfigKeys();
    assert.ok(
      registryKeys.size >= 9,
      `expected the shipped model-bearing lane set from the registry, found ${registryKeys.size}`
    );
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const mentioned = new Set(
      [...src.matchAll(/review\.models\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1])
    );
    for (const key of registryKeys) {
      assert.ok(
        mentioned.has(key),
        `workflow must enumerate settable lane review.models.${key} (registry truth)`
      );
    }
    for (const slug of mentioned) {
      assert.ok(
        registryKeys.has(slug),
        `workflow mentions review.models.${slug} but the registry declares no such settable key`
      );
    }
  });

  test('keyless reviewer lanes have no settable review.models key (#3651)', (t) => {
    // Lanes whose capability declares modelConfigKey: null — the workflow used
    // to walk users into writing these keys, and config-set rejects them.
    // `cursor` gained a real modelConfigKey (#3653) and is no longer keyless.
    for (const keyless of ['qwen', 'coderabbit']) {
      assert.ok(
        !isValidConfigKey(`review.models.${keyless}`),
        `review.models.${keyless} must not validate (lane declares no modelConfigKey)`
      );
    }
    for (const settable of collectReviewerModelConfigKeys()) {
      assert.ok(
        isValidConfigKey(`review.models.${settable}`),
        `review.models.${settable} must validate`
      );
    }

    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);
    const r = runGsdTools(['config-set', 'review.models.qwen', 'qwen-model'], tmp);
    assert.ok(
      !r.success,
      'config-set must reject a keyless lane — the exact error the old workflow steered users into'
    );
  });
});

describe('#3651 workflow — agent_skills array-form write', () => {
  test('workflow prescribes the JSON array agent_skills write, not a comma-joined string (#3651)', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(
      !src.includes('"<skill-a,skill-b,skill-c>"'),
      'the comma-joined string write prescription must be gone — the resolver never splits it'
    );
    assert.ok(
      /config-set agent_skills\.<slug> '\["[^"]{0,80}"(?:,\s*"[^"]{0,80}"){0,20}\]'/.test(src),
      'workflow must show the JSON array write form (config-set agent_skills.<slug> \'["…","…"]\')'
    );
    assert.ok(
      /[Ss]plit/.test(src) && /comma/i.test(src),
      'workflow must instruct the driving agent to split comma-separated input before the write'
    );
  });

  test('JSON array agent_skills write round-trips and resolves per-element (#3651)', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const r = runGsdTools(
      ['config-set', 'agent_skills.gsd-planner', '["skills/alpha","skills/beta"]'],
      tmp
    );
    assert.ok(r.success, `array-form set failed: ${r.error}`);

    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf-8'));
    assert.deepStrictEqual(
      cfg.agent_skills?.['gsd-planner'],
      ['skills/alpha', 'skills/beta'],
      'stored value must be the JSON array, element per skill'
    );

    const parsed = resolveSkillsCount(tmp, 'gsd-planner');
    assert.strictEqual(
      parsed.skills_count,
      2,
      `array form must resolve as 2 skill paths, got ${parsed.skills_count}`
    );
  });

  test('comma-joined agent_skills value resolves as ONE path — the hazard the array form avoids (#3651)', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const r = runGsdTools(
      ['config-set', 'agent_skills.gsd-planner', 'skills/alpha,skills/beta'],
      tmp
    );
    assert.ok(r.success, `comma-string set is accepted by config-set (shape is legal): ${r.error}`);

    const parsed = resolveSkillsCount(tmp, 'gsd-planner');
    assert.strictEqual(
      parsed.skills_count,
      1,
      `a comma-joined string is ONE path (never split) — got ${parsed.skills_count}; if this changes, the workflow prescription and this pin must change together`
    );
  });

  test('single bare-string agent_skills path keeps working (#3651)', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const r = runGsdTools(
      ['config-set', 'agent_skills.gsd-planner', 'skills/solo'],
      tmp
    );
    assert.ok(r.success, `single-string set failed: ${r.error}`);

    const parsed = resolveSkillsCount(tmp, 'gsd-planner');
    assert.strictEqual(parsed.configured, true, 'a single string path is a configured entry');
    assert.strictEqual(parsed.skills_count, 1, 'one string = one skill path');
  });

  test('one-element array agent_skills write resolves identically to the bare string (#3651)', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const r = runGsdTools(
      ['config-set', 'agent_skills.gsd-planner', '["skills/solo"]'],
      tmp
    );
    assert.ok(r.success, `one-element-array set failed: ${r.error}`);

    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf-8'));
    assert.deepStrictEqual(
      cfg.agent_skills?.['gsd-planner'],
      ['skills/solo'],
      'one-element array must persist verbatim'
    );

    const parsed = resolveSkillsCount(tmp, 'gsd-planner');
    assert.strictEqual(parsed.configured, true);
    assert.strictEqual(parsed.skills_count, 1, 'one-element array = one skill path, same as the bare string');
  });
});

// ─── Content: masking ────────────────────────────────────────────────────────

describe('#2529 workflow — API key masking', () => {
  test('workflow documents the **** masking convention', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    // Must reference the **** mask pattern
    assert.ok(src.includes('****'), 'workflow must document the **** mask pattern');
    // Must explicitly state that plaintext is not displayed
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses maintainer-authored workflow markdown, bounded prose, not adversarial input
      /never\s+(echo|display|log|show)[^.]*plaintext|plaintext[^.]*never\s+(echo|display|log|shown)|plaintext[^.]*not\s+(echoed|displayed|logged|shown)|not\s+(echoed|displayed|logged|shown)[^.]*plaintext/i.test(src),
      'workflow must explicitly forbid displaying plaintext API keys'
    );
  });

  test('workflow shows masked-value confirmation pattern, not raw secrets', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    // The confirmation table in the workflow must describe the masked display
    assert.ok(
      /\*\*\*\*\w{0,4}|\*\*\*\* *already set|\*\*\*\*<last.?4>/i.test(src),
      'workflow must describe a masked confirmation pattern (e.g. ****last4 or **** already set)'
    );
  });

  test('workflow includes a Leave / Replace / Clear flow for already-set keys', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(/Leave/i.test(src) && /Replace/i.test(src) && /Clear/i.test(src),
      'workflow must offer Leave / Replace / Clear when a key is already set');
  });
});

// ─── config-set round-trip ───────────────────────────────────────────────────

describe('#2529 config-set round-trip', () => {
  test('brave_search, firecrawl, exa_search, search_gitignored are valid keys', () => {
    for (const k of ['brave_search', 'firecrawl', 'exa_search', 'search_gitignored']) {
      assert.ok(VALID_CONFIG_KEYS.has(k), `${k} must be in VALID_CONFIG_KEYS`);
    }
  });

  test('config-set writes brave_search, firecrawl, exa_search values to config.json', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const r1 = runGsdTools(['config-set', 'brave_search', 'BSKY-111111112222'], tmp);
    assert.ok(r1.success, `brave_search set failed: ${r1.error}`);
    const r2 = runGsdTools(['config-set', 'firecrawl', 'fc-aaaaaaaabbbbcccc'], tmp);
    assert.ok(r2.success, `firecrawl set failed: ${r2.error}`);
    const r3 = runGsdTools(['config-set', 'exa_search', 'ex-000011112222dddd'], tmp);
    assert.ok(r3.success, `exa_search set failed: ${r3.error}`);
    const r4 = runGsdTools(['config-set', 'search_gitignored', 'true'], tmp);
    assert.ok(r4.success, `search_gitignored set failed: ${r4.error}`);

    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf-8'));
    assert.strictEqual(cfg.brave_search, 'BSKY-111111112222');
    assert.strictEqual(cfg.firecrawl, 'fc-aaaaaaaabbbbcccc');
    assert.strictEqual(cfg.exa_search, 'ex-000011112222dddd');
    assert.ok(
      cfg.search_gitignored === true || cfg.search_gitignored === 'true',
      `search_gitignored round-trip mismatch: got ${JSON.stringify(cfg.search_gitignored)}`
    );
  });

  test('config-set round-trips review.models.<cli>', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const r = runGsdTools(
      ['config-set', 'review.models.codex', 'codex exec --model gpt-5'],
      tmp
    );
    assert.ok(r.success, `review.models.codex set failed: ${r.error}`);
    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf-8'));
    assert.strictEqual(cfg.review?.models?.codex, 'codex exec --model gpt-5');
  });

  test('config-set round-trips agent_skills.<agent-type> (array form — the shape the workflow prescribes, #3651)', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const r = runGsdTools(
      ['config-set', 'agent_skills.gsd-executor', '["skill-a","skill-b"]'],
      tmp
    );
    assert.ok(r.success, `agent_skills.gsd-executor set failed: ${r.error}`);
    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf-8'));
    // #3651: the prescribed write form must persist as a real JSON array — the
    // either-shape acceptance this row used to allow hid the comma-string hazard.
    assert.deepStrictEqual(
      cfg.agent_skills?.['gsd-executor'],
      ['skill-a', 'skill-b'],
      `expected the array form to persist verbatim, got ${JSON.stringify(cfg.agent_skills?.['gsd-executor'])}`
    );
  });
});

// ─── Config merge preserves unrelated keys ───────────────────────────────────

describe('#2529 config merge safety', () => {
  test('setting brave_search preserves unrelated workflow.research key', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);
    runGsdTools(['config-set', 'workflow.research', 'false'], tmp);

    const r = runGsdTools(['config-set', 'brave_search', 'BSKY-preserve-me-9999'], tmp);
    assert.ok(r.success, `set failed: ${r.error}`);

    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf-8'));
    assert.strictEqual(cfg.workflow?.research, false, 'unrelated workflow.research must be preserved');
    assert.strictEqual(cfg.brave_search, 'BSKY-preserve-me-9999');
  });

  test('setting agent_skills.gsd-executor preserves unrelated review.models.codex', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);
    runGsdTools(['config-set', 'review.models.codex', 'codex exec'], tmp);

    const r = runGsdTools(['config-set', 'agent_skills.gsd-planner', 'a,b'], tmp);
    assert.ok(r.success, `set failed: ${r.error}`);

    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf-8'));
    assert.strictEqual(cfg.review?.models?.codex, 'codex exec', 'unrelated review.models.codex must be preserved');
    assert.ok(cfg.agent_skills?.['gsd-planner'], 'agent_skills.gsd-planner must be set');
  });
});

// ─── /gsd-settings mentions /gsd-settings-integrations ──────────────────────

describe('#2529 /gsd-settings mentions new command', () => {
  test('settings workflow mentions canonical /gsd-config --integrations', () => {
    const src = fs.readFileSync(SETTINGS_WORKFLOW_PATH, 'utf-8');
    assert.ok(
      src.includes('/gsd:config --integrations'),
      'settings.md must mention /gsd:config --integrations'
    );
    assert.ok(
      !src.includes('/gsd-settings-integrations'),
      'settings.md must not mention the legacy /gsd-settings-integrations variant'
    );
  });
});

// ─── Negative scenarios ──────────────────────────────────────────────────────

describe('#2529 negative — invalid inputs rejected', () => {
  test('invalid agent-type with path separators is rejected by validator', () => {
    assert.ok(!isValidConfigKey('agent_skills.../etc/passwd'),
      'agent_skills.../etc/passwd must be rejected');
    assert.ok(!isValidConfigKey('agent_skills./evil'),
      'agent_skills./evil must be rejected');
    assert.ok(!isValidConfigKey('agent_skills.a b c'),
      'agent_skills with spaces must be rejected');
    assert.ok(!isValidConfigKey('agent_skills.$(whoami)'),
      'agent_skills with shell metacharacters must be rejected');
  });

  test('config-set rejects agent_skills with path traversal', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const r = runGsdTools(['config-set', 'agent_skills.../etc/passwd', 'x'], tmp);
    assert.ok(!r.success, 'config-set must reject path-traversal agent-type slug');
  });

  test('malformed review.models entry (empty cli) is rejected', () => {
    assert.ok(!isValidConfigKey('review.models.'),
      'review.models. (empty) must be rejected');
    assert.ok(!isValidConfigKey('review.models'),
      'review.models (no cli) must be rejected');
    assert.ok(!isValidConfigKey('review.models.claude/../../x'),
      'review.models with path separators must be rejected');
  });
});

// ─── Security: plaintext never leaks to disk outside config.json ─────────────

describe('#2529 security — plaintext containment', () => {
  test('after setting brave_search, plaintext appears only in config.json', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    // Build sentinel via concat so secret-scanners do not flag the literal.
    const marker = ['MASKCHECK', '9f3a7b2c'].join('-');
    const r = runGsdTools(['config-set', 'brave_search', marker], tmp);
    assert.ok(r.success, `set failed: ${r.error}`);

    const planning = path.join(tmp, '.planning');
    const hits = [];
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.isFile()) continue;
        let buf;
        try { buf = fs.readFileSync(full, 'utf-8'); } catch { continue; }
        if (buf.includes(marker)) hits.push(full);
      }
    }
    walk(planning);

    assert.deepStrictEqual(
      hits.map(h => path.basename(h)).sort(),
      ['config.json'],
      `plaintext marker leaked outside config.json: found in ${hits.join(', ')}`
    );
  });

  test('config-set does not echo plaintext secret on stdout/stderr', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const marker = ['ECHOCHECK', '77aa33bb'].join('-');
    const r = runGsdTools(['config-set', 'brave_search', marker], tmp);
    assert.ok(r.success, `set failed: ${r.error}`);
    const combined = `${r.output || ''}\n${r.error || ''}`;
    assert.ok(
      !combined.includes(marker),
      `config-set output must not echo the plaintext marker. Got:\n${combined}`
    );
  });

  test('config-get masks secrets and never echoes plaintext for brave_search/firecrawl/exa_search', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    runGsdTools(['config-ensure-section'], tmp);

    const cases = [
      { key: 'brave_search', marker: ['GETMASK', 'brave', 'aaaa1111'].join('-') },
      { key: 'firecrawl',    marker: ['GETMASK', 'fc',    'bbbb2222'].join('-') },
      { key: 'exa_search',   marker: ['GETMASK', 'ex',    'cccc3333'].join('-') },
    ];

    for (const { key, marker } of cases) {
      const set = runGsdTools(['config-set', key, marker], tmp);
      assert.ok(set.success, `${key} set failed: ${set.error}`);

      const get = runGsdTools(['config-get', key], tmp);
      assert.ok(get.success, `${key} get failed: ${get.error}`);
      const combined = `${get.output || ''}\n${get.error || ''}`;
      assert.ok(
        !combined.includes(marker),
        `config-get must not echo plaintext for ${key}. Got:\n${combined}`
      );
      // Must contain the masked tail (last 4 of marker)
      const expectedMask = '****' + marker.slice(-4);
      assert.ok(
        combined.includes(expectedMask),
        `config-get must show masked form (${expectedMask}) for ${key}. Got:\n${combined}`
      );
    }
  });
});

// ─── #7417: every search API key field is masked ────────────────────────────

const SEARCH_KEYS = [
  'brave_search',
  'firecrawl',
  'exa_search',
  'tavily_search',
  'ref_search',
  'perplexity',
  'jina',
  'serply_search',
  'keenable_search',
];

// Dummy keys are joined from parts so secret scanners do not flag a literal.
const dummyKey = (key, tail) => ['FAKEKEY', key, tail].join('-');

function searchKeyProject(t) {
  const tmp = createTempProject();
  t.after(() => cleanup(tmp));
  const env = homeSandboxEnv(tmp);
  const run = (args) => {
    const r = runGsdTools(args, tmp, env);
    assert.ok(r.success, `${args.join(' ')} failed: ${r.error}`);
    return r.output;
  };
  const json = (args) => JSON.parse(run(args));
  const stored = () => JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf-8'));
  run(['config-ensure-section']);
  return { run, json, stored };
}

describe('#7417 search API key masking', () => {
  test('config-set and config-get never print a stored key', (t) => {
    const { run, stored } = searchKeyProject(t);
    for (const key of SEARCH_KEYS) {
      const first = dummyKey(key, '1111');
      const second = dummyKey(key, '2222');
      const set1 = run(['config-set', key, first]);
      const set2 = run(['config-set', key, second]);
      const get = run(['config-get', key]);
      const getRaw = run(['config-get', key, '--raw']);

      for (const out of [set1, set2, get, getRaw]) {
        assert.ok(!out.includes(first) && !out.includes(second), `${key} leaked: ${out}`);
      }
      assert.strictEqual(JSON.parse(set1).value, '****1111', key);
      assert.strictEqual(JSON.parse(set2).value, '****2222', key);
      assert.strictEqual(JSON.parse(set2).previousValue, '****1111', key);
      assert.strictEqual(JSON.parse(set2).masked, true, key);
      assert.strictEqual(JSON.parse(get), '****2222', key);
      assert.strictEqual(getRaw, '****2222', key);
      assert.strictEqual(stored()[key], second, `${key}: config.json keeps the plain key`);
    }
  });

  test('dry run and unset mask the previous key', (t) => {
    const { run, json, stored } = searchKeyProject(t);
    for (const key of SEARCH_KEYS) {
      const old = dummyKey(key, '1111');
      const next = dummyKey(key, '2222');
      run(['config-set', key, old]);

      const dry = json(['config-set', key, next, '--dry-run']);
      assert.strictEqual(dry.value, '****2222', key);
      assert.strictEqual(dry.previousValue, '****1111', key);
      assert.strictEqual(dry.masked, true, key);

      const dryUnset = json(['config-set', key, 'null', '--dry-run']);
      assert.strictEqual(dryUnset.previousValue, '****1111', key);
      assert.strictEqual(dryUnset.masked, true, key);
      assert.strictEqual(stored()[key], old, `${key}: a dry run writes nothing`);

      const unset = json(['config-set', key, 'null']);
      assert.strictEqual(unset.previousValue, '****1111', key);
      assert.strictEqual(unset.masked, true, key);

      const again = json(['config-set', key, 'null']);
      assert.ok(!('previousValue' in again), `${key}: an absent previousValue stays absent`);
    }
  });

  test('a boolean switch stays readable', (t) => {
    const { run, json, stored } = searchKeyProject(t);
    for (const key of SEARCH_KEYS) {
      for (const [first, second] of [[true, false], [false, true]]) {
        run(['config-set', key, String(first)]);

        const dry = json(['config-set', key, String(second), '--dry-run']);
        assert.strictEqual(dry.value, second, key);
        assert.strictEqual(dry.previousValue, first, key);

        const set = json(['config-set', key, String(second)]);
        assert.strictEqual(set.value, second, key);
        assert.strictEqual(set.previousValue, first, key);
        assert.strictEqual(set.masked, true, key);

        assert.strictEqual(json(['config-get', key]), second, key);
        assert.strictEqual(run(['config-get', key, '--raw']), String(second), key);
        assert.strictEqual(stored()[key], second, key);
      }
      assert.strictEqual(run(['config-set', key, 'false', '--raw']), `${key}=false`);

      const dryUnset = json(['config-set', key, 'null', '--dry-run']);
      assert.strictEqual(dryUnset.previousValue, false, key);
      const unset = json(['config-set', key, 'null']);
      assert.strictEqual(unset.previousValue, false, key);
    }
  });

  test('a new key field masks at the reveal boundary', (t) => {
    const { run, json } = searchKeyProject(t);
    for (const [value, expected] of [['abcdefg', '****'], ['abcdefgh', '****efgh'], ['abcdefghi', '****fghi']]) {
      run(['config-set', 'tavily_search', value]);
      assert.strictEqual(json(['config-get', 'tavily_search']), expected, value);
    }
  });

  test('unset key prints (unset)', (t) => {
    const { run, json } = searchKeyProject(t);
    for (const key of SEARCH_KEYS) {
      run(['config-set', key, 'null']);
      assert.strictEqual(json(['config-get', key, '--default', 'null']), '(unset)', key);
    }
  });

  test('webrouter_search is a switch and prints as is', (t) => {
    const { run, json } = searchKeyProject(t);
    run(['config-set', 'webrouter_search', 'true']);
    assert.strictEqual(json(['config-get', 'webrouter_search']), true);
  });

  test('config-new-project dry-run preview masks keys and keeps booleans', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    const env = homeSandboxEnv(tmp);
    const key = dummyKey('tavily_search', '3333');
    const choices = JSON.stringify({ tavily_search: key, jina: true });

    const r = runGsdTools(['config-new-project', choices, '--dry-run'], tmp, env);
    assert.ok(r.success, r.error);
    assert.ok(!r.output.includes(key), r.output);
    const { config } = JSON.parse(r.output);
    assert.strictEqual(config.tavily_search, '****3333');
    assert.strictEqual(config.jina, true);
    assert.strictEqual(typeof config.firecrawl, 'boolean');

    const bare = runGsdTools(['config-new-project', '{}', '--dry-run'], tmp, env);
    assert.ok(bare.success, bare.error);
    assert.strictEqual(typeof JSON.parse(bare.output).config.brave_search, 'boolean');
  });

  test('state load masks stored keys', (t) => {
    const { run, json, stored } = searchKeyProject(t);
    for (const key of SEARCH_KEYS) run(['config-set', key, dummyKey(key, '4444')]);
    run(['config-set', 'model_profile', 'quality']);

    const out = run(['state', 'load']);
    for (const key of SEARCH_KEYS) {
      assert.ok(!out.includes(dummyKey(key, '4444')), `state load leaked ${key}`);
      assert.strictEqual(stored()[key], dummyKey(key, '4444'), `${key}: config.json keeps the plain key`);
    }
    const { config } = JSON.parse(out);
    assert.strictEqual(config.brave_search, '****4444');
    assert.strictEqual(config.firecrawl, '****4444');
    assert.strictEqual(config.exa_search, '****4444');
    assert.strictEqual(config.model_profile, 'quality');

    for (const key of SEARCH_KEYS) run(['config-set', key, 'true']);
    const switched = json(['state', 'load']).config;
    assert.strictEqual(switched.brave_search, true);
    assert.strictEqual(switched.firecrawl, true);
    assert.strictEqual(switched.exa_search, true);
  });
});

// ─── #7417: a JSON syntax error never quotes the file ───────────────────────

describe('#7417 invalid JSON errors hold no part of a key', () => {
  // An unquoted value: V8 quotes the text around it in its SyntaxError message.
  const unquoted = dummyKey('tavily_search', '5555');

  function brokenProject(t) {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), `{"tavily_search": ${unquoted}}`);
    return tmp;
  }

  function refused(args, tmp) {
    const r = runGsdTools([...args, '--json-errors'], tmp, homeSandboxEnv(tmp));
    assert.strictEqual(r.success, false, `${args.join(' ')} must fail`);
    assert.strictEqual(r.exitCode, 1);
    const all = `${r.output || ''}\n${r.error || ''}`;
    assert.ok(!all.includes('FAKE'), all);
    return JSON.parse(r.error.trim().split('\n').pop());
  }

  test('config-get and config-set report an unreadable config without its text', (t) => {
    const tmp = brokenProject(t);
    for (const args of [['config-get', 'mode'], ['config-set', 'mode', 'yolo']]) {
      const failure = refused(args, tmp);
      assert.strictEqual(failure.reason, 'config_parse_failed');
      assert.strictEqual(failure.message, 'Failed to read config.json: the file is not valid JSON');
    }
  });

  test('config-new-project reports an invalid argument without its text', (t) => {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    const failure = refused(['config-new-project', `{"jina":${unquoted}}`], tmp);
    assert.strictEqual(failure.reason, 'unknown');
    assert.strictEqual(failure.message, 'Invalid JSON for config-new-project: the argument is not valid JSON');
  });

  test('the quiet config reader names the broken file without its text', (t) => {
    const tmp = brokenProject(t);
    const { configError } = readConfigFilesQuiet(stubProjectContext(tmp), null);
    assert.strictEqual(configError.message, 'the file is not valid JSON');
  });

  test('the capability writer reports a malformed config without its text', (t) => {
    const tmp = brokenProject(t);
    const configDir = createTempDir();
    t.after(() => cleanup(configDir));
    const { errors } = setCapabilityState(resolveProjectContext(tmp), configDir, [
      { id: 'research', gates: { 'workflow.research': false } },
    ]);
    assert.deepStrictEqual(errors, ['config.json is malformed: the file is not valid JSON']);
  });

  test('the install-time effort reader warns without the text of the file', (t) => {
    const tmp = brokenProject(t);
    const previousHome = process.env.GSD_HOME;
    process.env.GSD_HOME = tmp;
    t.after(() => {
      if (previousHome === undefined) delete process.env.GSD_HOME;
      else process.env.GSD_HOME = previousHome;
    });
    const written = [];
    const write = t.mock.method(process.stderr, 'write', (chunk) => { written.push(String(chunk)); return true; });
    const effort = readGsdEffectiveEffortConfig(tmp);
    write.mock.restore();

    assert.strictEqual(effort, null);
    const warnings = written.join('');
    assert.ok(warnings.includes('the file is not valid JSON') && !warnings.includes('FAKE'), warnings);
  });

  test('the gap analysis names an unreadable config without its text', (t) => {
    const tmp = brokenProject(t);
    const phaseDir = path.join(tmp, '.planning', 'phases', '01-setup');
    fs.mkdirSync(phaseDir, { recursive: true });
    const result = runGapAnalysis(resolveProjectContext(tmp), phaseDir);
    assert.deepStrictEqual(result.unreadable.map((entry) => entry.reason), ['the file is not valid JSON']);
  });

  test('the add-key health repair fails without the text of the file', (t) => {
    const tmp = brokenProject(t);
    for (const action of [REMEDY_ACTION.ADD_NYQUIST_KEY, REMEDY_ACTION.ADD_AI_INTEGRATION_PHASE_KEY]) {
      const diagnostic = { code: 'W008', severity: SEVERITY.WARNING, message: 'add the key', remedy: { action, risk: REMEDY_RISK.NONE, args: {} } };
      const result = applyRepairs(resolveProjectContext(tmp), [diagnostic], true, false);
      assert.deepStrictEqual(result.applied, [], action);
      assert.deepStrictEqual(result.details.map((row) => row.error), ['the file is not valid JSON'], action);
    }
  });
});

// ─── #7417: config-get --all ────────────────────────────────────────────────

describe('#7417 config-get --all prints the stored config with search keys masked', () => {
  const keys = [...SECRET_CONFIG_KEYS];
  const rest = {
    mode: 'interactive',
    project_code: 'A "B": C',
    search_gitignored: false,
    workflow: { research: true },
  };
  // Each row stores one kind of value in every key field.
  const kinds = [
    ['a string', 'FAKE-search-key-7777', '****7777'],
    ['a short string', 'FAKEkey', '****'],
    ['a number', 123456789012, '****9012'],
    ['an array', ['FAKE-search-key-7777'], '****'],
    ['an object', { value: 'FAKE-search-key-7777' }, '****'],
    ['an empty string', '', '(unset)'],
    ['null', null, '(unset)'],
    ['true', true, true],
    ['false', false, false],
  ];
  const fill = (value) => ({ ...Object.fromEntries(keys.map((key) => [key, value])), ...rest });

  function project(t) {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    const file = path.join(tmp, '.planning', 'config.json');
    const call = (args) => runGsdTools([...args, '--json-errors'], tmp, homeSandboxEnv(tmp));
    return { tmp, file, call };
  }

  const failure = (r) => {
    assert.strictEqual(r.success, false);
    return { exitCode: r.exitCode, ...JSON.parse(r.error.trim().split('\n').pop()) };
  };

  for (const [kind, value, printed] of kinds) {
    test(`${kind} in every key field`, (t) => {
      const { file, call } = project(t);
      const stored = JSON.stringify(fill(value), null, 2);
      fs.writeFileSync(file, stored);

      const r = call(['config-get', '--all']);
      assert.ok(r.success, r.error);
      assert.deepStrictEqual(JSON.parse(r.output), fill(printed));
      assert.strictEqual(fs.readFileSync(file, 'utf8'), stored, 'the file is not changed');
    });
  }

  test('reads the workstream file and inherits nothing from the root', (t) => {
    const { tmp, file, call } = project(t);
    fs.writeFileSync(file, JSON.stringify({ mode: 'yolo', jina: 'FAKE-root-key-1111' }));
    const wsDir = path.join(tmp, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'config.json'), JSON.stringify({ tavily_search: 'FAKE-ws-key-2222' }));

    const r = call(['config-get', '--all', '--ws', 'alpha']);
    assert.ok(r.success, r.error);
    assert.deepStrictEqual(JSON.parse(r.output), { tavily_search: '****2222' });
  });

  test('a missing or broken file fails as config-get <key> does', (t) => {
    const { file, call } = project(t);
    const missing = failure(call(['config-get', '--all']));
    assert.strictEqual(missing.reason, 'config_no_file');
    assert.deepStrictEqual(missing, failure(call(['config-get', 'no.such.key'])));

    fs.writeFileSync(file, '{"tavily_search": FAKE-search-key-5555}');
    const broken = failure(call(['config-get', '--all']));
    assert.strictEqual(broken.reason, 'config_parse_failed');
    assert.deepStrictEqual(broken, failure(call(['config-get', 'no.such.key'])));
  });

  test('a file that is not a JSON object is not printed', (t) => {
    const { file, call } = project(t);
    for (const text of ['"FAKE-search-key-6666"', '["FAKE-search-key-6666"]', 'null']) {
      fs.writeFileSync(file, text);
      const r = call(['config-get', '--all']);
      assert.strictEqual(failure(r).reason, 'config_parse_failed', text);
      assert.ok(!`${r.output || ''}${r.error}`.includes('FAKE'), text);
    }
  });

  test('takes no key and no --default', (t) => {
    const { file, call } = project(t);
    fs.writeFileSync(file, JSON.stringify(rest));
    for (const args of [['config-get', 'mode', '--all'], ['config-get', '--all', 'mode'], ['config-get', '--all', '--default', 'x']]) {
      assert.strictEqual(failure(call(args)).reason, 'usage', args.join(' '));
    }
  });
});

// ─── #7417: a key path that goes into a key field ───────────────────────────

describe('#7417 a key path through a search key field is masked', () => {
  const secret = 'FAKE-nested-key-8888';
  const stored = {
    jina: [secret],
    brave_search: { value: secret, deeper: { list: [secret] } },
    exa_search: { enabled: true },
    workflow: { auto_advance: true },
    project_code: 'ALPHA-project',
  };

  function project(t) {
    const tmp = createTempProject();
    t.after(() => cleanup(tmp));
    fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), JSON.stringify(stored));
    return (args) => {
      const r = runGsdTools(args, tmp, homeSandboxEnv(tmp));
      assert.ok(r.success, r.error);
      assert.ok(!r.output.includes('FAKE'), `${args.join(' ')}: ${r.output}`);
      return r.output;
    };
  }

  for (const [label, key] of [
    ['an array element', 'jina.0'],
    ['an object member', 'brave_search.value'],
    ['a deeper path', 'brave_search.deeper.list.0'],
  ]) {
    test(`${label}: ${key}`, (t) => {
      const run = project(t);
      assert.strictEqual(JSON.parse(run(['config-get', key])), '****8888');
      assert.strictEqual(run(['config-get', key, '--raw']), '****8888');
    });
  }

  test('the --default route is masked', (t) => {
    const run = project(t);
    const args = ['config-get', 'brave_search.absent', '--default', secret];
    assert.strictEqual(JSON.parse(run(args)), '****8888');
    assert.strictEqual(run([...args, '--raw']), '****8888');
  });

  test('a boolean and a path through no key field stay readable', (t) => {
    const run = project(t);
    assert.strictEqual(JSON.parse(run(['config-get', 'exa_search.enabled'])), true);
    assert.strictEqual(JSON.parse(run(['config-get', 'workflow.auto_advance'])), true);
    assert.strictEqual(run(['config-get', 'project_code', '--raw']), 'ALPHA-project');
  });

  test('a key field name further down the path stays readable', (t) => {
    const run = project(t);
    const model = 'review.reviewer_instances.perplexity.model';
    run(['config-set', model, 'sonar-pro']);
    assert.strictEqual(run(['config-get', model, '--raw']), 'sonar-pro');
    assert.strictEqual(JSON.parse(run(['config-get', '--all'])).review.reviewer_instances.perplexity.model, 'sonar-pro');
    run(['config-set', 'agent_skills.jina', 'skills/alpha']);
    assert.strictEqual(run(['config-get', 'agent_skills.jina', '--raw']), 'skills/alpha');
    const set = JSON.parse(run(['config-set', 'agent_skills.jina', 'skills/beta']));
    assert.deepStrictEqual([set.value, set.previousValue, set.masked], ['skills/beta', 'skills/alpha', undefined]);
  });
});

// ─── #7417: a large config, and the search fields of init ───────────────────

describe('#7417 config-get --all prints a large config itself', () => {
  // The serialized size output() measures: it moves to an @file: path above 50000.
  for (const size of [49999, 50000, 50001]) {
    test(`${size} characters of JSON`, (t) => {
      const tmp = createTempProject();
      t.after(() => cleanup(tmp));
      const empty = JSON.stringify({ project_code: '' }, null, 2).length;
      const config = { project_code: 'x'.repeat(size - empty) };
      assert.strictEqual(JSON.stringify(config, null, 2).length, size);
      fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), JSON.stringify(config));
      const r = runGsdTools(['config-get', '--all'], tmp, homeSandboxEnv(tmp));
      assert.ok(r.success, r.error);
      assert.ok(!r.output.startsWith('@file:'), r.output.slice(0, 80));
      assert.deepStrictEqual(JSON.parse(r.output), config);
    });
  }
});

describe('#7417 init phase-op masks every kind of stored search key', () => {
  for (const [label, stored, shown] of [
    ['a number', 12345678901, '****8901'],
    ['an array', ['FAKE-init-key-3333'], '****'],
    ['a boolean', true, true],
  ]) {
    test(label, (t) => {
      const tmp = createTempProject();
      t.after(() => cleanup(tmp));
      const fields = ['brave_search', 'firecrawl', 'exa_search'];
      fs.writeFileSync(
        path.join(tmp, '.planning', 'config.json'),
        JSON.stringify(Object.fromEntries(fields.map((field) => [field, stored]))),
      );
      const r = runGsdTools(['init', 'phase-op', '1'], tmp, homeSandboxEnv(tmp));
      assert.ok(r.success, r.error);
      const result = JSON.parse(r.output);
      assert.deepStrictEqual(fields.map((field) => result[field]), fields.map(() => shown));
    });
  }
});

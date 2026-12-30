// #6206: a runtime-loaded workflow, agent or command must not give a full Claude model ID
// as the example value for the Agent tool's `model=` parameter. On Claude Code that
// parameter takes an alias ("sonnet", "opus"), so a full-ID example makes the orchestrator
// pass `model="claude-sonnet-5"` and the spawn fails. The text of these files is what the
// runtime loads, so the guard reads the files themselves.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['gsd-core/workflows', 'gsd-core/references', 'gsd-core/templates', 'gsd-core/contexts', 'agents', 'commands'];

// `model=`, `model:` (YAML / frontmatter), `"model":` (JSON), or the prose "explicit model name";
// also covers suffixed names such as `executor_model=` and `"planner_model":`
const MODEL_PARAM_RE = /"?(?:\b|_)model"?\s*[=:]|explicit model name/i;
// any `claude-` ID that carries a digit: current (`claude-opus-4-8`, `claude-sonnet-5`) and dated or
// legacy (`claude-3-5-sonnet-20241022`) forms; `claude-code` and the like carry no digit. An ID behind a provider
// prefix (`anthropic/claude-sonnet-4-5`, Bedrock `us.anthropic.claude-sonnet-4-5-...`) is the value a non-Claude-Code
// runtime takes, so it is not flagged.
const FULL_MODEL_ID_RE = /(?<!\/|anthropic\.)\bclaude-(?=[a-z0-9.-]*\d)[a-z0-9][a-z0-9.-]*/i;

/** True when the line names a full Claude model ID in the context of the `model=` parameter. */
function citesFullModelIdAsAgentModel(line) {
  return MODEL_PARAM_RE.test(line) && FULL_MODEL_ID_RE.test(line);
}

function listMarkdown(relDir) {
  const out = [];
  const walk = (rel) => {
    const entries = fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const next = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(next);
      else if (e.isFile() && e.name.endsWith('.md')) out.push(next);
    }
  };
  walk(relDir);
  return out;
}

function readLines(rel) {
  // allow-test-rule: source-text-is-the-product (#6206)
  return splitLines(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

const EXECUTE_PHASE = 'gsd-core/workflows/execute-phase.md';

test('#6206: no runtime-loaded .md cites a full Claude model ID as an Agent model= value', () => {
  const files = SCAN_DIRS.flatMap(listMarkdown);
  assert.ok(files.length > 50, `expected the scan to cover the runtime corpus, got ${files.length} files`);
  const offenders = [];
  for (const rel of files) {
    // allow-test-rule: source-text-is-the-product (#6206)
    const lines = readLines(rel);
    lines.forEach((line, i) => {
      if (citesFullModelIdAsAgentModel(line)) offenders.push(`${rel}:${i + 1}`);
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `these lines give a full model ID as the example model= value; Claude Code takes an alias ` +
      `such as "sonnet" (#6206):\n  ${offenders.join('\n  ')}`,
  );
});

test('#6206: execute-phase.md still tells the orchestrator to omit model= on inherit or empty', () => {
  // allow-test-rule: source-text-is-the-product (#6206)
  const lines = readLines(EXECUTE_PHASE);
  assert.ok(
    lines.some((l) => l.includes('**Model resolution:**') && l.includes('`"inherit"` or empty, omit the `model=`')),
    'execute-phase.md lost the omit-on-inherit-or-empty rule on the Model resolution line',
  );
});

test('#6206: execute-phase.md Model resolution line gives an alias example', () => {
  // allow-test-rule: source-text-is-the-product (#6206)
  const lines = readLines(EXECUTE_PHASE);
  const line = lines.find((l) => l.includes('**Model resolution:**'));
  assert.ok(line, 'execute-phase.md has no **Model resolution:** line');
  assert.ok(line.includes('"sonnet"'), 'the Model resolution line must give the alias "sonnet" as its example');
});

test('#6206: citesFullModelIdAsAgentModel flags only a full ID used as a model= value', () => {
  assert.equal(citesFullModelIdAsAgentModel('model="claude-opus-4-8"'), true);
  assert.equal(citesFullModelIdAsAgentModel('executor_model="claude-opus-4-8"'), true);
  assert.equal(citesFullModelIdAsAgentModel('  "planner_model": "claude-sonnet-5"'), true);
  assert.equal(citesFullModelIdAsAgentModel('executor_model="sonnet"'), false);
  assert.equal(
    citesFullModelIdAsAgentModel('Only set `model=` when executor_model is an explicit model name (e.g. "sonnet")'),
    false,
  );
  assert.equal(
    citesFullModelIdAsAgentModel(
      '      { label: "anthropic", description: "claude-opus-4-8 / claude-sonnet-5 / claude-haiku-4-5 (Anthropic / Claude)" },',
    ),
    false,
  );
});

test('#6206: citesFullModelIdAsAgentModel flags the YAML, JSON and dated or legacy ID forms, not aliases', () => {
  for (const line of [
    'model: "claude-opus-4-7"',
    'model: claude-sonnet-5',
    '  "model": "claude-3-5-sonnet-20241022"',
    'Agent(model="claude-haiku-4-5-20251001")',
  ]) {
    assert.equal(citesFullModelIdAsAgentModel(line), true, line);
  }
  for (const line of ['model="sonnet"', 'model: opus', '"model": "haiku"', 'model: claude-code',
    'model: "anthropic/claude-sonnet-4-5"',
    'model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0"',
  ]) {
    assert.equal(citesFullModelIdAsAgentModel(line), false, line);
  }
});

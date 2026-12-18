'use strict';
// #5328: hooks.agent_model_guard has one vocabulary, warn | deny | false, across the config-set
// validator, both doc rows and the hook. Registered in scripts/docs-guard-registry.cjs (reads docs/CONFIGURATION.md).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, cleanup } = require('./helpers.cjs');
const { setEnvForTest } = require('./helpers/isolated-env.cjs');
const { createFixture } = require('./fixtures/index.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { splitTableRow } = require('../gsd-core/bin/lib/markdown-table.cjs');

const VOCAB = ['`"warn"`', '`"deny"`', '`false`'];
const row = (file) => splitLines(fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).find((l) => l.startsWith('| `hooks.agent_model_guard` |'));

test('hooks.agent_model_guard vocabulary: config-set, both doc rows and the hook agree on warn, deny and false', (t) => {
  const project = createFixture({ prefix: 'gsd-amg-vocab-', planning: true, git: true, projectDoc: false });
  t.after(() => cleanup(project));
  const config = (mode) => fs.writeFileSync(path.join(project, '.planning', 'config.json'),
    JSON.stringify({ runtime: 'claude', model_overrides: { 'gsd-planner': 'opus' }, hooks: { agent_model_guard: mode } }));
  setEnvForTest(t, { GSD_RUNTIME: undefined });
  const { evaluateDispatch } = require('../hooks/gsd-agent-isolation-guard.js');
  const wrong = { hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: project, tool_input: { subagent_type: 'gsd-planner', model: 'claude-haiku-4-5' } };
  config('warn');
  for (const [v, action] of [['warn', 'warn'], ['deny', 'block'], ['false', 'allow']]) {
    assert.ok(runGsdTools(['config-set', 'hooks.agent_model_guard', v], project).success, v);
    assert.equal(evaluateDispatch(wrong).action, action, `config-set ${v}`);
  }
  assert.equal(runGsdTools(['config-set', 'hooks.agent_model_guard', 'block'], project).success, false);
  cleanup(path.join(project, '.planning', 'config.json'));
  assert.ok(runGsdTools(['config-new-project', JSON.stringify({ hooks: { agent_model_guard: 'false' } })], project).success);
  const created = fs.readFileSync(path.join(project, '.planning', 'config.json'), 'utf8');
  assert.equal(JSON.parse(created).hooks?.agent_model_guard, false, `config-new-project wrote ${created.slice(0, 400)}`);
  assert.deepEqual(splitTableRow(row('gsd-core/references/planning-config.md'))[3].match(/`[^`]+`/g), VOCAB);
  const modes = splitTableRow(row('docs/CONFIGURATION.md'))[3].match(/`(?:"[^"`]*"|true|false)`/g);
  assert.deepEqual([...new Set(modes)], VOCAB);
  for (const [mode, action] of [['warn', 'warn'], ['deny', 'block'], [false, 'allow'], [true, 'warn'], ['off', 'warn']]) {
    config(mode);
    assert.equal(evaluateDispatch(wrong).action, action, String(mode));
  }
});

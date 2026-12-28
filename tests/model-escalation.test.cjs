'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { setEnvForTest } = require('./helpers/isolated-env.cjs');
const { escalationAllows } = require('../gsd-core/bin/lib/model-escalation.cjs');

test('property: a record counts for a dispatch iff the model is of its tier family and either side has no session or both carry the same one', () => {
  // the dispatched models of the record's tier family (an alias and a full id) and of two others
  const dispatched = fc.constantFrom('opus', 'claude-opus-4-8', 'sonnet', 'haiku');
  fc.assert(fc.property(fc.constantFrom(undefined, 's1', 's2', ''), fc.constantFrom(undefined, 's1', 's2', ''), dispatched, (recSession, session, model) => {
    const rec = { model: 'opus', written_at: 0, ...(recSession === undefined ? {} : { session: recSession }) };
    const sameFamily = model === 'opus' || model === 'claude-opus-4-8';
    return escalationAllows(rec, model, { now: 0, session }) === (sameFamily && (session === undefined || recSession === undefined || recSession === session));
  }));
});

test('property: modelFamily maps a claude- id or an exact alias to its tier, and anything else to its lower-cased id', () => {
  const { modelFamily } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const { CLAUDE_AGENT_ALIASES } = require('../gsd-core/bin/lib/model-catalog.cjs');
  const tiers = fc.constantFrom(...CLAUDE_AGENT_ALIASES);
  const claude = fc.constantFrom('claude-', 'anthropic/claude-', 'us.anthropic.claude-', 'claude-3-5-', 'claude-3-');
  const post = fc.constantFrom('', '-4-6', '-4-5-20250929', '@20250805', '4', '45', '.1', '_x', ' 2', '[1m]');
  const folded = (name, upper) => modelFamily(upper ? name.toUpperCase() : name);
  fc.assert(fc.property(tiers, claude, post, fc.boolean(), (tier, l, r, upper) => folded(`${l}${tier}${r}`, upper) === tier));
  fc.assert(fc.property(tiers, fc.constantFrom('', '[1m]'), fc.boolean(), (tier, r, upper) => folded(`${tier}${r}`, upper) === tier));
  // A tier name outside those two shapes is not that tier: `not-opus` and `opus-evil` keep their own id.
  fc.assert(fc.property(tiers, fc.constantFrom('not-', 'x', 'xclaude-', 'claude-x-', 'claude'), fc.constantFrom('', '-evil', 'x'), (tier, l, r) =>
    modelFamily(`${l}${tier}${r}`) === `${l}${tier}${r}`));
  fc.assert(fc.property(tiers, fc.constantFrom('-evil', '-4-6', 'x', '[1m]x'), (tier, r) => modelFamily(`${tier}${r}`) === `${tier}${r}`));
  fc.assert(fc.property(tiers, claude, (tier, l) => modelFamily(`${l}${tier}x`) === `${l}${tier}x`));
  fc.assert(fc.property(fc.constantFrom('gpt-5', 'o3', 'gemini-2.5-pro'), (id) => modelFamily(id) === id));
});

test('property: writeEscalation leaves .gsd/.gitignore exactly as the one owner (ensureToolOwnedGsdDir) merges it, once; an absent file becomes *', (t) => {
  const { writeEscalation, GSD_IGNORE_BLOCK } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const { marker, rules } = GSD_IGNORE_BLOCK;
  const dir = createTempDir('gsd-esc-ignore-');
  const { ignoreAdditions } = require('../gsd-core/bin/lib/gsd-tool-dir.cjs');
  t.after(() => cleanup(dir));
  const file = path.join(dir, '.gsd', '.gitignore');
  writeEscalation(dir, 'gsd-executor', 'opus');
  assert.equal(fs.readFileSync(file, 'utf8'), '*\n', 'an absent .gitignore must become *');
  const line = fc.constantFrom('*', '* ', '!*', 'a*', '/x', '', marker, '# gsd-core dispatch sentinel');
  fc.assert(fc.property(fc.array(line, { maxLength: 4 }), fc.constantFrom('\n', '\r\n'), fc.boolean(), (lines, eol, trailing) => {
    const planted = lines.join(eol) + (trailing && lines.length ? eol : '');
    fs.writeFileSync(file, planted);
    writeEscalation(dir, 'gsd-executor', 'opus');
    const once = fs.readFileSync(file, 'utf8');
    writeEscalation(dir, 'gsd-executor', 'opus');
    const want = planted + ignoreAdditions(planted, { marker, rules });
    return once === want && fs.readFileSync(file, 'utf8') === once;
  }));
});

describe('escalationRoot', () => {
  const { escalationRoot } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const { resolveSentinelRoot } = require('../hooks/lib/isolation-sentinel.js');
  const { createFixture } = require('./fixtures/index.cjs');
  let project;
  before(() => { project = createFixture({ prefix: 'gsd-esc-root-', planning: true, git: true, projectDoc: false }); });
  after(() => cleanup(project));
  test('property: a directory at any depth inside a project resolves to the root resolveSentinelRoot gives the hook', () => {
    const root = escalationRoot(project);
    fc.assert(fc.property(fc.array(fc.constantFrom('a', 'b', 'c.d'), { maxLength: 3 }), (segs) => {
      const dir = path.join(project, ...segs);
      fs.mkdirSync(dir, { recursive: true });
      return escalationRoot(dir) === root && resolveSentinelRoot(dir) === root;
    }));
  });
});

test('property: the CLI pin accept regex is exactly "alphanumeric first, then MODEL_ID_CHARSET_BODY" from the owner', () => {
  const { MODEL_ID_CHARSET_BODY } = require('../gsd-core/bin/lib/model-catalog.cjs');
  const { MODEL_ID_CHARSET_RE } = require('../gsd-core/bin/gsd-tools.cjs');
  const body = new RegExp(`^[${MODEL_ID_CHARSET_BODY}]*$`);
  fc.assert(fc.property(fc.string({ unit: 'binary-ascii', maxLength: 12 }), (id) =>
    MODEL_ID_CHARSET_RE.test(id) === (/^[A-Za-z0-9]/.test(id) && body.test(id))));
});

test('readGuardMode: an unusable config is one stderr diagnostic, an absent one none (#5328)', (t) => {
  const { readGuardMode } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const unusable = require('../gsd-core/bin/lib/unusable-input.cjs');
  unusable._resetUnusableInputWarningsForTests();
  const root = createTempDir('gsd-esc-mode-');
  t.after(() => cleanup(root));
  assert.deepEqual(readGuardMode(root), { skip: true });
  assert.equal(unusable._unusableInputEmissionCountForTests(), 0, 'absent is silent');
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), '{not json');
  assert.deepEqual(readGuardMode(root), { skip: true });
  assert.deepEqual(readGuardMode(root), { skip: true });
  assert.equal(unusable._unusableInputEmissionCountForTests(), 1);
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), '[]');
  assert.deepEqual(readGuardMode(root), { skip: true }, 'a root that is not an object');
});

test('readEscalation: an unusable record is one stderr diagnostic, an absent or expired one none (#5328)', (t) => {
  const { readEscalation, escalationFile, MAX_READ_BYTES } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const unusable = require('../gsd-core/bin/lib/unusable-input.cjs');
  const root = createTempDir('gsd-esc-record-');
  t.after(() => cleanup(root));
  const file = escalationFile(root, 'gsd-executor');
  const expired = { model: 'opus', written_at: 0 };
  const text = (body) => () => fs.writeFileSync(file, body);
  // a valid record padded to N bytes: only the size cap can reject the one past the limit
  const padded = (bytes) => JSON.stringify(expired).padEnd(bytes);
  const bad = ['{not json', 'null', '{}', '{"model":1,"written_at":0}', '{"model":"opus","written_at":"0"}',
    '{"model":"opus","written_at":0,"session":1}', padded(MAX_READ_BYTES + 1)];
  for (const [label, plant, want, warnings] of [
    ['absent is silent', () => fs.mkdirSync(path.dirname(file)), null, 0],
    ['expired is silent', text(JSON.stringify(expired)), expired, 0],
    ['a record one byte under the cap reads', text(padded(MAX_READ_BYTES - 1)), expired, 0],
    ['a record at the cap reads', text(padded(MAX_READ_BYTES)), expired, 0],
    ...bad.map((body) => [body.slice(0, 60), text(body), null, 1]),
    ['a directory at the record path', () => { cleanup(file); fs.mkdirSync(file); }, null, 1],
  ]) {
    plant();
    unusable._resetUnusableInputWarningsForTests();
    assert.deepEqual([readEscalation(root, 'gsd-executor'), unusable._unusableInputEmissionCountForTests()], [want, warnings], label);
  }
  fs.writeFileSync(escalationFile(root, 'gsd-debugger'), JSON.stringify(expired));
  assert.equal(readEscalation(root, 'gsd-debugger'), null, 'an unguarded agent type has no record');
});

test('guardApplies: false when the guard is off, the root config is unreadable, or the runtime has no native tier aliases; true for warn and deny on claude', (t) => {
  const { guardApplies } = require('../gsd-core/bin/lib/model-escalation.cjs');
  setEnvForTest(t, { GSD_RUNTIME: undefined });
  const root = createTempDir('gsd-esc-applies-');
  t.after(() => cleanup(root));
  const config = path.join(root, '.planning', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const at = (text) => { fs.writeFileSync(config, text); return guardApplies(root); };
  const rows = [
    [JSON.stringify({ runtime: 'claude' }), true],
    [JSON.stringify({ runtime: 'claude', hooks: { agent_model_guard: 'deny' } }), true],
    [JSON.stringify({ runtime: 'claude', hooks: { agent_model_guard: false } }), false],
    [JSON.stringify({ runtime: 'codex' }), false],
    ['{not json', false],
  ];
  for (const [text, want] of rows) {
    assert.equal(at(text), want, `guardApplies(${text})`);
  }
});

test('property: readGuardMode gives skip for an absent, unparseable or over-cap root config, else hooks.agent_model_guard', (t) => {
  const { readGuardMode } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const { CONFIG_MAX_BYTES } = require('../gsd-core/bin/lib/config-file-read.cjs');
  const root = createTempDir('gsd-esc-mode-');
  const config = path.join(root, '.planning', 'config.json');
  t.after(() => cleanup(root));
  fs.mkdirSync(path.dirname(config), { recursive: true });
  assert.deepEqual(readGuardMode(root), { skip: true }, 'an absent config skips');
  fc.assert(fc.property(fc.constantFrom('warn', 'deny', false, true, 'off', undefined), fc.constantFrom(0, CONFIG_MAX_BYTES - 1, CONFIG_MAX_BYTES, CONFIG_MAX_BYTES + 1), (mode, size) => {
    const body = JSON.stringify({ hooks: { agent_model_guard: mode } });
    fs.writeFileSync(config, size ? body + ' '.repeat(Math.max(0, size - body.length)) : body);
    const got = readGuardMode(root);
    return size > CONFIG_MAX_BYTES ? got.skip === true : got.skip === undefined && got.mode === mode;
  }));
  fs.writeFileSync(config, '{not json');
  assert.equal(readGuardMode(root).skip, true, 'unparseable skips');
});

test('readGuardMode reads the config file that rootConfigPathFrom names', (t) => {
  const { readGuardMode } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const root = createTempDir('gsd-esc-owner-');
  t.after(() => cleanup(root));
  const named = path.join(root, 'named.json');
  fs.writeFileSync(named, JSON.stringify({ hooks: { agent_model_guard: 'deny' } }));
  const owner = t.mock.method(require('../gsd-core/bin/lib/planning-workspace.cjs'), 'rootConfigPathFrom', () => named);
  assert.deepEqual(readGuardMode(root), { mode: 'deny' });
  owner.mock.restore();
  assert.deepEqual(readGuardMode(root), { skip: true }, 'the owner names .planning/config.json, which is absent');
});

test('modelFamily bounds its suffix and digit-run quantifiers (ADR-3212 section 5): a longer one is its own id', () => {
  const { modelFamily } = require('../gsd-core/bin/lib/model-escalation.cjs');
  assert.equal(modelFamily('sonnet[' + 'x'.repeat(199) + ']'), 'sonnet');
  assert.equal(modelFamily('sonnet[' + 'x'.repeat(200) + ']'), 'sonnet');
  assert.equal(modelFamily('sonnet[' + 'x'.repeat(201) + ']'), 'sonnet[' + 'x'.repeat(201) + ']');
  assert.equal(modelFamily('claude-' + '1-'.repeat(7) + 'sonnet'), 'sonnet');
  assert.equal(modelFamily('claude-' + '1-'.repeat(8) + 'sonnet'), 'sonnet');
  assert.equal(modelFamily('claude-' + '1-'.repeat(9) + 'sonnet'), 'claude-' + '1-'.repeat(9) + 'sonnet');
  assert.equal(modelFamily('claude-' + '1'.repeat(5) + '-sonnet'), 'sonnet');
  assert.equal(modelFamily('claude-' + '1'.repeat(6) + '-sonnet'), 'sonnet');
  assert.equal(modelFamily('claude-' + '1'.repeat(7) + '-sonnet'), 'claude-' + '1'.repeat(7) + '-sonnet');
  assert.equal(modelFamily('claude-opus-evil'), 'claude-opus-evil', 'a tier name followed by letters is no tier');
});

test('modelFamily escapes catalog tier names', (t) => {
  const { CLAUDE_AGENT_ALIASES } = require('../gsd-core/bin/lib/model-catalog.cjs');
  const mod = require.resolve('../gsd-core/bin/lib/model-escalation.cjs');
  t.after(() => {
    CLAUDE_AGENT_ALIASES.delete('o.us');
    delete require.cache[mod];
  });
  CLAUDE_AGENT_ALIASES.add('o.us');
  delete require.cache[mod];
  const { modelFamily } = require(mod);
  assert.equal(modelFamily('claude-o.us-1'), 'o.us', 'the tier name matches literally');
  assert.equal(modelFamily('claude-oxus-1'), 'claude-oxus-1', 'a . in a tier name is not a wildcard');
});

test('escalationRoot degrades to the raw cwd on a resolution error', (t) => {
  const mock = t.mock.method(require('../gsd-core/bin/lib/project-context.cjs'), 'guardRecordRoot', () => { throw new Error('git unavailable'); });
  const { escalationRoot } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const root = createTempDir('gsd-esc-degrade-');
  t.after(() => cleanup(root));
  fs.mkdirSync(path.join(root, '.planning'));
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  assert.equal(escalationRoot(sub), sub, 'escalationRoot degrades to the cwd');
  assert.ok(mock.mock.callCount() > 0, 'the degrade branch ran');
  mock.mock.restore();
  assert.notEqual(escalationRoot(sub), sub, 'positive control: without the error the project root wins');
});

test('modelFamily agrees with the catalog: each alias maps to its tier id and each tier id back to its alias', () => {
  const { modelFamily } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const { MODEL_ALIAS_MAP, CLAUDE_AGENT_ALIASES } = require('../gsd-core/bin/lib/model-catalog.cjs');
  const ids = Object.entries(MODEL_ALIAS_MAP).filter(([, id]) => typeof id === 'string');
  assert.ok(ids.length > 0, 'positive control: the catalog names tier ids');
  for (const [alias, id] of ids) assert.equal(modelFamily(id), alias, id);
  for (const alias of CLAUDE_AGENT_ALIASES) assert.equal(modelFamily(alias), alias, alias);
  const { CLAUDE_POLICY_ID_TO_ALIAS } = require('../gsd-core/bin/lib/model-resolver.cjs');
  for (const [id, alias] of Object.entries(CLAUDE_POLICY_ID_TO_ALIAS)) assert.equal(modelFamily(id), alias, id);
});

test('property: two inputs give the same guard warning only when their printable parts are the same', () => {
  const { formatNotWritten, formatNotRecorded } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const { printablePath } = require('../gsd-core/bin/lib/config-file-read.cjs');
  const { sanitizeModelForMessage } = require('../gsd-core/bin/lib/model-catalog.cjs');
  const text = fc.string({ unit: 'binary', maxLength: 200 });
  fc.assert(fc.property(text, text, text, (a, b, c) => {
    const samePath = printablePath(b) === printablePath(c);
    assert.equal(formatNotRecorded(b) === formatNotRecorded(c), samePath);
    assert.equal(formatNotRecorded(a, b) === formatNotRecorded(a, c), samePath);
    assert.equal(formatNotWritten(b, a) === formatNotWritten(c, a), samePath);
    assert.equal(formatNotWritten(a, b) === formatNotWritten(a, c), sanitizeModelForMessage(b) === sanitizeModelForMessage(c));
  }));
});

test('property: both guard warnings print one line whatever the workstream name, reason or model holds', () => {
  const { formatNotWritten, formatNotRecorded } = require('../gsd-core/bin/lib/model-escalation.cjs');
  const broken = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;
  // the class's boundary characters: line separators, NEL, bidi override, zero-width space, NUL, a lone surrogate
  const boundary = ['\u2028', '\u2029', '\u0085', '\u202e', '\u200b', '\0', '\ud800'];
  const text = fc.oneof(fc.string({ unit: 'binary', maxLength: 200 }), fc.array(fc.constantFrom(...boundary, 'a'), { maxLength: 40 }).map((cs) => cs.join('')));
  fc.assert(fc.property(text, text, (a, b) => {
    return [formatNotRecorded(a), formatNotRecorded(a, b), formatNotWritten(a, b)].every((line) => !broken.test(line));
  }), { examples: boundary.map((c) => [`a${c}b`, `a${c}b`]) });
});

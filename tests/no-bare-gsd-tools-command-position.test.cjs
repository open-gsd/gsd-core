// allow-test-rule: source-text-is-the-product (#2751)
'use strict';

// Regression guard for #2751: a shipped text must not instruct an agent to run
// the bare name `gsd-tools`. That name fails with "command not found" on an
// install with no `gsd-tools` on PATH. An install writes the launcher path only
// for the launcher names, so the instruction must say `gsd_run` (#7875).
//
// A sentence that means the program or the layer stays: "the gsd-tools binary",
// "`gsd-tools` itself is broken", a heading such as "Using gsd-tools". The guard
// reads the whole file, so a command that breaks over a line is found too.
//
// Source-text guard: the deployed contract IS the markdown text the runtime
// loads.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
// #3809 added references/, #4995 added skills/ (what the plugin ships), #7875
// added commands/gsd/ (the source of the installed commands) and capabilities/
// (their docs and fragments).
const SCAN_DIRS = [
  'agents',
  path.join('commands', 'gsd'),
  path.join('gsd-core', 'workflows'),
  path.join('gsd-core', 'references'),
  'skills',
  'capabilities',
];

// The verb set comes from the router and the capability registry, so a new verb
// is covered when it lands. These families have their own arm in the router.
const FAMILY_DISPATCHED_VERBS = ['query', 'intel', 'verify', 'graphify'];
function readVerbs() {
  const { HOST_COMMAND_ROUTERS } = require(path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs'));
  const { commandFamilies } = require(path.join(ROOT, 'gsd-core', 'bin', 'lib', 'capability-registry.cjs'));
  const verbs = new Set([...FAMILY_DISPATCHED_VERBS, ...Object.keys(HOST_COMMAND_ROUTERS), ...Object.keys(commandFamilies)]);
  // Longest first, so `verify-summary` wins over `verify`.
  return [...verbs].sort((a, b) => b.length - a.length);
}

const VERBS = readVerbs();

const BARE_FORMS = [
  // The name and a verb, in any text.
  new RegExp(String.raw`(?<![./\w-])gsd-tools\s+(?:${VERBS.join('|')})(?![\w-])`, 'g'),
  // A code span that starts with the name, unless the next word says it is the program.
  /(?<!`)`gsd-tools(?![./\w-])(?!` (?:binary|itself)\b)/g,
  // The name offered as the other command.
  /\bor (?:legacy )?gsd-tools(?![./\w-])/g,
];

/** `[{ line, text }]` for each bare command in `content`. */
function bareCommands(content) {
  const lines = content.split(/\r?\n/);
  const whole = lines.join('\n');
  const found = new Set(BARE_FORMS.flatMap((form) =>
    [...whole.matchAll(form)].map((match) => whole.slice(0, match.index).split('\n').length)));
  return [...found].sort((a, b) => a - b).map((line) => ({ line, text: lines[line - 1].trim() }));
}

function collectMdFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return collectMdFiles(full);
    return entry.isFile() && entry.name.endsWith('.md') ? [full] : [];
  });
}

describe('no shipped text runs the bare name gsd-tools (#2751, #4995, #7875)', () => {
  test('the verb set holds router verbs and capability verbs', () => {
    assert.ok(VERBS.length > 40, `derived ${VERBS.length} verbs`);
    for (const verb of ['verify-summary', 'verify', 'query', 'intel', 'smart-entry', 'commit', 'check', 'claude-orchestration']) {
      assert.ok(VERBS.includes(verb), `expected verb '${verb}'`);
    }
  });

  test('control: each form of a bare command is seen', () => {
    for (const text of [
      'Use `gsd-tools query` to validate:',
      'Resolve the model through `gsd-tools`, then',
      'the schema-backed `gsd-tools\nquick-tasks-append` helper',
      '```bash\ngsd-tools claude-orchestration resolve-wave-dispatch \\\n```',
      'use gsd_run query (or legacy gsd-tools) state mutations',
      'via `gsd-tools smart-entry`',
    ]) assert.equal(bareCommands(text).length, 1, text);
  });

  test('control: the program or the layer can be named', () => {
    for (const text of [
      'the shipped `gsd-tools` binary',
      '**`gsd-tools` itself is broken**',
      '## Using gsd-tools',
      'the gsd-tools layer may need a rebuild',
      'command -v gsd-tools >/dev/null 2>&1',
      'node "$HOME/gsd-core/bin/gsd-tools.cjs" query x',
    ]) assert.deepEqual(bareCommands(text), [], text);
  });

  test('no bare command survives', () => {
    const offenders = SCAN_DIRS.flatMap((dir) => collectMdFiles(path.join(ROOT, dir)))
      .flatMap((file) => bareCommands(fs.readFileSync(file, 'utf8'))
        .map(({ line, text }) => `${path.relative(ROOT, file).split(path.sep).join('/')}:${line} ${text}`));
    assert.deepEqual(offenders, [], 'write `gsd_run` in place of the bare name');
  });
});

'use strict';

// #7878 (#7696, #3025): sync-skills reads its flags through the run verbs and syncs through one verb.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, createCanonicalTempDir, cleanup } = require('./helpers.cjs');
const { skipIfNoShell } = require('./helpers/bash-probe.cjs');

/** A home folder that is no project, with one installed skill. */
function home(t) {
  // The canonical path: the temporary folder of macOS is a link.
  const dir = createCanonicalTempDir('gsd-7878-sync-');
  t.after(() => cleanup(dir));
  h.write(dir, '.claude/skills/gsd-x/SKILL.md', 'x\n');
  return dir;
}
function filesUnder(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const next = path.posix.join(rel, entry.name);
    if (next === '.gsd') return [];
    return entry.isDirectory() ? [`${next}/`, ...filesUnder(dir, next)] : [`${next}=${fs.readFileSync(path.join(dir, next), 'utf-8')}`];
  }).sort();
}
function sync(dir, text) {
  const started = h.cli(dir, ['run', 'start', 'sync-skills', '--stdin'], { input: `${text}\n` });
  if (started.exitCode !== 0) return started;
  return h.cli(dir, ['skills-sync', '--run', started.json.run]);
}

describe('#7878: skills-sync', () => {
  test('one runtime to itself is up to date in each mode, outside a project, and changes nothing (row 27)', (t) => {
    const dir = home(t);
    const before = filesUnder(dir);
    for (const mode of ['', ' --apply', ' --dry-run']) {
      const result = sync(dir, `--from claude --to claude${mode}`);
      assert.equal(result.exitCode, 0, result.text);
      assert.ok(result.stdout.includes('All destinations are up to date. No changes needed.'), result.stdout);
    }
    assert.deepEqual(filesUnder(dir), before);
  });

  test('another runtime, all runtimes and two ids with one root are refused with the text of #3025 (row 28)', (t) => {
    const dir = home(t);
    const before = filesUnder(dir);
    for (const [from, to, dest] of [['claude', 'codex', 'codex'], ['claude', 'all', 'antigravity'], ['codex', 'grok', 'grok']]) {
      const result = sync(dir, `--from ${from} --to ${to} --apply`);
      const output = `${result.json?.message ?? ''}\n${result.stderr}`;
      assert.equal(result.exitCode, 1, `${to}: ${output}`);
      for (const words of [`cross-runtime skill sync is not supported (--from ${from} --to ${dest})`,
        'npx -y @opengsd/gsd-core@latest --global --<runtime>', 'grok has no dedicated installer flag', 'sync only supports identity sync']) {
        assert.ok(output.replaceAll('\\n', '\n').includes(words), `${words}: ${output}`);
      }
    }
    assert.deepEqual(filesUnder(dir), before);
  });

  // #3024: each supported runtime has a skills root; vscode has none.
  test('each runtime of the registry but vscode, and grok, syncs to itself (row 27)', (t) => {
    const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');
    const { LEGACY_NON_REGISTRY_RUNTIME_IDS } = require('../gsd-core/bin/lib/runtime-homes.cjs');
    const ids = Object.keys(runtimes).filter((id) => id !== 'vscode').concat([...LEGACY_NON_REGISTRY_RUNTIME_IDS]);
    const dir = home(t);
    for (const id of ids) {
      fs.mkdirSync(h.ok(dir, ['query', 'skills-root', id, '--raw']).text, { recursive: true });
      const result = sync(dir, `--from ${id} --to ${id}`);
      assert.equal(result.exitCode, 0, `${id}: ${result.text}`);
    }
  });

  test('a runtime without a skills folder is named, and is not called up to date (row 29)', (t) => {
    const dir = createTempDir('gsd-7878-sync-empty-');
    t.after(() => cleanup(dir));
    const result = sync(dir, '--from claude --to claude');
    assert.equal(result.exitCode, 1, result.text);
    assert.ok(result.stderr.includes('source skills root not found: '), result.stderr);
    assert.ok(result.stderr.includes("Is GSD installed globally for the 'claude' runtime?"), result.stderr);
    assert.ok(result.stderr.includes('npx -y @opengsd/gsd-core@latest --global --claude'), result.stderr);
    assert.ok(!result.stdout.includes('up to date'), result.stdout);
  });

  test('a bad id, a missing value, both modes and a runtime without a root are refused (row 29)', (t) => {
    const dir = home(t);
    for (const text of [
      '--from Claude --to claude', '--from claude --to ../x', '--from claude', '--to claude',
      '--from claude --to claude --dry-run --apply', '--from vscode --to vscode', '--from nobody --to nobody',
    ]) assert.notEqual(sync(dir, text).exitCode, 0, text);
  });

  // zsh is the default shell of macOS, so the blocks run there also.
  for (const [shell, skip] of h.SHELLS) {
    test(`the shipped blocks start the run and sync with the run id only in ${shell} (rows 27 and 29)`, { skip }, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const dir = home(t);
      const source = h.block('sync-skills.md', ['run start sync-skills'], { random: 'q7x2', arguments: '--from claude --to claude' });
      const started = h.shell(source, dir, { interpreter: shell });
      assert.equal(started.exitCode, 0, started.stderr);
      const { run } = JSON.parse(started.stdout);
      const done = h.shell(h.block('sync-skills.md', ['skills-sync'], { run }), dir, { interpreter: shell });
      assert.equal(done.exitCode, 0, done.stderr);
      assert.ok(done.stdout.includes('All destinations are up to date. No changes needed.'), done.stdout);
    });
  }
});

'use strict';

/**
 * #7875, ADR-7874 D7 point 1: `gsd_run` is one plain command. No shipped text defines a launcher
 * function or points at the text that did. The shipped readers judge each text.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { shippedFiles, markdownFiles, fencedBlocks, shellFences, readFence } = require('../scripts/lib/shipped-markdown.cjs');
const { namedIn } = require('../scripts/installed-refs.cjs');

const ROOT = path.resolve(__dirname, '..');
const LAUNCHERS = ['gsd_run', 'gsd_exec'];
const DELETED = new Set(['gsd-run-resolver.md', '_runtime-launcher.snippet.sh']);

const corpus = [...shippedFiles(ROOT), ...markdownFiles(ROOT, 'pi'), ...markdownFiles(ROOT, 'capabilities')]
  .map((file) => ({ file, text: fs.readFileSync(path.join(ROOT, file), 'utf8') }));

// An untagged fence can hold shell text too.
const shellBlocks = (text) => [...shellFences(text), ...fencedBlocks(text).filter((fence) => fence.language === '')];

const defines = (text) => shellBlocks(text)
  .flatMap((fence) => [...readFence(fence).definitions])
  .filter((name) => LAUNCHERS.includes(name));

const pointsAtDeleted = (text) => namedIn(text).filter(({ raw }) => DELETED.has(path.posix.basename(raw)));

describe('the shipped texts call a launcher and do not define it', () => {
  test('control: the readers see a definition and a pointer', () => {
    assert.deepEqual(defines('```bash\ngsd_run() { node "$X" "$@"; }\n```\n'), ['gsd_run']);
    assert.equal(pointsAtDeleted('@~/.claude/gsd-core/references/gsd-run-resolver.md\n').length, 1);
    assert.ok(corpus.length > 500);
  });

  test('no shell block of a shipped text defines a launcher function', () => {
    assert.deepEqual(corpus.filter(({ text }) => defines(text).length).map(({ file }) => file), []);
  });

  test('no shipped text points at the deleted resolver', () => {
    assert.deepEqual(corpus.filter(({ text }) => pointsAtDeleted(text).length).map(({ file }) => file), []);
  });
});

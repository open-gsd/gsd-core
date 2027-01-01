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

const DEFINED_ELSEWHERE = /already defined|defined above|\bpreamble\b|\bbootstrap\b.{0,40}\bshell\b|reuse the same block|\bfrom the block above\b|(?<!not )\bis defined\b/i;
const saysDefined = (text) => text.split('\n')
  .filter((line) => /gsd_(?:run|exec)/.test(line) && DEFINED_ELSEWHERE.test(line));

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

  // #7830: no block defines the launcher, so a text must not say that one did.
  test('no shipped text says that another block defines gsd_run', () => {
    assert.equal(saysDefined('# same shell as the block above: gsd_run is already defined by its preamble').length, 1);
    assert.equal(saysDefined('in the same bash call as the section 0 preamble so `gsd_run` is defined.').length, 1);
    assert.equal(saysDefined('(This bootstrap runs once per fresh shell; later `gsd_run` calls reuse the same block.)').length, 1);
    assert.equal(saysDefined('echo "ERROR: gsd_run is not defined here" >&2').length, 0);
    assert.deepEqual(corpus.filter(({ text }) => saysDefined(text).length).map(({ file }) => file), []);
  });
});

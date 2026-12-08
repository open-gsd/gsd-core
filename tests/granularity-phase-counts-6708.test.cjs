// allow-test-rule: source-text-is-the-product the prompt and reference .md files are the runtime instructions (#6708)
'use strict';

// #6708: the granularity question the user answers, its auto-mode twin, the roadmap template and the depth-select
// gate-prompt pattern quoted the pre-#163 phase counts (3-5 / 5-8 / 8-12) while the roadmapper applies its own table.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

/** The roadmapper's Granularity Calibration rows: { coarse: '2-4', standard: '4-6', fine: '6-10' }. */
function roadmapperRanges() {
  const text = read('agents', 'gsd-roadmapper.md');
  const out = {};
  for (const m of text.matchAll(/^\| (Coarse|Standard|Fine) \| (\d+-\d+) \|/gm)) out[m[1].toLowerCase()] = m[2];
  return out;
}

const SURFACES = {
  'new-project.md': read('gsd-core', 'workflows', 'new-project.md'),
  'auto-mode-config.md': read('gsd-core', 'workflows', 'new-project', 'steps', 'auto-mode-config.md'),
  'roadmap.md template': read('gsd-core', 'templates', 'roadmap.md'),
  'gate-prompts.md': read('gsd-core', 'references', 'gate-prompts.md'),
};
const LABEL = { coarse: 'coarse', quick: 'coarse', standard: 'standard', fine: 'fine', comprehensive: 'fine' };

/** Every `<label> ... N-M phases` and `label: N-M` pairing a surface states, as [roadmapperLabel, 'N-M']. */
function statedRanges(text) {
  const out = [];
  for (const m of text.matchAll(/\b(Coarse|Quick|Standard|Fine|Comprehensive)\b[^\n]{0,80}?\((?:[^)\n]*?\s)?(\d+-\d+) phases/g)) out.push([LABEL[m[1].toLowerCase()], m[2]]);
  for (const m of text.matchAll(/\b(coarse|standard|fine): (\d+-\d+)/g)) out.push([LABEL[m[1]], m[2]]);
  return out;
}

describe('#6708 the granularity surfaces quote the roadmapper table', () => {
  test('table parse: three rows, each a lower-than-upper range', () => {
    const r = roadmapperRanges();
    assert.deepEqual(Object.keys(r).sort(), ['coarse', 'fine', 'standard']);
    for (const range of Object.values(r)) {
      const [lo, hi] = range.split('-').map(Number);
      assert.ok(lo < hi, range);
    }
  });

  for (const [name, text] of Object.entries(SURFACES)) {
    test(`${name} pairs each granularity label with the roadmapper's range for it`, () => {
      const r = roadmapperRanges();
      const stated = statedRanges(text);
      assert.deepEqual([...new Set(stated.map(([label]) => label))].sort(), ['coarse', 'fine', 'standard'], `${name} must state all three labels`);
      for (const [label, range] of stated) assert.equal(range, r[label], `${name}: ${label}`);
      for (const m of text.matchAll(/(\d+-\d+) phases/g)) assert.ok(Object.values(r).includes(m[1]), `${name}: ${m[1]} phases is not a roadmapper range`);
    });
  }

  test('every English and localized docs page that names the granularity counts agrees with the roadmapper, label by label', () => {
    const r = roadmapperRanges();
    const DASH = '[-–〜~]';
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    let checked = 0;
    for (const file of walk(path.join(ROOT, 'docs')).filter((f) => /(CONFIGURATION|FEATURES)\.md$/.test(f))) {
      const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      for (const line of text.split(/\r?\n/)) {
        if (!(line.includes('`coarse`') && line.includes('`standard`') && line.includes('`fine`'))) continue;
        for (const label of ['coarse', 'standard', 'fine']) {
          const m = new RegExp(`\`${label}\`[^\\d\`]{0,4}(\\d+)\\s*${DASH}\\s*(\\d+)`).exec(line);
          if (!m) continue;
          checked += 1;
          assert.equal(`${m[1]}-${m[2]}`, r[label], `${path.relative(ROOT, file)}: ${label}`);
        }
      }
    }
    assert.ok(checked >= 18, `expected the English and localized docs to be checked, saw ${checked}`);
  });

  test('control: the plans-per-phase halves of the question stay as they were', () => {
    for (const name of ['new-project.md', 'auto-mode-config.md']) {
      assert.ok(SURFACES[name].includes('1-3 plans each'), name);
      assert.ok(SURFACES[name].includes('3-5 plans each'), name);
      assert.ok(SURFACES[name].includes('5-10 plans each'), name);
    }
  });
});

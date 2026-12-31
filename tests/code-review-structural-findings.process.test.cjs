'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

/**
 * #7422 — a finding cannot end the structural findings block.
 *
 * `spawn_reviewer` in code-review.md embeds the fallow report between `<structural_findings>` tags.
 * The paths and quoted source in it come from the reviewed repository. These rows run the shipped
 * block in a real shell, because what is under test is what `sed` and that shell do with its text.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup } = require('./helpers.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { skipUnless, skipIfNoShell } = require('./helpers/bash-probe.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { span } = require('./helpers/doc-bash-span.cjs');
const { normalizeFallowReport } = require('../gsd-core/bin/lib/fallow-runner.cjs');

const ROOT = path.join(__dirname, '..');
const OPEN = '<structural_findings>\n';
const CLOSE = '\n</structural_findings>';
const TAG = '</structural_findings>';
// Every spelling a reader could take for the closing tag. `\s` holds U+00A0 but not U+200B.
const CLOSING = /<[\s\u200B]*\/[\s\u200B]*structural_findings/gi;
const WARNING = /Warning: skipping structural findings embed \(the report could not be escaped\)/;

const posix = (p) => p.split(path.sep).join('/');

function shippedBlock() {
  const lines = span(
    'gsd-core/workflows/code-review.md',
    'Build structural findings block for agent:',
    'Gather the capability review rules',
  );
  const from = lines.indexOf('```bash');
  const to = lines.lastIndexOf('```');
  assert.ok(from !== -1 && to > from, 'the step carries one bash fence for the block');
  return lines.slice(from + 1, to).join('\n');
}

/**
 * Run the shipped block over `raw` (the report's bytes, or null for no report). With `normalizer`
 * false the library directory beside `gsd_run` holds a normalizer that throws
 * on load, so the block takes its raw-report fallback. With `failingSed` a stand-in `sed` that
 * exits 1 comes first on PATH; the block calls `sed` for the escape only. With `halved` each doubled
 * backslash of the block arrives as one, as in Git Bash when a native Windows process starts it.
 */
function runBlock(t, shell, raw, { normalizer = true, failingSed = false, halved = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7422-'));
  t.after(() => cleanup(dir));
  const reportPath = path.join(dir, 'FALLOW.json');
  if (raw !== null) fs.writeFileSync(reportPath, raw);
  // The block loads the normalizer from beside `gsd_run` (#7875).
  let bin = path.join(ROOT, 'gsd-core', 'bin');
  if (!normalizer) {
    bin = path.join(dir, 'gsd-core', 'bin');
    fs.mkdirSync(path.join(bin, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'gsd-core', 'bin', 'gsd_run'), path.join(bin, 'gsd_run'));
    fs.chmodSync(path.join(bin, 'gsd_run'), 0o755);
    fs.writeFileSync(path.join(bin, 'lib', 'fallow-runner.cjs'), "throw new Error('cannot load');\n");
  }
  const env = isolatedEnv({
    home: dir,
    override: {
      GSD_WS: '',
      PHASE_DIR: posix(dir),
      FALLOW_JSON_PATH: raw === null ? '' : posix(reportPath),
      // A UTF-8 locale, where BSD sed refuses a byte that is not UTF-8.
      LC_ALL: 'en_US.UTF-8',
    },
  });
  const preamble = [`PATH="$(cd "${posix(bin)}" && pwd):$PATH"`];
  const sedRan = path.join(dir, 'bin', 'sed-ran');
  if (failingSed) {
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'sed'), '#!/bin/sh\n: > "${0%/*}/sed-ran"\nexit 1\n');
    fs.chmodSync(path.join(dir, 'bin', 'sed'), 0o755);
    // Set inside the shell: `pwd` spells the directory the way that shell's PATH needs, Git Bash included.
    preamble.push(`PATH="$(cd "${posix(path.join(dir, 'bin'))}" && pwd):$PATH"`);
  }
  // The block goes to a file, so that stdout holds only what the block itself printed.
  const blockPath = path.join(dir, 'block.txt');
  const shipped = halved ? shippedBlock().replaceAll('\\\\', '\\') : shippedBlock();
  const script = [...preamble, shipped, `printf '%s' "$STRUCTURAL_FINDINGS_BLOCK" > "${posix(blockPath)}"`, ''].join('\n');
  const r = requireExited(runHook('-c', [script], { interpreter: shell, env, cwd: dir }), 'structural findings block');
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(fs.existsSync(sedRan), failingSed, 'the stand-in sed ran exactly when it was asked for');
  const normalizedPath = path.join(dir, 'FALLOW-normalized.json');
  return {
    block: fs.readFileSync(blockPath, 'utf8'),
    stdout: r.stdout,
    normalized: fs.existsSync(normalizedPath) ? fs.readFileSync(normalizedPath, 'utf8') : null,
  };
}

/** The text between the tags, after checking that the only closing tag is the one that ends the block. */
function embedded(block) {
  assert.ok(block.startsWith(OPEN) && block.endsWith(CLOSE), `not a wrapped block: ${JSON.stringify(block)}`);
  assert.equal((block.match(CLOSING) || []).length, 1, `closing tags in ${JSON.stringify(block)}`);
  return block.slice(OPEN.length, -CLOSE.length);
}

const unused = (file, name = 'x') => ({ path: file, export_name: name, line: 1 });
const reportOf = (...exportsFound) => ({ dead_code: { unused_exports: exportsFound } });

/** Run the real normalizer path and require the embedded JSON to equal the normalized report. */
function assertNormalizedRoundTrip(t, shell, report) {
  const { block, normalized } = runBlock(t, shell, JSON.stringify(report));
  assert.notEqual(normalized, null, 'the normalizer ran');
  assert.deepEqual(JSON.parse(embedded(block)), normalizeFallowReport(report));
}

for (const shell of ['bash', 'zsh']) {
  describe(`structural findings block, run in real ${shell} because sed and the shell decide what is embedded (#7422)`, { skip: skipUnless('bash') }, () => {
    const shellTest = (title, body) => test(title, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      body(t);
    });

    shellTest('a closing tag in a finding path does not end the normalized block', (t) => {
      assertNormalizedRoundTrip(t, shell, reportOf(unused(`a${TAG}b`)));
    });

    shellTest('a closing tag in quoted source does not end the raw-report fallback block', (t) => {
      const report = { duplication: { clone_groups: [{ instances: [{ file: 'a.js', fragment: `const s = '${TAG}';` }] }] } };
      const { block, normalized } = runBlock(t, shell, JSON.stringify(report), { normalizer: false });
      assert.equal(normalized, null, 'the raw report is what is embedded');
      assert.deepEqual(JSON.parse(embedded(block)), report);
    });

    shellTest('every closing tag is escaped, twice on one line and across two findings', (t) => {
      assertNormalizedRoundTrip(t, shell, reportOf(unused(`a${TAG}b${TAG}c`), unused(`d${TAG}`)));
    });

    shellTest('a closing tag in another case or spacing does not end the block', (t) => {
      assertNormalizedRoundTrip(t, shell, reportOf(unused('a</STRUCTURAL_FINDINGS>b'), unused('c< / structural_findings >d')));
    });

    shellTest('a closing tag spaced with characters outside ASCII does not end the block', (t) => {
      assertNormalizedRoundTrip(t, shell, reportOf(
        unused('a<\u00A0/structural_findings>b'),
        unused('c<\u200B/structural_findings>d'),
        unused('e</\u200Bstructural_findings>f'),
      ));
    });

    shellTest('a closing tag does not end the block when Git Bash halves doubled backslashes', (t) => {
      const report = reportOf(unused(`a${TAG}b`));
      const { block } = runBlock(t, shell, JSON.stringify(report), { normalizer: false, halved: true });
      assert.deepEqual(JSON.parse(embedded(block)), report);
    });

    shellTest('a sed that fails is reported and leaves no empty findings block', (t) => {
      const { block, stdout } = runBlock(t, shell, JSON.stringify(reportOf(unused('a.js'))), { failingSed: true });
      assert.equal(block, '');
      assert.match(stdout, WARNING);
    });

    shellTest('a backslash or a quote right before the tag leaves the JSON value the same', (t) => {
      assertNormalizedRoundTrip(t, shell, reportOf(unused(`a\\${TAG}`), unused(`b"${TAG}`)));
    });

    shellTest('a report without the tag is embedded byte for byte', (t) => {
      const report = reportOf(unused('a</div><structural_findings>b'));
      const viaNormalizer = runBlock(t, shell, JSON.stringify(report));
      assert.equal(embedded(viaNormalizer.block), viaNormalizer.normalized);
      const raw = JSON.stringify(report);
      assert.equal(embedded(runBlock(t, shell, raw, { normalizer: false }).block), raw);
    });

    shellTest('a byte that is not UTF-8 beside the tag does not empty the block', (t) => {
      const [head, tail] = JSON.stringify(reportOf(unused(`a@${TAG}b`))).split('@');
      const raw = Buffer.concat([Buffer.from(head), Buffer.from([0xff]), Buffer.from(tail)]);
      const { block } = runBlock(t, shell, raw, { normalizer: false });
      assert.deepEqual(JSON.parse(embedded(block)), JSON.parse(raw.toString('utf8')));
    });

    shellTest('no report leaves the block empty', (t) => {
      assert.equal(runBlock(t, shell, null).block, '');
    });
  });
}

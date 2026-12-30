/**
 * #5992 — own-line comments directly above a preserved bare-`[agents]` scalar survive Codex cleanup and install.
 *
 * `extractCodexUserAgentsScalars` skipped comment records, so cleanup (marker and no-marker branches) and the install
 * splice re-emitted assignment lines only and dropped a comment sitting between two preserved scalars. The rule the
 * extractor now applies: the contiguous run of own-line comments directly above a preserved scalar is returned
 * immediately before it (blank lines do not detach a run and are not emitted); a run above a dropped key (max_depth)
 * goes with that key.
 *
 * Expected strings for the no-comment and same-line-comment rows are the output of the unmodified helper, derived by
 * reasoning: with no own-line comment the comment run is always empty, so the emitted lines are the assignment lines
 * exactly as before.
 */

process.env.GSD_TEST_MODE = '1';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');
const { cleanup } = require('./helpers.cjs');
const {
  extractCodexUserAgentsScalars,
  mergeCodexConfig,
  generateCodexConfigBlock,
  stripGsdFromCodexConfig,
  validateCodexConfigSchema,
} = require('../bin/install.js');

const MARKER = '# GSD Agent Configuration — managed by gsd-core installer';

describe('#5992: own-line comments above preserved [agents] scalars', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5992-')); });
  afterEach(() => cleanup(tmp));

  const block = generateCodexConfigBlock([{ name: 'gsd-executor', description: 'Executes plans' }]);

  function install(lines, eol) {
    const configPath = path.join(tmp, 'config.toml');
    fs.writeFileSync(configPath, lines.join(eol));
    mergeCodexConfig(configPath, block);
    return fs.readFileSync(configPath, 'utf8');
  }

  const WITH_NOTE = ['[agents]', 'max_threads = 3', '# note', 'interrupt_message = "hi"', ''];

  test('row 1: cleanup without a GSD marker keeps the comment between the scalars', () => {
    assert.strictEqual(
      stripGsdFromCodexConfig(WITH_NOTE.join('\n')),
      '[agents]\nmax_threads = 3\n# note\ninterrupt_message = "hi"\n',
    );
  });

  test('row 2: cleanup of an installed (marker) config keeps the comment between the scalars', () => {
    const installed = install(WITH_NOTE, '\n');
    assert.ok(installed.startsWith(MARKER), 'the install produced a marker block');
    assert.strictEqual(
      stripGsdFromCodexConfig(installed),
      '[agents]\nmax_threads = 3\n# note\ninterrupt_message = "hi"\n',
    );
  });

  test('row 3: install puts the comment inside the single managed [agents] block, before max_depth', () => {
    assert.strictEqual(
      install(WITH_NOTE, '\n'),
      `${MARKER}\n\n[agents]\nmax_threads = 3\n# note\ninterrupt_message = "hi"\nmax_depth = 1\n\n`,
    );
  });

  test('row 4: CRLF input keeps every output line CRLF on cleanup and install', () => {
    const cleaned = stripGsdFromCodexConfig(WITH_NOTE.join('\r\n'));
    assert.strictEqual(cleaned, '[agents]\r\nmax_threads = 3\r\n# note\r\ninterrupt_message = "hi"\r\n');
    const installed = install(WITH_NOTE, '\r\n');
    assert.strictEqual(
      installed,
      `${MARKER}\r\n\r\n[agents]\r\nmax_threads = 3\r\n# note\r\ninterrupt_message = "hi"\r\nmax_depth = 1\r\n\r\n`,
    );
    for (const out of [cleaned, installed]) assert.doesNotMatch(out, /(^|[^\r])\n/, 'no LF-only line');
  });

  test('row 5: a comment above max_depth is dropped with its key (no orphan), on cleanup and install', () => {
    const lines = ['[agents]', '# depth note', 'max_depth = 9', 'max_threads = 3', ''];
    assert.deepStrictEqual(extractCodexUserAgentsScalars(lines.join('\n')), ['max_threads = 3']);
    assert.strictEqual(stripGsdFromCodexConfig(lines.join('\n')), '[agents]\nmax_threads = 3\n');
    assert.strictEqual(
      install(lines, '\n'),
      `${MARKER}\n\n[agents]\nmax_threads = 3\nmax_depth = 1\n\n`,
    );
  });

  test('row 6: a same-line comment is unchanged', () => {
    const lines = ['[agents]', 'max_threads = 3 # inline', ''];
    assert.strictEqual(stripGsdFromCodexConfig(lines.join('\n')), '[agents]\nmax_threads = 3 # inline\n');
    assert.strictEqual(
      install(lines, '\n'),
      `${MARKER}\n\n[agents]\nmax_threads = 3 # inline\nmax_depth = 1\n\n`,
    );
  });

  test('row 7: a config with no comments is unchanged', () => {
    const lines = ['[agents]', 'max_threads = 3', 'interrupt_message = "hi"', ''];
    assert.strictEqual(
      stripGsdFromCodexConfig(lines.join('\n')),
      '[agents]\nmax_threads = 3\ninterrupt_message = "hi"\n',
    );
    assert.strictEqual(
      install(lines, '\n'),
      `${MARKER}\n\n[agents]\nmax_threads = 3\ninterrupt_message = "hi"\nmax_depth = 1\n\n`,
    );
  });

  test('blank lines around a comment do not detach it: the comment precedes the next scalar, blanks are not emitted', () => {
    const lines = ['[agents]', 'max_threads = 3', '', '# note', '', 'interrupt_message = "hi"', ''];
    assert.deepStrictEqual(
      extractCodexUserAgentsScalars(lines.join('\n')),
      ['max_threads = 3', '# note', 'interrupt_message = "hi"'],
    );
    assert.strictEqual(
      stripGsdFromCodexConfig(lines.join('\n')),
      '[agents]\nmax_threads = 3\n# note\ninterrupt_message = "hi"\n',
    );
    assert.strictEqual(
      install(lines, '\n'),
      `${MARKER}\n\n[agents]\nmax_threads = 3\n# note\ninterrupt_message = "hi"\nmax_depth = 1\n\n`,
    );
  });

  test('a multi-line comment run stays in order directly above its scalar', () => {
    const lines = ['[agents]', '# one', '# two', 'max_threads = 3', ''];
    assert.deepStrictEqual(extractCodexUserAgentsScalars(lines.join('\n')), ['# one', '# two', 'max_threads = 3']);
  });

  test('a 20-line comment run above one scalar is kept whole, in order', () => {
    const run = Array.from({ length: 20 }, (_, k) => `# c${k}`);
    assert.deepStrictEqual(
      extractCodexUserAgentsScalars(['[agents]', ...run, 'max_threads = 3', ''].join('\n')),
      [...run, 'max_threads = 3'],
    );
  });

  test('a comment above a non-scalar or unknown key is dropped with it', () => {
    const lines = ['[agents]', '# unknown', 'bogus_key = 1', '# kept', 'max_threads = 3', ''];
    assert.deepStrictEqual(extractCodexUserAgentsScalars(lines.join('\n')), ['# kept', 'max_threads = 3']);
  });

  test('row 9: `$&`, `$\'`, `$$`, `$1` in a comment or a scalar value reach disk verbatim, valid and idempotent', () => {
    const cases = [
      ['[agents]', 'max_threads = 3', "# use $' carefully", 'interrupt_message = "hi"', ''],
      ['[agents]', '# cost $& $$ $1 $`', 'max_threads = 3', ''],
      ['[agents]', 'interrupt_message = "pay $& now"', ''],
      ['[agents]', 'interrupt_message = "pay $\' now $` $$ $1"', ''],
    ];
    for (const lines of cases) {
      const installed = install(lines, '\n');
      assert.strictEqual(installed, `${MARKER}\n\n${lines.join('\n')}max_depth = 1\n\n`);
      assert.strictEqual(validateCodexConfigSchema(installed).ok, true);
      const configPath = path.join(tmp, 'config.toml');
      mergeCodexConfig(configPath, block);
      assert.strictEqual(fs.readFileSync(configPath, 'utf8'), installed, 'second install is a no-op');
      assert.strictEqual(stripGsdFromCodexConfig(installed), lines.join('\n'));
    }
  });

  test('row 10: a trailing comment after the last scalar (EOF) survives install once, and install then uninstall', () => {
    const lines = ['[agents]', 'max_threads = 3', '# trailing', ''];
    const installed = install(lines, '\n');
    assert.strictEqual(installed, `# trailing\n\n${MARKER}\n\n[agents]\nmax_threads = 3\nmax_depth = 1\n\n`);
    const configPath = path.join(tmp, 'config.toml');
    mergeCodexConfig(configPath, block);
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), installed, 'second install adds no duplicate');
    assert.strictEqual(stripGsdFromCodexConfig(installed), '# trailing\n\n[agents]\nmax_threads = 3\n');
  });

  test('row 11: a trailing comment before a following table and a comment above [model] inside the body survive install once', () => {
    const before = install(['[agents]', 'max_threads = 3', '# trailing', '', '[model]', 'name = "x"', ''], '\n');
    assert.strictEqual(before, `# trailing\n\n[model]\nname = "x"\n\n${MARKER}\n\n[agents]\nmax_threads = 3\nmax_depth = 1\n\n`);
    assert.strictEqual(stripGsdFromCodexConfig(before), '# trailing\n\n[model]\nname = "x"\n\n[agents]\nmax_threads = 3\n');
    const above = install(['[agents]', 'max_threads = 3', '# about model table', '[model]', 'name = "x"', ''], '\n');
    assert.strictEqual(above.split('# about model table').length, 2, 'the comment appears exactly once');
    assert.strictEqual(above, `# about model table\n[model]\nname = "x"\n\n${MARKER}\n\n[agents]\nmax_threads = 3\nmax_depth = 1\n\n`);
    const configPath = path.join(tmp, 'config.toml');
    mergeCodexConfig(configPath, block);
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), above, 'second install is a no-op (no blank line between the comment and [model])');
  });

  test('row 11b: a bare [agents] at offset 0 followed by a blank line leaves no leading blank line, so a second install is a no-op', () => {
    const installed = install(['[agents]', 'max_threads = 3', '', '# about mcp', '', '[mcp_servers.a]', 'command = "x"', ''], '\n');
    assert.strictEqual(installed, `# about mcp\n\n[mcp_servers.a]\ncommand = "x"\n\n${MARKER}\n\n[agents]\nmax_threads = 3\nmax_depth = 1\n\n`);
    const configPath = path.join(tmp, 'config.toml');
    mergeCodexConfig(configPath, block);
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), installed, 'second install is a no-op');
  });

  test('row 12: a comment directly above a user table below the marker stays directly above that table after install', () => {
    const lines = [MARKER, '', '[agents]', 'max_threads = 3', 'max_depth = 1', '# user mcp note', '[mcp_servers.a]', 'command = "x"', ''];
    const installed = install(lines, '\n');
    assert.ok(installed.includes('# user mcp note\n[mcp_servers.a]\n'), 'comment stays directly above [mcp_servers.a]');
    assert.strictEqual(installed.split('# user mcp note').length, 2, 'the comment appears exactly once');
    assert.ok(installed.indexOf('# user mcp note') > installed.indexOf('[agents]'), 'the comment is not hoisted to the top of the file');
    const configPath = path.join(tmp, 'config.toml');
    mergeCodexConfig(configPath, block);
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), installed, 'second install is a no-op');
  });

  test('row 13: a comment separated from a user table below the marker by a blank line stays with that table, blank kept', () => {
    const lines = [MARKER, '', '[agents]', 'max_depth = 1', '', '# user mcp note', '', '[mcp_servers.a]', 'command = "x"', ''];
    const installed = install(lines, '\n');
    assert.ok(installed.includes('# user mcp note\n\n[mcp_servers.a]\n'), 'comment, its blank line and the table header stay together');
    assert.strictEqual(installed.split('# user mcp note').length, 2, 'the comment appears exactly once');
    assert.ok(installed.indexOf('# user mcp note') > installed.indexOf('[agents]'), 'the comment is not hoisted to the top of the file');
    const configPath = path.join(tmp, 'config.toml');
    mergeCodexConfig(configPath, block);
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), installed, 'second install is a no-op');
  });

  test('row 12 (CRLF): a comment directly above a user table below the marker stays directly above that table, CRLF throughout', () => {
    const lines = [MARKER, '', '[agents]', 'max_threads = 3', 'max_depth = 1', '# user mcp note', '[mcp_servers.a]', 'command = "x"', ''];
    const installed = install(lines, '\r\n');
    assert.ok(installed.includes('# user mcp note\r\n[mcp_servers.a]\r\n'), 'comment stays directly above [mcp_servers.a]');
    assert.doesNotMatch(installed, /(^|[^\r])\n/, 'no LF-only line');
  });

  test('row 14: a file banner above the marker stays first when a top-level key below the marker is hoisted', () => {
    const lines = ['# my codex config', '', '[model]', 'name = "x"', '', MARKER, 'approval_policy = "never"', '', '[agents]', 'max_depth = 1', ''];
    const installed = install(lines, '\n');
    assert.ok(installed.startsWith('# my codex config'), 'the banner stays first');
    assert.ok(installed.indexOf('# my codex config') < installed.indexOf('approval_policy'), 'banner precedes the hoisted key');
    assert.ok(installed.indexOf('approval_policy') < installed.indexOf('[model]'), 'the key is hoisted above [model]');
    const configPath = path.join(tmp, 'config.toml');
    mergeCodexConfig(configPath, block);
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), installed, 'second install is a no-op');
  });

  test('row 15: a comment directly above the first table above the marker stays directly above it when a key is hoisted', () => {
    const lines = ['# about model', '[model]', 'name = "x"', '', MARKER, 'approval_policy = "never"', '', '[agents]', 'max_depth = 1', ''];
    const installed = install(lines, '\n');
    assert.ok(installed.includes('# about model\n[model]\n'), 'comment stays directly above [model]');
    assert.ok(installed.indexOf('approval_policy') < installed.indexOf('# about model'), 'the key is hoisted above the comment');
    const configPath = path.join(tmp, 'config.toml');
    mergeCodexConfig(configPath, block);
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), installed, 'second install is a no-op');
  });

  test('a comment above a multiline-string value is dropped with it', () => {
    const lines = ['[agents]', '# multi', 'interrupt_message = """', 'text', '"""', '# kept', 'max_threads = 3', ''];
    assert.deepStrictEqual(extractCodexUserAgentsScalars(lines.join('\n')), ['# kept', 'max_threads = 3']);
  });

  test('row 8 (property): comments above a preserved scalar (blank lines ignored) precede it; comments above max_depth never survive', () => {
    const KEYS = ['max_threads = 3', 'interrupt_message = "hi"', 'enabled = true', 'max_depth = 9'];
    const item = fc.oneof(
      fc.record({ kind: fc.constant('comment'), n: fc.integer({ min: 1, max: 3 }) }),
      fc.record({ kind: fc.constant('blank') }),
      fc.record({ kind: fc.constant('key'), line: fc.constantFrom(...KEYS) }),
    );
    fc.assert(
      fc.property(fc.array(item, { minLength: 0, maxLength: 5 }), (items) => {
        const input = ['[agents]'];
        const expected = [];
        let run = [];
        let serial = 0;
        for (const it of items) {
          if (it.kind === 'blank') { input.push(''); continue; }
          if (it.kind === 'comment') {
            for (let k = 0; k < it.n; k += 1) {
              const text = `# c${serial}`;
              serial += 1;
              input.push(text);
              run.push(text);
            }
            continue;
          }
          input.push(it.line);
          if (it.line !== 'max_depth = 9') expected.push(...run, it.line);
          run = [];
        }
        input.push('');
        assert.deepStrictEqual(extractCodexUserAgentsScalars(input.join('\n')), expected);
        return true;
      }),
      { seed: 5992, numRuns: 100 },
    );
  });
});

'use strict';

/**
 * lint-workflow-root-resolution.test.cjs (#6047, Phase 5 of #4908, ADR-4908 §6).
 * Matrix rows W1-W3, N8-N11, X3-X4, E1-E3.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fc = require('fast-check');

const checker = require('../scripts/lint-workflow-root-resolution.cjs');

const ROOT = path.resolve(__dirname, '..');
const WF = 'gsd-core/workflows/example.md';

describe('scanText: reported', () => {
  test('W1: show-toplevel assignment', () => {
    const out = checker.scanText('a\nROOT=$(git rev-parse --show-toplevel)\n', WF);
    assert.deepEqual(out.map((v) => [v.file, v.line]), [[WF, 2]]);
  });

  test('W2: git-common-dir', () => {
    assert.equal(checker.scanText('d=$(git rev-parse --git-common-dir 2>/dev/null)', WF).length, 1);
  });

  test('W3: with -C and a redirect', () => {
    assert.equal(checker.scanText('t=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null)', WF).length, 1);
  });

  test('X4: CRLF text keeps exact line numbers', () => {
    const out = checker.scanText('a\r\nb\r\ngit rev-parse --show-toplevel\r\n', WF);
    assert.deepEqual(out.map((v) => v.line), [3]);
  });
});

describe('scanText: an install-root assignment has no exemption', () => {
  test('N9: each retired launcher assignment is reported', () => {
    const text = [
      '_GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"',
      '_gsd_rt="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"',
      '_GSD_RT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"',
    ].join('\n');
    assert.deepEqual(checker.scanText(text, WF).map((v) => v.line), [1, 2, 3]);
  });
});

describe('scanText: not reported', () => {
  test('N8: comment lines in shell code, indented or not', () => {
    const text = '# git rev-parse --show-toplevel\n    # git rev-parse --git-common-dir\n';
    assert.deepEqual(checker.scanText(text, 'gsd-core/workflows/example.sh'), []);
    assert.deepEqual(checker.scanText('```bash\n' + text + '```\n', WF), []);
  });

  test('N10: other rev-parse queries', () => {
    const text = [
      'git rev-parse --git-dir',
      'git rev-parse --abbrev-ref HEAD',
      'git rev-parse --is-inside-work-tree',
      'git -C d rev-parse --show-prefix',
    ].join('\n');
    assert.deepEqual(checker.scanText(text, WF), []);
  });

  test('N11: an allowlisted prompt line in its own file', () => {
    const site = checker.ALLOWED_PROMPT_SITES[0];
    assert.deepEqual(checker.scanText(`x ${site.needle} y`, site.file), []);
  });
});

describe('scanText: fences and truncation', () => {
  test('X5: a `#` line is a comment inside a fence and a heading outside it', () => {
    const fenced = '```bash\n# git rev-parse --show-toplevel\n```\n';
    assert.deepEqual(checker.scanText(fenced, WF), []);
    const prose = '# git rev-parse --show-toplevel\n';
    assert.equal(checker.scanText(prose, WF).length, 1);
    assert.deepEqual(checker.scanText('# git rev-parse --show-toplevel\n', 'gsd-core/workflows/x.sh'), []);
  });

  test('B1: reported text is cut at 140 characters (limit-1, limit, limit+1)', () => {
    const base = 'git rev-parse --show-toplevel ';
    for (const length of [139, 140, 141]) {
      const line = base + 'x'.repeat(length - base.length);
      const [v] = checker.scanText(line, WF);
      assert.equal(v.text.length, Math.min(length, 140));
    }
  });

  test('property: the violation line is the 1-based index of the offending line', () => {
    const filler = fc.array(fc.string().filter((s) => !s.includes('rev-parse') && !s.includes('\n') && !s.includes('\r')), { maxLength: 8 });
    fc.assert(
      fc.property(filler, filler, (before, after) => {
        const lines = [...before, 'ROOT=$(git rev-parse --show-toplevel)', ...after];
        const out = checker.scanText(lines.join('\n'), 'gsd-core/workflows/x.sh');
        assert.deepEqual(out.map((v) => v.line), [before.length + 1]);
      }),
    );
  });
});

describe('allowlist', () => {
  test('X3: the same line in another file is reported', () => {
    const site = checker.ALLOWED_PROMPT_SITES[0];
    assert.equal(checker.scanText(site.needle, WF).length, 1);
  });

  test('E2: no stale entry, and the list is exactly the three named prompt sites', () => {
    assert.deepEqual(checker.staleAllowlist(ROOT), []);
    assert.equal(checker.ALLOWED_PROMPT_SITES.length, 3);
    for (const site of checker.ALLOWED_PROMPT_SITES) assert.ok(site.reason.length > 0);
  });
});

describe('the real tree', () => {
  test('E1: zero violations in gsd-core/workflows', () => {
    assert.deepEqual(checker.scanRepo(ROOT), []);
  });

  test('E3: nested workflows are scanned', () => {
    const files = checker.workflowFiles(ROOT).map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
    assert.ok(files.includes('gsd-core/workflows/quick.md'));
    assert.ok(files.includes('gsd-core/workflows/execute-phase/steps/sequential-root-pin.md'));
  });
});

'use strict';

/**
 * Dedicated coverage for src/secrets.cts (compiled to gsd-core/bin/lib/secrets.cjs).
 * Closes #3322 (H8 of epic #3053): the module previously had one incidental masking
 * assertion (landed via #2299) exercising only the >8-char branch; the s.length < 8
 * reveal boundary was uncovered. See .gsd/phase/test-3322-secrets-reveal-boundary-coverage/
 * for the design rationale and full test matrix.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  maskSecret,
  isSecretKey,
  maskIfSecret,
  maskConfigSecrets,
  SECRET_CONFIG_KEYS,
} = require('../gsd-core/bin/lib/secrets.cjs');

describe('maskSecret — unset triad', () => {
  test('maskSecretReturnsUnsetForNull', () => {
    assert.equal(maskSecret(null), '(unset)');
  });

  test('maskSecretReturnsUnsetForUndefined', () => {
    assert.equal(maskSecret(undefined), '(unset)');
  });

  test('maskSecretReturnsUnsetForEmptyString', () => {
    assert.equal(maskSecret(''), '(unset)');
  });
});

describe('maskSecret — 8-char reveal boundary', () => {
  test('maskSecretFullyMasksBelowEightChars', () => {
    // length 7 (limit-1): fully masked, nothing revealed
    assert.equal(maskSecret('abcdefg'), '****');
  });

  test('maskSecretRevealsLastFourAtEightChars', () => {
    // length 8 (limit): threshold itself falls into the reveal branch
    assert.equal(maskSecret('abcdefgh'), '****efgh');
  });

  test('maskSecretRevealsLastFourAboveEightChars', () => {
    // length 9 (limit+1)
    assert.equal(maskSecret('abcdefghi'), '****fghi');
  });
});

describe('maskSecret — falsy-but-valid values are not treated as unset', () => {
  test('maskSecretDoesNotTreatZeroAsUnset', () => {
    assert.equal(maskSecret(0), '****');
  });

  test('maskSecretDoesNotTreatFalseAsUnset', () => {
    assert.equal(maskSecret(false), '****');
  });

  test('maskSecretMasksBooleanTrue', () => {
    assert.equal(maskSecret(true), '****');
  });
});

describe('maskSecret — non-string scalar coercion and negative space', () => {
  test('maskSecretRevealsLastFourForNumericAtEightDigits', () => {
    assert.equal(maskSecret(12345678), '****5678');
  });

  test('maskSecretMasksLiteralNullString', () => {
    // The string "null" (4 chars) must be masked like any other short secret,
    // not mistaken for the actual `null` unset sentinel.
    assert.equal(maskSecret('null'), '****');
  });
});

describe('isSecretKey — membership', () => {
  test('isSecretKeyMatchesConfiguredKeys', () => {
    assert.equal(isSecretKey('brave_search'), true);
    assert.equal(isSecretKey('firecrawl'), true);
    assert.equal(isSecretKey('exa_search'), true);
  });

  test('isSecretKeyRejectsUnknownKey', () => {
    assert.equal(isSecretKey('not_a_secret'), false);
  });

  test('isSecretKeyRejectsPrefixSuffixMatch', () => {
    // Exact Set membership, not substring/prefix/suffix matching.
    assert.equal(isSecretKey('brave_search_extra'), false);
    assert.equal(isSecretKey('my_firecrawl'), false);
  });
});

describe('maskIfSecret — wiring', () => {
  test('maskIfSecretMasksWhenKeyIsSecret', () => {
    assert.equal(maskIfSecret('firecrawl', 'abcdefgh'), '****efgh');
  });

  test('maskIfSecretPassesThroughNonSecretString', () => {
    assert.equal(maskIfSecret('not_a_secret', 'abcdefgh'), 'abcdefgh');
  });

  test('maskIfSecretPassesThroughNonSecretNonString', () => {
    // Passthrough must preserve type — not coerce to string.
    assert.equal(maskIfSecret('not_a_secret', 42), 42);
  });
});

// #7417: every documented search API key field is masked.
const SEARCH_KEYS = [
  'brave_search',
  'firecrawl',
  'exa_search',
  'tavily_search',
  'ref_search',
  'perplexity',
  'jina',
  'serply_search',
  'keenable_search',
];

describe('search API key fields (#7417)', () => {
  test('all nine string key fields are secret and masked', () => {
    for (const key of SEARCH_KEYS) {
      assert.equal(isSecretKey(key), true, key);
      assert.equal(maskIfSecret(key, 'abcdefgh'), '****efgh', key);
    }
  });

  test('a boolean switch passes through a secret key unchanged', () => {
    for (const key of SEARCH_KEYS) {
      assert.strictEqual(maskIfSecret(key, true), true, key);
      assert.strictEqual(maskIfSecret(key, false), false, key);
    }
  });

  test('not in the secret set: webrouter_search is a switch', () => {
    assert.equal(isSecretKey('webrouter_search'), false);
    assert.equal(maskIfSecret('webrouter_search', 'abcdefgh'), 'abcdefgh');
  });

  test('maskConfigSecrets returns a masked shallow copy and leaves the input alone', () => {
    const nested = { brave_search: 'abcdefgh' };
    const input = { jina: 'abcdefgh', firecrawl: false, mode: 'interactive', nested };
    const out = maskConfigSecrets(input);
    assert.deepStrictEqual(out, { jina: '****efgh', firecrawl: false, mode: 'interactive', nested });
    assert.strictEqual(out.nested, nested);
    assert.strictEqual(input.jina, 'abcdefgh');
  });

  test('the documented key fields and the secret list are the same set', () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'CONFIGURATION.md'), 'utf-8');
    const lines = doc.split(/\r?\n/);
    const start = lines.indexOf('### Search API keys');
    assert.notEqual(start, -1, 'docs/CONFIGURATION.md has no "Search API keys" section');
    const documented = [];
    for (const line of lines.slice(start + 1)) {
      if (line.startsWith('#')) break;
      // Cells are separated by unescaped pipes; the Type cell writes "\|" inside.
      const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
      const [, setting = '', type = ''] = cells;
      if (setting.startsWith('`') && type.includes('string')) {
        documented.push(setting.replaceAll('`', ''));
      }
    }
    assert.ok(documented.length >= SEARCH_KEYS.length, `table yielded ${documented.length} rows`);
    assert.deepStrictEqual(documented.sort(), [...SECRET_CONFIG_KEYS].sort());
  });
});

describe('isSecretKey — a path through a key field (#7417)', () => {
  test('a path whose first segment is a key field is masked', () => {
    for (const keyPath of ['jina.0', 'brave_search.value', 'exa_search.a.0.b']) {
      assert.equal(isSecretKey(keyPath), true, keyPath);
    }
  });

  test('a key field name further down the path is a normal name', () => {
    for (const keyPath of [
      'workflow.auto_advance', 'agent_skills.jina', 'review.reviewer_instances.perplexity.model',
      'brave_search_extra.value', 'search.my_jina', 'webrouter_search.0',
    ]) {
      assert.equal(isSecretKey(keyPath), false, keyPath);
    }
  });
});

describe('config-save-defaults and the key fields (#7417)', () => {
  const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');
  const { DETECTED_SEARCH_INTEGRATIONS } = require('../gsd-core/bin/lib/config.cjs');

  /** A scratch home holding `store` as its defaults.json, and a save run against it. */
  function scratch(t, store) {
    const home = createTempDir('gsd-7417-defaults-');
    t.after(() => cleanup(home));
    const file = path.join(home, '.gsd', 'defaults.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, store);
    const env = isolatedEnv({ home, override: { GSD_HOME: home } });
    const save = (arg) => runGsdTools(['config-save-defaults', arg], home, env);
    return { save, read: () => fs.readFileSync(file, 'utf-8') };
  }

  test('every key field is one a save drops, so a mask is never stored', () => {
    assert.deepStrictEqual(DETECTED_SEARCH_INTEGRATIONS.map(({ key }) => key).sort(), [...SECRET_CONFIG_KEYS].sort());
  });

  for (const key of [...SECRET_CONFIG_KEYS]) {
    test(`a mask or a value sent for ${key} is dropped and the stored key stays`, (t) => {
      const { save, read } = scratch(t, JSON.stringify({ [key]: 'MADEUP-STORED-1111' }));
      for (const sent of ['****1111', 'MADEUP-SENT-2222']) {
        const result = save(JSON.stringify({ [key]: sent, mode: 'yolo' }));
        assert.ok(result.success, result.error);
        assert.deepStrictEqual(JSON.parse(result.output).skipped, [key]);
        assert.deepStrictEqual(JSON.parse(read()), { [key]: 'MADEUP-STORED-1111', mode: 'yolo' });
        assert.doesNotMatch(result.output, /MADEUP/);
      }
    });
  }

  for (const [label, store, arg] of [
    ['the argument, broken after a field name', '{}', '{"brave_search": MADEUPKEY3333}'],
    ['the argument, not JSON at all', '{}', 'MADEUPKEY4444'],
    ['the stored file', '{"brave_search": MADEUPKEY5555}', '{"mode":"yolo"}'],
  ]) {
    test(`a parse error does not quote ${label}`, (t) => {
      const { save, read } = scratch(t, store);
      const result = save(arg);
      assert.strictEqual(result.success, false);
      assert.match(result.error, /not valid JSON/);
      assert.doesNotMatch(`${result.output}${result.error}`, /MADEUP/);
      assert.strictEqual(read(), store);
    });
  }
});

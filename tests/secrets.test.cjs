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
const fc = require('./helpers/fast-check-setup.cjs');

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
    assert.equal(isSecretKey('plain_setting'), false);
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
    assert.equal(maskIfSecret('plain_setting', 'abcdefgh'), 'abcdefgh');
  });

  test('maskIfSecretPassesThroughNonSecretNonString', () => {
    // Passthrough must preserve type — not coerce to string.
    assert.equal(maskIfSecret('plain_setting', 42), 42);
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

  test('maskConfigSecrets returns a masked copy, keeps unchanged sections and leaves the input alone', () => {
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

// #7525: a hand-written key under a name the list does not hold was printed in clear.
const CREDENTIAL_NAMES = [
  'api_key', 'apikey', 'api-key', 'apiKey', 'openai_api_key', 'API_KEY',
  'secret', 'client_secret', 'password', 'DB_PASSWORD',
  'access_token', 'auth_token', 'bearer_token', 'private_key',
];

describe('credential names at any depth (#7525)', () => {
  test('a string under a credential name is masked, in any letter case', () => {
    for (const name of CREDENTIAL_NAMES) {
      const out = maskConfigSecrets({ [name]: 'MADEUP-abcd', a: { b: { [name]: 'MADEUP-abcd' } } });
      assert.deepStrictEqual(out, { [name]: '****abcd', a: { b: { [name]: '****abcd' } } }, name);
      assert.equal(isSecretKey(`a.b.${name}`), true, name);
      assert.equal(maskIfSecret(`a.b.${name}`, 'MADEUP-abcd'), '****abcd', name);
    }
  });

  test('the nine known names are key fields at top level in any letter case', () => {
    for (const key of SEARCH_KEYS) {
      const upper = key.toUpperCase();
      assert.equal(isSecretKey(upper), true, upper);
      assert.deepStrictEqual(maskConfigSecrets({ [upper]: 'MADEUP-abcd' }), { [upper]: '****abcd' });
    }
  });

  test('a known name further down stays a normal key, and so do the token settings', () => {
    const config = {
      agent_skills: { jina: 'skills/jina' },
      search: { brave_search: 'readable-value' },
      workflow: { max_tokens: 4000, smart_zone_tokens: 100000 },
      context_window: 200000,
      token_budget: 'large-budget',
      hooks: { secret_read_exempt: ['.env.production'] },
    };
    assert.strictEqual(maskConfigSecrets(config).agent_skills, config.agent_skills);
    assert.deepStrictEqual(maskConfigSecrets(config), config);
  });

  test('a number under a credential name is masked; a count, a switch and null stay readable', () => {
    const config = { a: { api_key: 12345678, secret: false, password: null, max_tokens: 4000, total_token: 7 } };
    assert.deepStrictEqual(maskConfigSecrets(config), { a: { ...config.a, api_key: '****5678' } });
  });

  test('an object or a list under a credential name is masked whole, and so is a path into it', () => {
    const out = maskConfigSecrets({ review: { secret: { value: 'MADEUP-abcd' }, api_key: ['MADEUP-abcd'] } });
    assert.deepStrictEqual(out, { review: { secret: '****', api_key: '****' } });
    assert.equal(maskIfSecret('review.secret.value', 'MADEUP-abcd'), '****abcd');
  });

  test('a list of sections is walked', () => {
    assert.deepStrictEqual(maskConfigSecrets({ items: [{ api_key: 'MADEUP-abcd', name: 'x' }] }),
      { items: [{ api_key: '****abcd', name: 'x' }] });
  });

  test('property: no string under a credential name appears in the output', () => {
    const name = fc.constantFrom(...CREDENTIAL_NAMES, ...SEARCH_KEYS, 'review', 'agent_skills', 'model', 'token_budget');
    const { node } = fc.letrec((tie) => ({
      node: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        fc.uuid(),
        fc.dictionary(name, tie('node'), { maxKeys: 4 }),
        fc.array(tie('node'), { maxLength: 3 }),
      ),
    }));
    const hidden = (value, segments, found) => {
      if (typeof value === 'string') {
        // An agent's own entry name under agent_skills is not a credential name.
        const isHidden = segments.some((s, i) => !(i === 1 && segments[0] === 'agent_skills') && CREDENTIAL_NAMES.includes(s))
          || SEARCH_KEYS.includes(segments[0]);
        if (isHidden) found.push(value);
        return found;
      }
      for (const [key, child] of Object.entries(value)) hidden(child, [...segments, key], found);
      return found;
    };
    fc.assert(fc.property(fc.dictionary(name, node, { maxKeys: 4 }), (config) => {
      const printed = JSON.stringify(maskConfigSecrets(config));
      for (const value of hidden(config, [], [])) assert.ok(!printed.includes(value), value);
    }));
  });
});

describe('no command prints a hand-written key (#7525)', () => {
  const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');

  const STORED = {
    openai_api_key: 'MADEUP-top-1111',
    BRAVE_SEARCH: 'MADEUP-upper-2222',
    review: { api_key: 'MADEUP-nested-3333' },
    features: { api_key: 'MADEUP-feature-4444' },
  };

  function project(t) {
    const dir = createTempDir('gsd-7525-secrets-');
    t.after(() => cleanup(dir));
    fs.mkdirSync(path.join(dir, '.planning'));
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(STORED));
    return (...args) => runGsdTools(args, dir);
  }

  for (const args of [
    ['config-get', 'openai_api_key'],
    ['config-get', 'BRAVE_SEARCH'],
    ['config-get', 'review.api_key'],
    ['config-get', 'review.api_key', '--raw'],
    ['config-get', 'review'],
    ['config-get', 'features'],
    ['config-get', '--all'],
    ['config-get', 'password', '--default', 'MADEUP-default-5555'],
    ['state', 'load'],
    ['config-set', 'features.api_key', 'MADEUP-new-6666'],
    ['config-set', 'features.api_key', 'MADEUP-new-6666', '--dry-run'],
    ['config-set', 'features.api_key', 'null'],
    ['config-set', 'features.api_key', 'null', '--dry-run'],
  ]) {
    test(`${args.join(' ')}`, (t) => {
      const result = project(t)(...args);
      assert.ok(result.success, result.error);
      assert.doesNotMatch(result.output, /MADEUP/);
    });
  }

  for (const args of [
    ['config-set', 'mode', '{"api_key":"MADEUP-error-7777"}'],
    ['config-set', 'context_window', '{"password":"MADEUP-error-8888"}'],
    ['config-save-defaults', '{"parallelization":[{"secret":"MADEUP-error-9999"}]}'],
  ]) {
    test(`the refusal of ${args[0]} ${args[1]} does not quote the key`, (t) => {
      const result = project(t)(...args);
      assert.strictEqual(result.success, false);
      assert.doesNotMatch(`${result.output}${result.error}`, /MADEUP/);
    });
  }
});

// #7525 round 5: credential names are matched by the words in them.
describe('credential names by word parts (#7525)', () => {
  const { VALID_CONFIG_KEYS } = require('../gsd-core/bin/lib/config-schema.cjs');

  for (const name of [
    'authToken', 'accessToken', 'bearerToken', 'privateKey', 'secretKey', 'access_key', 'secret_key', 'token',
    'github_token', 'passwd', 'passphrase', 'credentials', 'authorization', 'api_keys', 'secrets', 'api key',
    'API_KEY_OPENAI', 'apikey2', 'client-secret', 'authTokens',
  ]) {
    test(`a string under ${name} is masked`, () => {
      assert.deepStrictEqual(maskConfigSecrets({ a: { [name]: 'MADEUP-abcd' } }), { a: { [name]: '****abcd' } });
    });
  }

  test('no key GSD documents is a credential name', () => {
    for (const key of VALID_CONFIG_KEYS) {
      if (SECRET_CONFIG_KEYS.has(key)) continue;
      assert.equal(isSecretKey(key), false, key);
    }
    for (const key of [
      'review.max_prompt_tokens_per_reviewer.codex', 'context_window_tokens', 'max_tokens', 'token_budget',
      'workflow.smart_zone_tokens', 'hooks.secret_read_exempt',
    ]) {
      assert.equal(isSecretKey(key), false, key);
    }
  });

  test('an entry of an agent map is named by the agent, not by a credential', () => {
    const config = { agent_skills: { 'my-secret': 'skills/a', token: ['skills/b'] }, model_overrides: { 'gsd-token': 'sonnet' } };
    assert.deepStrictEqual(maskConfigSecrets(config), config);
    assert.equal(isSecretKey('agent_skills.my-secret'), false);
    assert.equal(isSecretKey('agent_skills.my-secret.api_key'), true);
  });

  test('only the password of a URL is masked, under any name', () => {
    assert.equal(maskIfSecret('review.ollama_host', 'http://user:MADEUP-abcd@host:1/v1'), 'http://user:****abcd@host:1/v1');
    assert.deepStrictEqual(maskConfigSecrets({ a: ['postgres://u:MADEUP@db/x'] }), { a: ['postgres://u:****@db/x'] });
    assert.equal(maskIfSecret('review.ollama_host', 'http://user@host'), 'http://****@host');
    for (const plain of ['http://host:8080/v1', 'git@github.com:o/r.git', 'http://host/a:b@c']) {
      assert.equal(maskIfSecret('review.ollama_host', plain), plain);
    }
  });

  test('only the value of a credential flag in a command is masked', () => {
    for (const [given, shown] of [
      ['ai --api-key MADEUP-abcd -x', 'ai --api-key ****abcd -x'],
      ['ai --api-key=MADEUP-abcd', 'ai --api-key=****abcd'],
      ['ai --token "MADEUP abcd" -x', 'ai --token "****abcd" -x'],
      ["ai --token='MADEUP-abcd'", "ai --token='****abcd'"],
      ['ai --max-tokens 4000 --token --next', 'ai --max-tokens 4000 --token --next'],
      ['ai --api-key "$OPENAI_API_KEY"', 'ai --api-key "$OPENAI_API_KEY"'],
    ]) {
      assert.equal(maskIfSecret('workflow.cross_ai_command', given), shown);
    }
  });

  test('property: a password in a URL never survives masking', () => {
    const part = fc.stringMatching(/^[a-z0-9]{1,12}$/);
    fc.assert(fc.property(part, part, part, (user, password, host) => {
      const out = maskIfSecret('a.b', `https://${user}:MADEUP${password}@${host}/p`);
      assert.ok(!out.includes(`MADEUP${password}`), out);
    }));
  });
});

// #7525, owner decision 2026-12-25: a new project takes no API key from the global defaults file.
describe('a new project leaves API keys in the global defaults file (#7525)', () => {
  const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');

  const STORE = {
    brave_search: 'MADEUP-brave-1111',
    exa_search: true,
    tavily_search: 'MADEUP-tavily-2222',
    search: { api_key: 'MADEUP-search-3333', limit: 5 },
    review: { api_key: 'MADEUP-review-4444' },
    agent_skills: { 'my-secret': 'skills/a' },
    mode: 'yolo',
  };
  const LEFT = ['brave_search', 'review.api_key', 'search.api_key', 'tavily_search'];

  function scratch(t) {
    const home = createTempDir('gsd-7525-home-');
    const dir = createTempDir('gsd-7525-project-');
    t.after(() => { cleanup(home); cleanup(dir); });
    const store = path.join(home, '.gsd', 'defaults.json');
    fs.mkdirSync(path.dirname(store));
    fs.writeFileSync(store, JSON.stringify(STORE));
    const env = isolatedEnv({ home, override: { GSD_HOME: home } });
    const config = path.join(dir, '.planning', 'config.json');
    return {
      run: (...args) => runGsdTools(args, dir, env),
      project: () => JSON.parse(fs.readFileSync(config, 'utf-8')),
      store: () => JSON.parse(fs.readFileSync(store, 'utf-8')),
    };
  }

  for (const [label, args] of [['as is', []], ['with choices', ['{"granularity":"fine"}']]]) {
    test(`config-new-project ${label} writes no key and names what it left`, (t) => {
      const { run, project, store } = scratch(t);
      const result = run('config-new-project', ...args);
      assert.ok(result.success, result.error);
      const written = project();
      assert.ok(!JSON.stringify(written).includes('MADEUP'), JSON.stringify(written));
      assert.equal(Object.hasOwn(written, 'brave_search'), false);
      assert.equal(written.exa_search, true);
      assert.deepStrictEqual(written.search, { limit: 5 });
      assert.deepStrictEqual(written.agent_skills, STORE.agent_skills);
      const note = JSON.parse(result.output).left_in_global_defaults;
      assert.equal(note.split('\n').length, 1);
      assert.deepStrictEqual(note.split(': ')[1].split(', ').sort(), LEFT);
      assert.doesNotMatch(result.output, /MADEUP/);
      assert.deepStrictEqual(store(), STORE);
    });
  }

  test('--dry-run previews no key and names what it would leave', (t) => {
    const { run } = scratch(t);
    const result = run('config-new-project', '--dry-run');
    assert.ok(result.success, result.error);
    assert.doesNotMatch(result.output, /MADEUP/);
    const preview = JSON.parse(result.output);
    assert.equal(Object.hasOwn(preview.config, 'brave_search'), false);
    assert.match(preview.left_in_global_defaults, /brave_search/);
  });

  test('a key passed in the argument or set by hand is written', (t) => {
    const { run, project } = scratch(t);
    assert.ok(run('config-new-project', '{"brave_search":"MADEUP-chosen-5555"}').success);
    assert.equal(project().brave_search, 'MADEUP-chosen-5555');
    assert.ok(run('config-set', 'tavily_search', 'MADEUP-set-6666').success);
    assert.equal(project().tavily_search, 'MADEUP-set-6666');
  });

  test('the project finds the key in the global file, masked', (t) => {
    const { run } = scratch(t);
    assert.ok(run('config-new-project').success);
    for (const [key, shown] of [['brave_search', '****1111'], ['tavily_search', '****2222'], ['review.api_key', '****4444']]) {
      const got = run('config-get', key, '--raw', '--default', 'null');
      assert.ok(got.success, got.error);
      assert.equal(got.output.trim(), shown, key);
    }
    const loaded = run('state', 'load');
    assert.ok(loaded.success, loaded.error);
    assert.equal(JSON.parse(loaded.output).config.brave_search, '****1111');
    assert.doesNotMatch(loaded.output, /MADEUP/);
  });
});

// #7525: the commands a workflow runs are read back as stored; every other output masks them.
describe('a command setting that a workflow runs (#7525)', () => {
  const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');
  const command = 'ai --api-key MADEUP-abcd';

  function project(t) {
    const dir = createTempDir('gsd-7525-command-');
    t.after(() => cleanup(dir));
    fs.mkdirSync(path.join(dir, '.planning'));
    const file = path.join(dir, '.planning', 'config.json');
    const stored = JSON.stringify({ workflow: { cross_ai_command: command }, review: { ollama_host: 'http://u:MADEUP-wxyz@h' } });
    fs.writeFileSync(file, stored);
    return { run: (...args) => runGsdTools(args, dir), unchanged: () => assert.equal(fs.readFileSync(file, 'utf-8'), stored) };
  }

  for (const args of [
    ['config-get', 'workflow.cross_ai_command'],
    ['config-get', 'workflow'],
    ['config-get', 'review'],
    ['config-get', 'review.ollama_host', '--raw'],
    ['config-get', '--all'],
    ['state', 'load'],
  ]) {
    test(`${args.join(' ')} masks it and leaves the file alone`, (t) => {
      const { run, unchanged } = project(t);
      const result = run(...args);
      assert.ok(result.success, result.error);
      assert.doesNotMatch(result.output, /MADEUP/);
      unchanged();
    });
  }

  for (const args of [['state', 'load', '--raw'], ['config-set-model-profile', 'quality']]) {
    test(`${args.join(' ')} masks a key stored where a word belongs`, (t) => {
      const dir = createTempDir('gsd-7525-word-');
      t.after(() => cleanup(dir));
      fs.mkdirSync(path.join(dir, '.planning'));
      const stored = { model_profile: 'API_KEY=MADEUP-abcd1234', git: { branching_strategy: 'API_KEY=MADEUP-efgh5678' } };
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(stored));
      const result = runGsdTools(args, dir);
      assert.ok(result.success, result.error);
      assert.doesNotMatch(result.output, /MADEUP/);
    });
  }

  test('config-get --raw of the command prints it as stored, for the shell that runs it', (t) => {
    const result = project(t).run('config-get', 'workflow.cross_ai_command', '--raw');
    assert.equal(result.output.trim(), command);
  });
});

// #7525, owner decision 2026-12-25: a key written inside a longer string is a key too, and every reader
// of such a setting finds it in the global file.
describe('a key inside a string stays in the global file, and its readers find it there (#7525)', () => {
  const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');
  const { runNode } = require('./helpers/process-seam.cjs');

  const COMMANDS = {
    cross_ai_command: 'ai --api-key MADEUP-cross-1111',
    code_review_command: 'rev --token MADEUP-crev-2222',
    test_command: 'T=https://u:MADEUP-test-3333@h npm test',
    build_command: 'make --password MADEUP-build-4444',
  };
  const HOSTS = {
    ollama_host: 'http://u:MADEUP-olla-5555@h:1',
    llama_cpp_host: 'http://u:MADEUP-llam-6666@h:2',
  };
  const REFERENCES = {
    search: { token: '${SEARCH_TOKEN}', hooks: ['ai --api-key "$KEY"', { api_key: '$OTHER' }] },
  };
  const STORE = {
    workflow: COMMANDS,
    review: { ...HOSTS, lm_studio_host: 'http://u:$LM_PASS@h:3' },
    search: REFERENCES.search,
    claude_md_path: 'https://u:MADEUP-path-7777@h/CLAUDE.md',
    extra: { mirrors: ['plain', 'http://u:MADEUP-list-8888@h'] },
    brave_search: null,
  };
  const LEFT = [
    'claude_md_path', 'extra.mirrors', 'review.llama_cpp_host', 'review.lm_studio_host', 'review.ollama_host', 'search.hooks',
    ...Object.keys(COMMANDS).map((name) => `workflow.${name}`),
  ].sort();

  function scratch(t, stored = STORE) {
    const home = createTempDir('gsd-7525-inside-home-');
    const dir = createTempDir('gsd-7525-inside-project-');
    t.after(() => { cleanup(home); cleanup(dir); });
    fs.mkdirSync(path.join(home, '.gsd'));
    fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify(stored));
    const env = isolatedEnv({ home, override: { GSD_HOME: home } });
    return {
      dir,
      env,
      run: (...args) => runGsdTools(args, dir, env),
      project: () => JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'config.json'), 'utf-8')),
    };
  }

  test('a new project takes none of them, names them, and copies a $KEY reference', (t) => {
    const { run, project } = scratch(t);
    const result = run('config-new-project');
    assert.ok(result.success, result.error);
    const written = project();
    assert.ok(!JSON.stringify(written).includes('MADEUP'), JSON.stringify(written));
    assert.deepStrictEqual(written.search, { token: REFERENCES.search.token });
    const note = JSON.parse(result.output).left_in_global_defaults;
    assert.match(note, /config-set/);
    assert.deepStrictEqual(note.split(': ')[1].split(', ').sort(), LEFT);
    assert.doesNotMatch(result.output, /MADEUP/);
  });

  for (const [name, command] of Object.entries(COMMANDS)) {
    test(`config-get finds workflow.${name} in the global file, as stored only with --raw`, (t) => {
      const { run } = scratch(t);
      assert.ok(run('config-new-project').success);
      const raw = run('config-get', `workflow.${name}`, '--raw', '--default', '');
      assert.ok(raw.success, raw.error);
      assert.equal(raw.output.trim(), command);
      const shown = run('config-get', `workflow.${name}`);
      assert.ok(shown.success, shown.error);
      assert.doesNotMatch(shown.output, /MADEUP/);
      assert.match(shown.output, /\*\*\*\*/);
    });
  }

  test('config-get finds a host, a path and a list there, masked', (t) => {
    const { run } = scratch(t);
    assert.ok(run('config-new-project').success);
    for (const [key, shown] of [
      ['review.ollama_host', /u:\*\*\*\*5555@h:1/],
      ['claude_md_path', /u:\*\*\*\*7777@h/],
      ['extra.mirrors', /u:\*\*\*\*8888@h/],
    ]) {
      const got = run('config-get', key);
      assert.ok(got.success, got.error);
      assert.match(got.output, shown, key);
      assert.doesNotMatch(got.output, /MADEUP/);
    }
  });

  test('the config loader, which the review lanes read, finds them there', (t) => {
    const { run, dir, env } = scratch(t);
    assert.ok(run('config-new-project').success);
    const lib = (name) => JSON.stringify(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', name));
    const script = `const { resolveProjectContext } = require(${lib('project-context.cjs')});
      const { loadConfig } = require(${lib('config-loader.cjs')});
      const c = loadConfig(resolveProjectContext(process.cwd()));
      process.stdout.write(JSON.stringify({ review: c.review, path: c.claude_md_path }));`;
    const result = runNode(['-e', script], { cwd: dir, env: { ...process.env, ...env } });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    const loaded = JSON.parse(result.stdout);
    for (const [name, host] of Object.entries(HOSTS)) assert.equal(loaded.review[name], host, name);
    assert.equal(loaded.path, STORE.claude_md_path);
  });

  for (const args of [
    ['config-ensure-section'],
    ['config-set-model-profile', 'quality'],
    ['config-set-model-profile', 'quality', '--raw'],
  ]) {
    test(`${args.join(' ')} names what it left when it creates the config`, (t) => {
      const { run } = scratch(t);
      const result = run(...args);
      assert.ok(result.success, result.error);
      const note = args.includes('--raw') ? result.output : JSON.parse(result.output).left_in_global_defaults;
      for (const name of LEFT) assert.ok(note.includes(name), name);
      assert.doesNotMatch(result.output, /MADEUP/);
    });
  }

  test('false in the project turns off a search key that the global file holds', (t) => {
    const { run } = scratch(t, { brave_search: 'MADEUP-brave-9999' });
    assert.ok(run('config-new-project').success);
    assert.ok(run('config-set', 'brave_search', 'false').success);
    assert.equal(run('config-get', 'brave_search', '--raw').output.trim(), 'false');
    assert.equal(JSON.parse(run('state', 'load').output).config.brave_search, false);
  });
});

// #7525 round 6: the copy into a new project goes by what is allowed, the mask by the known forms.
describe('the known forms a key is written in (#7525)', () => {
  const { splitGlobalKeys } = require('../gsd-core/bin/lib/secrets.cjs');
  const KEY = 'QZXJ7QZXJ8QZXJ9911';
  const FORMS = [
    (k) => `API_KEY=${k} npm test`,
    (k) => `env API_KEY="${k}" npm test`,
    (k) => `curl -H "x-api-key: ${k}" http://h`,
    (k) => `curl -H 'Authorization: Bearer ${k}' http://h`,
    (k) => `curl -H x-api-key:${k} http://h`,
    (k) => `Authorization: Bearer ${k}`,
    (k) => `Bearer ${k}`,
    (k) => `Basic ${k}`,
    (k) => `http://h/v1?api_key=${k}`,
    (k) => `http://h/v1?a=1&token=${k}#top`,
    (k) => `tool -c api_key=${k}`,
    (k) => `tool -api-key ${k}`,
    (k) => `tool --api-key ${k} -x`,
    (k) => `tool --api-key=${k}`,
    (k) => `tool --api-key=-${k}`,
    (k) => `tool -k ${k}`,
    (k) => `tool --auth ${k}`,
    (k) => `tool --key ${k}`,
    (k) => `tool --pass ${k}`,
    (k) => `http://${k}@host`,
    (k) => `git push https://${k}@host/o/r.git`,
    (k) => `http://u:${k}@host`,
    (k) => `http://u:pa/${k}@host`,
    (k) => `curl -u user:${k} http://h`,
    (k) => `curl --user=user:${k} http://h`,
    (k) => `tool --token "${k}" -x`,
    (k) => `tool --token \\"${k}\\"`,
    (k) => `tool --token a'${k}'`,
    (k) => `tool --token "ab ${k}" -x`,
    (k) => `tool --token "ab ${k}`,
    (k) => `API_KEY="ab ${k}" npm test`,
    (k) => `sh -c 'API_KEY=${k} npm test'`,
    (k) => `{"api_key":"${k}"}`,
    (k) => `{\\"api_key\\": \\"${k}\\"}`,
    (k) => `(API_KEY=${k})`,
    (k) => `{API_KEY=${k}`,
    (k) => `\`API_KEY=${k}\``,
    (k) => `a|API_KEY=${k}`,
    (k) => `--env=API_KEY=${k}`,
    (k) => `/p:Password=${k}`,
    (k) => `#API_KEY=${k}`,
    (k) => `-DAPI_KEY=${k}`,
    (k) => `OPENAI_KEY=${k}`,
    (k) => `MYSQL_PWD=${k}`,
    (k) => `http://h/v1?key=${k}`,
    (k) => `http://h/v1?a=1&key=${k}`,
    (k) => `tool --api-key -${k}`,
    (k) => `tool --api-key -- ${k}`,
    (k) => `Authorization: token ${k}`,
    (k) => `Authorization: basic ${k}`,
    (k) => `authorization: apikey ${k}`,
    (k) => `http://u:${k}@a,http://u:${k}@b`,
    (k) => `http://h,http://u:${k}@b`,
    (k) => `http://h;http://u:${k}@b`,
    (k) => `http://h|http://u:${k}@b`,
    (k) => `[a](http://h/x)[b](http://u:${k}@b)`,
    (k) => `http://h/r?next=http://u:${k}@b`,
    (k) => `http://h/x:http://u:${k}@b`,
    (k) => `http://a:80/v1:http://u:${k}@b`,
    (k) => `https://proxy/1http://u:${k}@b`,
    (k) => `a:http://h/x,b:http://u:${k}@b`,
    (k) => `npm:https://h/npm;pypi:https://u:${k}@h/pypi`,
    (k) => `http://h/x,jdbc:postgresql://u:${k}@b/d`,
  ];

  FORMS.forEach((form) => {
    test(`${form('KEY')} is masked, and stays in the global file`, () => {
      const given = form(KEY);
      const shown = maskIfSecret('workflow.test_command', given);
      assert.ok(!shown.includes(KEY.slice(0, 8)), shown);
      assert.ok(shown.includes('****'), shown);
      const split = splitGlobalKeys({ workflow: { test_command: given }, response_language: given });
      assert.deepStrictEqual(split.names.sort(), ['response_language', 'workflow.test_command']);
      assert.deepStrictEqual(split.rest, {});
    });
  });

  test('property: no five characters of a key outlast the mask, in any form', () => {
    // A key in a loose form is masked when it has the shape of one: a digit or mixed case inside.
    const key = fc.stringMatching(/^[0-9][QZXJ0-9]{15,31}$/);
    fc.assert(fc.property(key, fc.nat(FORMS.length - 1), (secret, index) => {
      const shown = maskIfSecret('a.b', FORMS[index](secret));
      for (let at = 0; at + 5 <= secret.length; at += 1) {
        assert.ok(!shown.includes(secret.slice(at, at + 5)), `${FORMS[index]('KEY')}: ${shown}`);
      }
    }));
  });

  test('200 KB of hostile text is masked', () => {
    for (const unit of ['"', "'", '\\', '$(', ')', '--token ', 'a=', '://a', '@', ':', '://u:', 'Bearer ', 'x:"', '?k=&']) {
      const given = unit.repeat(Math.ceil(200000 / unit.length));
      assert.equal(typeof maskIfSecret('workflow.test_command', given), 'string', unit);
    }
  });

  const at = (dotted, value) => dotted.split('.').reduceRight((inner, name) => ({ [name]: inner }), value);
  const COPIED = [
    ['workflow.test_command', 'npm test'], ['workflow.test_command', 'npm run test --silent'],
    ['workflow.build_command', 'make && make test'], ['workflow.code_review_command', 'my-review-tool --review'],
    ['workflow.test_command', '$RUNNER'], ['workflow.test_command', 'go build ./...'],
    ['workflow.test_command.main', 'npm test'], ['features.post_commands', ['npm test']],
    ['review.ollama_host', 'http://localhost:11434'], ['review.lm_studio_host', '192.168.1.10:11434'],
    ['review.lm_studio_host', 'https://h/v1'], ['review.lm_studio_host', 'http://h:1/api/v1/'],
    ['features.base_urls', ['http://h/api']], ['response_language', 'French'], ['git.base_branch', 'feature/x'],
    ['base_branch', 'main'], ['branching_strategy', 'phase'], ['planning.sub_repos', ['backend']],
    ['agent_skills.gsd-executor', ['skills/a']], ['git.phase_branch_template', 'gsd/phase-{phase}-{slug}'],
    ['ship.pr_body_sections', [{ heading: 'Checks', fallback: 'Basic smoke tests pass. Auth: see the security page.' }]],
    ['extra.limit', 5], ['extra.on', true], ['extra.token', '${SEARCH_TOKEN}'],
    ['workflow.test_command', 'python -m pytest'], ['workflow.test_command', 'python3 -m pytest -q'],
    ['workflow.test_command', 'py -m unittest_x.main && make'], ['preferences.vendor_philosophy', 'conservative'],
  ];
  const HELD = [
    ...[
      'tool --workspace app', 'tool -k x', 'A=1 npm test', 'npm test; rm x', 'tool "x"', 'tool a$X',
      'tool --api-key -EXAMPLE1234', 'tool --password', 'run $(cat k)', '$(cat k)',
      'node -m pytest', 'python -m Pytest', 'python -m a-b', 'python -m a/b', 'python -X pytest',
    ].map((value) => ['workflow.test_command', value]),
    ['workflow.test_command.main', 'A=1 npm test'], ['features.post_commands', ['npm test', 'A=1 x']],
    ['agent_tools.commands', ['tool -k x']], ['workflow.plan_bounce_script', 'a b=c'],
    ...[
      'http://u@h', 'http://h/?x=1', 'http://h/#x', 'http://h/abcdef0123456789', 'http://h/v1/x', 'h/v1', '$(cat host)',
    ].map((value) => ['review.ollama_host', value]),
    ['features.base_urls', ['http://h/tok']], ['features.proxy', 'http://h/x'], ['features.server_address.main', 'a b'],
    ['extra.note', 'hello'], ['workflow.mystery', 'x'], ['extra.api_key', 123456789],
  ];
  for (const [name, value] of COPIED) {
    test(`${name} ${JSON.stringify(value)} is copied`, () => {
      assert.deepStrictEqual(splitGlobalKeys(at(name, value)).rest, at(name, value));
    });
  }
  for (const [name, value] of HELD) {
    test(`${name} ${JSON.stringify(value)} stays in the global file`, () => {
      const split = splitGlobalKeys(at(name, value));
      assert.deepStrictEqual(split.names, [name]);
      assert.deepStrictEqual(split.keys, at(name, value));
    });
  }

  test('a key written as a setting name keeps the setting back, and the note masks the name', () => {
    const split = splitGlobalKeys({ workflow: { 'API_KEY=MADEUP-abcd1234': 1, research: true } });
    assert.deepStrictEqual(split.names, ['workflow.API_KEY=****1234']);
    assert.deepStrictEqual(split.rest, { workflow: { research: true } });
  });

  const PROSE = [
    'Basic smoke tests pass. Auth: see the security page. Token: rotated by ops.', 'Basic checks', 'Basic usage',
    'Bearer of news', 'API_KEY: Required', 'git push -u origin main', 'docker run -u 1000:1000 x', 'pytest -k smoke',
    'npm run auth:check', 'Use the password: ask your lead.', 'tool --api-key --verbose', 'tool --token && next',
    'tool --no-password run', 'tool --tokens 500', 'curl -k https://h/x', '-u 1000:1000',
  ];
  for (const text of PROSE) {
    test(`"${text}" comes back unchanged`, () => {
      assert.equal(maskIfSecret('a.b', text), text);
    });
  }

  const SECTION_PROSE = [
    'Basic TypeScript checks pass', 'Auth: OAuth2/PKCE flow reviewed', 'Authorization: REQ-AUTH-01 covered',
    'Run with --token to sign in', 'Token: JIRA-1234 rotated', 'Use `--token=<token>` here',
  ];
  for (const text of SECTION_PROSE) {
    test(`"${text}" comes back unchanged in a setting that holds prose`, () => {
      assert.equal(maskIfSecret('ship.pr_body_sections.0.fallback', text), text);
    });
  }

  test('a setting that holds prose still masks name=value, JSON members and URL passwords', () => {
    for (const [given, shown] of [
      ['run API_KEY=MADEUP-abcd1234 now', 'run API_KEY=****1234 now'],
      ['{"api_key":"MADEUP-abcd1234"}', '{"api_key":"****1234"}'],
      ['see http://u:MADEUP-abcd1234@h/x', 'see http://u:****1234@h/x'],
    ]) {
      assert.equal(maskIfSecret('ship.pr_body_sections.0.fallback', given), shown);
    }
  });

  test('the copy judges a setting that holds prose by every form', () => {
    const stored = { ship: { pr_body_sections: [{ fallback: 'Bearer MADEUP-abcd1234' }] } };
    assert.deepStrictEqual(splitGlobalKeys(stored).names, ['ship.pr_body_sections']);
  });

  test('a key written as a name inside a list holds the entry back, and display masks the name', () => {
    const stored = { agent_skills: { a: [{ 'API_KEY=MADEUP-abcd1234': true }] } };
    assert.deepStrictEqual(splitGlobalKeys(stored).names, ['agent_skills.a']);
    assert.deepStrictEqual(maskConfigSecrets(stored), { agent_skills: { a: [{ 'API_KEY=****1234': true }] } });
  });

  // Counted, not timed: the characters that the patterns read stay in proportion to the text.
  for (const unit of ['token:', '$token:', 'a//token:']) {
    test(`"${unit}" repeated is not read again from each name`, (t) => {
      const text = unit.repeat(1000);
      const exec = RegExp.prototype.exec;
      let read = 0;
      t.mock.method(RegExp.prototype, 'exec', function (input) {
        const match = exec.call(this, input);
        read += match ? match[0].length : 0;
        return match;
      });
      maskIfSecret('a.b', text);
      t.mock.restoreAll();
      assert.ok(read < 20 * text.length, `${read} characters read of ${text.length}`);
    });
  }

  test('property: ordinary words, punctuation and the scheme words come back unchanged', () => {
    const word = fc.oneof(
      fc.stringMatching(/^[a-z]{1,12}$/),
      fc.constantFrom('.', ',', ';', ':', '!', '?', '(', ')', 'Basic', 'Bearer', 'Auth:', 'Token:', 'Password:'),
    );
    fc.assert(fc.property(fc.array(word, { maxLength: 30 }), (words) => {
      const text = words.join(' ');
      assert.equal(maskIfSecret('a.b', text), text);
    }));
  });

  for (const name of [
    'ssh_key', 'signing_key', 'encryption_key', 'passcode', 'bearer', 'auth', 'pat', 'github_pat', 'api_key_value', 'token_value',
    'apitoken', 'githubtoken', 'authkey', 'auth_key', 'prompt_token', 'context_token', 'cache_token', 'completion_token',
  ]) {
    test(`${name} is a credential name`, () => {
      assert.equal(maskIfSecret(`a.${name}`, 'MADEUP-abcd'), '****abcd');
    });
  }

  test('names and values that are no keys are left alone', () => {
    const config = {
      a: {
        api_key_env: 'OPENAI_API_KEY', api_key_file: '/etc/gsd/key', token_path: 'x/y', secret_dir: 'd', password_name: 'db',
        output_tokens: 'many', cache_tokens: 'many', reasoning_tokens: 'many',
        lines: [
          'tool --tokens 500', 'tool --output-tokens 500', 'tool --no-password run', 'tool --token $(cat f)',
          'API_KEY=$(pass show x) npm test', 'npm run auth:check', 'git@github.com:o/r.git',
        ],
      },
    };
    assert.deepStrictEqual(maskConfigSecrets(config), config);
  });

  test('no setting of the schema or of a capability is taken for a key', () => {
    const { VALID_CONFIG_KEYS } = require('../gsd-core/bin/lib/config-schema.cjs');
    const { configSchema } = require('../gsd-core/bin/lib/capability-registry.cjs');
    for (const key of [...VALID_CONFIG_KEYS, ...Object.keys(configSchema)]) {
      if (!SECRET_CONFIG_KEYS.has(key)) assert.equal(isSecretKey(key), false, key);
    }
  });

  test('a number under a credential name and a skill entry holding a key stay in the global file', () => {
    const split = splitGlobalKeys({
      extra: { api_key: 123456789, max_tokens: 5 },
      agent_skills: { 'gsd-executor': [{ api_key: 'MADEUP-skill' }], 'gsd-planner': ['skills/a'], 'my-secret': 'skills/b' },
    });
    assert.deepStrictEqual(split.names.sort(), ['agent_skills.gsd-executor', 'extra.api_key']);
    assert.deepStrictEqual(split.rest, { extra: { max_tokens: 5 }, agent_skills: { 'gsd-planner': ['skills/a'], 'my-secret': 'skills/b' } });
  });

  test('config-get reads prose sections as they are stored', (t) => {
    const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');
    const dir = createTempDir('gsd-7525-prose-');
    t.after(() => cleanup(dir));
    const sections = [{ heading: 'Checks', fallback: [...PROSE, ...SECTION_PROSE].join('\n') }];
    fs.mkdirSync(path.join(dir, '.planning'));
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ ship: { pr_body_sections: sections } }));
    const result = runGsdTools(['config-get', 'ship.pr_body_sections'], dir);
    assert.ok(result.success, result.error);
    assert.deepStrictEqual(JSON.parse(result.output), sections);
  });
});

describe('the global file hands the loader the settings GSD knows, and refusals mask what they quote (#7525)', () => {
  const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');

  function scratch(t, stored) {
    const home = createTempDir('gsd-7525-known-home-');
    const dir = createTempDir('gsd-7525-known-project-');
    t.after(() => { cleanup(home); cleanup(dir); });
    fs.mkdirSync(path.join(home, '.gsd'));
    fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify(stored));
    const env = isolatedEnv({ home, override: { GSD_HOME: home } });
    return (...args) => runGsdTools(args, dir, env);
  }

  test('state load hands on no unknown setting, and config-get finds one asked for by name', (t) => {
    const run = scratch(t, { unknown_key: 'held-back-word' });
    const state = run('state', 'load');
    assert.ok(state.success, state.error);
    assert.doesNotMatch(state.output, /held-back/);
    assert.match(run('config-get', 'unknown_key').output, /held-back-word/);
  });

  for (const settings of [
    { review: { default_reviewers: ['API_KEY=MADEUP-slug-1234'] } },
    { workflow: { research: 'API_KEY=MADEUP-flat-1234' } },
  ]) {
    test(`the refusal of config-save-defaults ${JSON.stringify(settings)} masks what it quotes`, (t) => {
      const result = scratch(t, {})('config-save-defaults', JSON.stringify(settings));
      assert.ok(!result.success);
      assert.doesNotMatch(`${result.error}${result.output}`, /MADEUP/);
    });
  }
});

describe('a held-back setting stands for both its spellings, and refusals mask a setting name (#7525)', () => {
  const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');
  const { runNode } = require('./helpers/process-seam.cjs');

  function scratch(t, stored) {
    const home = createTempDir('gsd-7525-spell-home-');
    const dir = createTempDir('gsd-7525-spell-project-');
    t.after(() => { cleanup(home); cleanup(dir); });
    fs.mkdirSync(path.join(home, '.gsd'));
    fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify(stored));
    const env = isolatedEnv({ home, override: { GSD_HOME: home } });
    return { dir, env, run: (...args) => runGsdTools(args, dir, env) };
  }

  // Each pair is one setting with a built-in value. `phase_branch_template` is no choice of
  // config-new-project under its flat spelling, so its choices are nested.
  for (const { flat, section, held, chosen, shown, choiceSpellings } of [
    { flat: 'phase_branch_template', section: 'git', held: 'token={phase}', chosen: 'mine/{phase}', shown: 'token=****', choiceSpellings: ['no', 'nested'] },
    { flat: 'search_gitignored', section: 'planning', held: 'token=MADEUP-abcd1234', chosen: true, shown: 'token=****1234', choiceSpellings: ['no', 'flat', 'nested'] },
  ]) {
    const as = (spelling, value) => (spelling === 'flat' ? { [flat]: value } : { [section]: { [flat]: value } });
    for (const store of ['flat', 'nested']) {
      for (const choice of choiceSpellings) {
        test(`${flat}: ${store} in the global file, ${choice} choice`, (t) => {
          const { dir, env, run } = scratch(t, as(store, held));
          const created = run('config-new-project', JSON.stringify(choice === 'no' ? {} : as(choice, chosen)));
          assert.ok(created.success, created.error);
          const written = JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'config.json'), 'utf-8'));
          const lib = (file) => JSON.stringify(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', file));
          const script = `const { resolveProjectContext } = require(${lib('project-context.cjs')});
            const { loadConfig } = require(${lib('config-loader.cjs')});
            process.stdout.write(String(loadConfig(resolveProjectContext(process.cwd()))[${JSON.stringify(flat)}]));`;
          const loaded = runNode(['-e', script], { cwd: dir, env: { ...process.env, ...env } });
          assert.strictEqual(loaded.exitCode, 0, loaded.stderr);
          const note = JSON.parse(created.output).left_in_global_defaults;
          const get = (key) => run('config-get', key, '--raw').output.trim();

          if (choice === 'no') {
            assert.equal(written[flat], undefined);
            assert.equal(written[section]?.[flat], undefined);
            assert.equal(note.split(': ')[1], store === 'flat' ? flat : `${section}.${flat}`);
            for (const key of [flat, `${section}.${flat}`]) assert.equal(get(key), shown, key);
            assert.equal(loaded.stdout, held);
            return;
          }
          assert.equal(note, undefined);
          assert.equal(choice === 'flat' ? written[flat] : written[section][flat], chosen);
          assert.equal(get(flat), String(chosen));
          assert.equal(loaded.stdout, String(chosen));
        });
      }
    }
  }

  /** A new project over `stored`, made with `choices`: what it wrote, the note, and what loadConfig returns. */
  function create(t, stored, choices, field) {
    const { dir, env, run } = scratch(t, stored);
    const created = run('config-new-project', JSON.stringify(choices));
    assert.ok(created.success, created.error);
    const lib = (file) => JSON.stringify(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', file));
    const script = `const { resolveProjectContext } = require(${lib('project-context.cjs')});
      const { loadConfig } = require(${lib('config-loader.cjs')});
      process.stdout.write(String(loadConfig(resolveProjectContext(process.cwd()))[${JSON.stringify(field)}]));`;
    const loaded = runNode(['-e', script], { cwd: dir, env: { ...process.env, ...env } });
    assert.strictEqual(loaded.exitCode, 0, loaded.stderr);
    return {
      run,
      loaded: loaded.stdout,
      note: JSON.parse(created.output).left_in_global_defaults,
      written: JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'config.json'), 'utf-8')),
    };
  }

  test('a good value under the other spelling stays in the new project', (t) => {
    const stored = { base_branch: 'API_KEY=EXAMPLE1', git: { base_branch: 'main' } };
    const { written, note, loaded } = create(t, stored, {}, 'base_branch');
    assert.equal(written.git.base_branch, 'main');
    assert.equal(note.split(': ')[1], 'base_branch');
    assert.equal(loaded, 'main');
  });

  test('a null the project holds under one spelling is read under the other too', (t) => {
    const { dir, run } = scratch(t, { base_branch: 'API_KEY=EXAMPLE1' });
    fs.mkdirSync(path.join(dir, '.planning'));
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: null } }));
    const nested = run('config-get', 'git.base_branch', '--raw');
    const flat = run('config-get', 'base_branch', '--raw');
    assert.ok(flat.success, flat.error);
    assert.equal(flat.output, nested.output);
  });

  test('config-get finds a held parallelization.enabled, not the section beside it', (t) => {
    const stored = { parallelization: { enabled: 'API_KEY=EXAMPLE1', max_concurrent_agents: 2 } };
    const { run } = create(t, stored, {}, 'parallelization');
    const result = run('config-get', 'parallelization.enabled', '--raw');
    assert.ok(result.success, result.error);
    assert.equal(result.output.trim(), 'API_KEY=****PLE1');
  });

  test('a chosen value in place of a section keeps the held name out of the note', (t) => {
    const stored = { parallelization: { enabled: 'API_KEY=EXAMPLE1' } };
    const { written, note } = create(t, stored, { parallelization: true }, 'parallelization');
    assert.equal(written.parallelization, true);
    assert.equal(note, undefined);
  });

  for (const settings of [{ 'API_KEY=MADEUP-name-1234': true }, { git: { 'API_KEY=MADEUP-name-1234': 'x' } }, { 'git.API_KEY=MADEUP-name-1234': 'x' }]) {
    for (const verb of ['config-new-project', 'config-save-defaults']) {
      test(`${verb} ${JSON.stringify(settings)} is refused with the name masked`, (t) => {
        const result = scratch(t, {}).run(verb, JSON.stringify(settings), '--json-errors');
        assert.ok(!result.success);
        const said = `${result.error}${result.output}`;
        assert.doesNotMatch(said, /MADEUP/);
        assert.match(said, /API_KEY=\*\*\*\*1234/);
      });
    }
  }
});

describe('a warning masks what it quotes out of config.json (#7525)', () => {
  const { cleanup, createTempDir } = require('./helpers.cjs');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');
  const { runNode } = require('./helpers/process-seam.cjs');
  const { normalizeConfiguredDefaultReviewers } = require('../gsd-core/bin/lib/review-reviewer-selection.cjs');
  const KEY = 'API_KEY=EXAMPLEQ1234';

  // [the place, the command, the stream it warns on, the config that puts `text` there]
  const PLACES = [
    ['runtime', ['state', 'load'], 'stderr', (text) => ({ runtime: text })],
    ['git.commit_timeout_ms', ['state', 'load'], 'stderr', (text) => ({ git: { commit_timeout_ms: text } })],
    ['model_policy.provider', ['state', 'load'], 'stderr', (text) => ({ model_policy: { provider: text } })],
    ['a model_profile_overrides runtime', ['state', 'load'], 'stderr', (text) => ({ model_profile_overrides: { [text]: { opus: 'x' } } })],
    ['a model_profile_overrides tier', ['state', 'load'], 'stderr', (text) => ({ model_profile_overrides: { claude: { [text]: 'x' } } })],
    ['a model_policy runtime', ['state', 'load'], 'stderr', (text) => ({ model_policy: { runtime_tiers: { [text]: { opus: 'x' } } } })],
    ['a model_policy tier', ['state', 'load'], 'stderr', (text) => ({ model_policy: { runtime_tiers: { claude: { [text]: 'x' } } } })],
    ['an unknown setting name', ['state', 'load'], 'stderr', (text) => ({ [text]: 1 })],
    ['W004 model_profile', ['validate', 'health'], 'stdout', (text) => ({ model_profile: text })],
    ['W012 branching_strategy', ['validate', 'health'], 'stdout', (text) => ({ branching_strategy: text })],
    ['W013 context_window', ['validate', 'health'], 'stdout', (text) => ({ context_window: text })],
    ['W022 phase type', ['validate', 'health'], 'stdout', (text) => ({ models: { [text]: 'opus' } })],
    ['W022 tier value', ['validate', 'health'], 'stdout', (text) => ({ models: { planning: text } })],
    ['W022 models', ['validate', 'health'], 'stdout', (text) => ({ models: text })],
    ['a model_overrides id', ['resolve-model', 'gsd-executor'], 'stderr', (text) => ({ model_overrides: { 'gsd-executor': `claude-${text}` } })],
    ['git.protected_branches', ['git', 'base-branch', '--is-protected', 'x'], 'stderr', (text) => ({ git: { protected_branches: text } })],
    ['a skill path', ['agent-skills', 'gsd-executor'], 'stderr', (text) => ({ agent_skills: { 'gsd-executor': [text] } })],
    ['manager.flags', ['init', 'manager'], 'stderr', (text) => ({ manager: { flags: { plan: `${text} /x` } } })],
    ['the runtime effort sync skips', ['effort', 'sync'], 'stdout', (text) => ({ runtime: text })],
  ];

  for (const [place, args, stream, config] of PLACES) {
    test(`${place}: a key is masked and an ordinary word is quoted`, (t) => {
      const home = createTempDir('gsd-7525-warn-home-');
      const dir = createTempDir('gsd-7525-warn-project-');
      t.after(() => { cleanup(home); cleanup(dir); });
      fs.mkdirSync(path.join(dir, '.planning'));
      // `init manager` reads the configuration only in a project with these two files.
      fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: Alpha\n\n**Goal:** a\n');
      fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '# State\n');
      const env = { ...process.env, ...isolatedEnv({ home, override: { GSD_HOME: home } }) };
      const said = (text) => {
        fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(config(text)));
        return runNode([path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs'), ...args], { cwd: dir, env })[stream];
      };
      const hidden = said(KEY);
      assert.doesNotMatch(hidden, /EXAMPLEQ/);
      assert.match(hidden, /\*\*\*\*1234/);
      assert.match(said('mystery'), /mystery/);
    });
  }

  test('a refused reviewer slug is masked and an ordinary one is quoted', () => {
    assert.doesNotMatch(normalizeConfiguredDefaultReviewers([KEY]).errors[0], /EXAMPLEQ/);
    assert.match(normalizeConfiguredDefaultReviewers(['my stery']).errors[0], /my stery/);
  });
});

describe('config-get and the loader agree about the global file (#7525)', () => {
  const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');
  const { runNode } = require('./helpers/process-seam.cjs');

  const HOST = 'http://u:MADEUP-host-1111@h:1';
  const GLOBAL = { brave_search: 'MADEUP-brave-2222', review: { ollama_host: HOST }, base_branch: 'API_KEY=MADEUP-base-3333' };

  /** A scratch home holding GLOBAL and a project whose .planning holds `config`, if one is given. */
  function scratch(t, config, planning = true) {
    const home = createTempDir('gsd-7525-agree-home-');
    const dir = createTempDir('gsd-7525-agree-project-');
    t.after(() => { cleanup(home); cleanup(dir); });
    fs.mkdirSync(path.join(home, '.gsd'));
    fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify(GLOBAL));
    if (planning) fs.mkdirSync(path.join(dir, '.planning'));
    if (config) fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(config));
    const env = isolatedEnv({ home, override: { GSD_HOME: home } });
    const lib = (name) => JSON.stringify(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', name));
    const script = `const { resolveProjectContext } = require(${lib('project-context.cjs')});
      const { loadConfig } = require(${lib('config-loader.cjs')});
      process.stdout.write(JSON.stringify(loadConfig(resolveProjectContext(process.cwd()))));`;
    return {
      get: (...args) => runGsdTools(['config-get', ...args], dir, env),
      load: () => {
        const result = runNode(['-e', script], { cwd: dir, env: { ...process.env, ...env } });
        assert.strictEqual(result.exitCode, 0, result.stderr);
        return JSON.parse(result.stdout);
      },
    };
  }

  for (const [state, planning] of [['no .planning directory', false], ['.planning without a config file', true]]) {
    test(`${state}: both find the search key and the host`, (t) => {
      const { get, load } = scratch(t, null, planning);
      assert.equal(get('brave_search', '--raw').output.trim(), '****2222');
      assert.match(get('review.ollama_host', '--raw').output, /u:\*\*\*\*1111@h:1/);
      const loaded = load();
      assert.equal(loaded.brave_search, GLOBAL.brave_search);
      assert.equal(loaded.review.ollama_host, HOST);
    });
  }

  test("the project's nested spelling outranks the flat one kept in the global file", (t) => {
    const { get, load } = scratch(t, { git: { base_branch: 'mine' } });
    for (const key of ['base_branch', 'git.base_branch']) assert.equal(get(key, '--raw').output.trim(), 'mine', key);
    assert.equal(load().base_branch, 'mine');
  });

  test('a section that is present but not an object hides the global value from both', (t) => {
    const { get, load } = scratch(t, { review: null });
    assert.equal(get('review.ollama_host', '--raw', '--default', 'none').output.trim(), 'none');
    assert.equal(load().review?.ollama_host, undefined);
  });

  test('a section read shows the settings kept in the global file, masked', (t) => {
    const { get } = scratch(t, { review: { max_prompt_tokens: 5 } });
    const result = get('review');
    assert.ok(result.success, result.error);
    assert.deepStrictEqual(JSON.parse(result.output), { ollama_host: 'http://u:****1111@h:1', max_prompt_tokens: 5 });
  });
});

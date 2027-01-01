'use strict';

// #7983: a Grep file filter (glob) is matched with work in proportion to its length.
// The rows count work and do not measure time: the steps the hook counts (grepGlobSteps), and, from outside the hook,
// the characters its string searches read and the texts it gives to a regular expression.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { HOOK_PATH, runHook, grep, assertAllowed } = require('./helpers/secret-read-guard-harness.cjs');

const hook = require(HOOK_PATH);

const PROBES = [
  '.env', '.secrets', '.env.local', '.env.development', '.env.production',
  '.env.staging', '.env.test', '.env.development.local', '.env.production.local', '.env.zzq',
];

// The verdict for `filter` and the steps counted for it.
const judged = (filter) => {
  const before = hook.grepGlobSteps();
  const verdict = hook.grepGlobVerdict(filter);
  return { verdict, steps: hook.grepGlobSteps() - before };
};

// The calls of `proto[name]` that the verdict for `filter` makes.
const callsFor = (t, proto, name, filter) => {
  const spy = t.mock.method(proto, name);
  hook.grepGlobVerdict(filter);
  spy.mock.restore();
  return spy.mock.calls;
};

// The characters that indexOf and lastIndexOf read for the verdict. A search that finds nothing reads to the end.
const searched = (t, filter) => {
  let read = 0;
  for (const { this: text, arguments: [, from = 0], result } of callsFor(t, String.prototype, 'indexOf', filter)) {
    read += (result === -1 ? text.length : result + 1) - from;
  }
  for (const { this: text, result } of callsFor(t, String.prototype, 'lastIndexOf', filter)) {
    read += text.length - Math.max(result, 0);
  }
  return read;
};

describe('#7983 the hook gives an answer for a short filter with many wildcards', () => {
  // No probe name ends in `x`, so a matcher that backtracks tries each division of the name between the wildcards.
  const FILTERS = [
    ['consecutive wildcards', `${'*'.repeat(40)}x`],
    ['runs of wildcards with single characters between them', `${`${'*'.repeat(8)}?`.repeat(6)}x`],
  ];
  for (const [name, filter] of FILTERS) {
    test(name, () => assertAllowed(runHook(grep({ glob: filter })), filter));
  }
});

// [name, the filter made of k parts]; none of them selects a protected name.
const LINEAR = [
  ['consecutive wildcards', (k) => `${'*'.repeat(k)}x`],
  ['wildcards with `?` between them', (k) => `${'*?'.repeat(k)}x`],
  ['wildcards with a letter between them', (k) => `${'*e'.repeat(k)}x`],
  ['wildcards with a class between them', (k) => `${'*[a-z.]'.repeat(k)}x`],
  ['open brackets that are not closed', (k) => `*${'['.repeat(k)}`],
  ['open brackets after a closed class', (k) => `*[a]${'[b'.repeat(k)}`],
  ['two brace alternatives with many wildcards', (k) => `{${'*'.repeat(k)}x,${'*'.repeat(k)}y}`],
];

describe('#7983 the work grows in proportion to the filter', () => {
  for (const [name, filterOf] of LINEAR) {
    test(name, () => {
      const one = judged(filterOf(1000));
      const two = judged(filterOf(2000));
      assert.equal(one.verdict, null);
      assert.equal(two.verdict, null);
      assert.ok(one.steps >= 1000, `${one.steps} counted steps: the work is not counted`);
      assert.ok(two.steps <= 2.2 * one.steps + 100, `${two.steps} counted steps at twice the size of ${one.steps}`);
    });
    test(`the string searches read in proportion to the filter: ${name}`, (t) => {
      const one = searched(t, filterOf(1000));
      const two = searched(t, filterOf(2000));
      assert.ok(one >= 1000, `${one} characters read: the searches are not seen`);
      assert.ok(two <= 2.2 * one + 100, `${two} characters read at twice the size of ${one}`);
    });
    // The second alternative starts with a wildcard, so only the matcher can find that it selects `.env`.
    test(`denied: ${name}, with an alternative that selects a protected name`, () => {
      assert.equal(judged(`{${filterOf(1000)},*?*[n]v}`).verdict, 'secret-read');
    });
  }

  // A regular expression that reads a probe name can try its divisions again, and no count in the hook shows that.
  for (const part of ['*?', '*e', '*[a-z.]']) {
    test(`no regular expression reads a probe name: ${part} many times`, (t) => {
      const filter = `${part.repeat(11)}x`;
      const texts = callsFor(t, RegExp.prototype, 'exec', filter).map((call) => call.arguments[0]);
      assert.ok(texts.includes(filter), 'the regular expressions are not seen');
      assert.deepEqual(texts.filter((text) => PROBES.includes(text)), []);
    });
  }

  test('a run of wildcards costs no more than one wildcard and the read of the run', () => {
    const single = judged('*x').steps;
    const run = judged(`${'*'.repeat(1000)}x`).steps;
    assert.ok(run <= single + 3 * 1000, `${run} counted steps for the run, ${single} for one wildcard`);
  });

  test('denied: a run of wildcards before the end of a protected name', () => {
    assert.equal(judged(`${'*'.repeat(1000)}.local`).verdict, 'secret-read');
  });
});

// The form that was replaced, kept here as the measure of the new one, for a filter with a wildcard and no brace.
const oldRegex = (alt) => {
  let out = '^';
  for (let i = 0; i < alt.length; i++) {
    const ch = alt[i];
    const close = ch === '[' ? alt.indexOf(']', i + 1) : -1;
    if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else if (close !== -1) {
      out += `[${alt.slice(i + 1, close).replace(/^!/, '^')}]`;
      i = close;
    } else out += ch.replace(/[.+^${}()|[\\]/g, '\\$&');
  }
  return new RegExp(`${out}$`);
};
const oldVerdict = (filter) => {
  const alt = filter.toLowerCase();
  if (/^[*?]+$/.test(alt)) return null;
  const literal = alt.slice(0, alt.search(/[*?[]/));
  if (literal.startsWith('.env.')) return 'secret-read';
  if (literal !== '' && ('.env.'.startsWith(literal) || '.secrets'.startsWith(literal))) return 'secret-read';
  let regex;
  try {
    regex = oldRegex(alt);
  } catch {
    return 'secret-read';
  }
  return PROBES.some((probe) => regex.test(probe)) ? 'secret-read' : null;
};

describe('#7983 each filter keeps its verdict', () => {
  const ROWS = [
    ['*', null], ['?*?', null], ['*.example', null], ['*.local', 'secret-read'], ['*.zzq', 'secret-read'],
    ['?env', 'secret-read'], ['?nv', null], ['*.E?V', 'secret-read'], ['*.E?X', null], ['*env*', 'secret-read'],
    ['[.]env', 'secret-read'], ['[a]env', null], ['[!a]env', 'secret-read'], ['[^.]env', null], ['[-.]env', 'secret-read'],
    ['*[a-z]nv', 'secret-read'], ['*[f-z]nv', null],
    // An empty class matches nothing, and its negation matches any character.
    ['*[]', null], ['[]env', null], ['[!]env', 'secret-read'], ['[^]env', 'secret-read'],
    // A bracket that is not closed is a character, and so is a `]` with no bracket before it.
    ['*[env', null], ['*env]', null], ['*[]v]', null],
    // A class that cannot be read is denied, also where no name reaches it.
    ['*[z-a]', 'secret-read'], ['x*[z-a]', 'secret-read'], ['*x[z-a]', 'secret-read'],
    ['*\n', null], ['*🙃', null],
  ];
  for (const [filter, expected] of ROWS) {
    test(`${JSON.stringify(filter)}: ${expected === null ? 'permitted' : 'denied'}`, () => {
      assert.equal(judged(filter).verdict, expected);
      assert.equal(oldVerdict(filter), expected, 'the replaced form');
    });
  }

  test('property: as the regular expression it replaces', () => {
    const PIECES = ['*', '?', '[', ']', '!', '^', '-', '.', 'a', 'e', 'v', 'z', 'q', 'env', 'ENV', '.env', 'secrets', 'local'];
    const filters = fc.tuple(
      fc.constantFrom('', '', '', 'a', '.e', '.env.', 's'),
      fc.constantFrom('*', '?', '['),
      fc.array(fc.constantFrom(...PIECES), { maxLength: 7 }),
    ).map(([literal, wildcard, rest]) => literal + wildcard + rest.join(''));
    const seen = new Set();
    fc.assert(
      fc.property(filters, (filter) => {
        const expected = oldVerdict(filter);
        seen.add(expected);
        assert.equal(judged(filter).verdict, expected, JSON.stringify(filter));
      }),
      { seed: 7983, numRuns: 4000 },
    );
    assert.deepEqual([...seen].sort(), [null, 'secret-read'].sort());
  });
});

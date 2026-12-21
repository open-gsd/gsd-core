// The planner agent files and planner-antipatterns.md are loaded verbatim by the
// planner at runtime; their text is the contract. Per CONTRIBUTING.md exception matrix.
'use strict';

/**
 * #6884 — the planner's grep-gate hygiene rule must filter comments in the
 * language of the file the gate reads, never present the column-0 `#` filter as
 * the general one, and never strip C/C++ preprocessor lines (they are code).
 *
 * The rule lives in two places that must agree: the "Grep gate hygiene"
 * paragraph in both planner copies (agents/ and pi/package-agents/) and the
 * "Comment filter by language" section of planner-antipatterns.md. The
 * per-language filters are executed here against fixtures, so the documented
 * patterns are measured rather than only read.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const {
  SECTION, LANGUAGES, sectionBody, ruleOneExamples, referenceRows, toRegExp,
} = require('./helpers/planner-comment-filter-rows.cjs');
const [SHELL, C_LIKE, SLASH_LANGS, DASH_LANGS] = LANGUAGES;

const ROOT = path.join(__dirname, '..');
const PLANNER = path.join(ROOT, 'agents', 'gsd-planner.md');
const PI_PLANNER = path.join(ROOT, 'pi', 'package-agents', 'gsd-planner.md');

const paragraphOf = (file) => {
  const m = /^\*\*Grep gate hygiene:\*\*.*$/m.exec(fs.readFileSync(file, 'utf8'));
  assert.ok(m, `${file} must carry the Grep gate hygiene paragraph`);
  return m[0];
};

// The one sentence both planner copies carry about the comment filter.
const sentenceOf = (paragraph) => {
  const m = /Prefer the anchored code construct; else use `grep -vE`[^.]*\(Comment filter by language, planner-antipatterns\.md\)\./.exec(paragraph);
  assert.ok(m, `the Grep gate hygiene paragraph must carry the per-language filter sentence: ${paragraph}`);
  return m[0];
};

// The same recipe through the system grep, fixture text on stdin. Null when no
// grep is on PATH (Windows lanes without Git Bash): the in-process check stays.
// The documented recipe pins LC_ALL=C: the filters are byte-class patterns.
const GREP_ENV = { ...process.env, LC_ALL: 'C' };
const grepAvailable = (() => {
  const r = runHook('--version', [], { interpreter: 'grep' });
  return r.outcome === OUTCOME.EXITED && r.exitCode === 0;
})();
const grepKeeps = (pattern, lines) => {
  const r = runHook('-v', ['-E', '-e', pattern], { interpreter: 'grep', input: `${lines.join('\n')}\n`, env: GREP_ENV });
  assert.equal(r.outcome, OUTCOME.EXITED, `grep -vE ${pattern}: ${r.summary}`);
  assert.ok(r.exitCode === 0 || r.exitCode === 1, `grep -vE ${pattern}: exit ${r.exitCode}: ${r.stderr}`);
  const out = splitLines(r.stdout);
  return out[out.length - 1] === '' ? out.slice(0, -1) : out;
};
// The documented recipe: `LC_ALL=C grep -vE '<pattern>' file | grep -c token`, in process.
const countOutsideComments = (pattern, lines, token) => {
  const re = toRegExp(pattern);
  return lines.filter((l) => !re.test(l)).filter((l) => l.includes(token)).length;
};
// The recipe the planner used to prescribe: `grep -v '^#' | grep -c token`.
const countLegacy = (lines, token) => lines.filter((l) => !l.startsWith('#')).filter((l) => l.includes(token)).length;
// The lines the pattern keeps, as `grep -vE` would.
const keptBy = (pattern, line) => (toRegExp(pattern).test(line) ? [] : [line]);

// One fixture per documented row: lines that carry Token only in comments, and
// lines that carry it in code.
const SLASH_COMMENTS = ['// Token', '    // Token indented', '/* Token */', '/**', ' * Token', ' */', ' *'];
// Pointer dereferences start with `*` and are code, not block-comment continuations.
const DEREF_CODE = ['    *Token = 0;', '\t*Token = v;', '*out = Token(x);'];
// `falsePasses` are code lines the filter drops (the count gate passes at 0 though Token is in
// code); `falseFails` are comment or string lines it keeps (counted 1). Both are the limitations
// the section states literally, measured here so the statement cannot drift from the pattern.
const SLASH_FALSE_PASSES = ['/* x */ Token();', '    * Token', '* Token = 0;', '*/ Token'];
const SLASH_FALSE_FAILS = ['x = 1 // Token', 'Token in a block body, no star', '{- Token -}'];
const FIXTURES = {
  [SHELL]: {
    comments: ['# Token', '    # Token indented', '\t# Token tab-indented', '\v# Token vtab', '\f# Token formfeed'],
    code: ['import Token', 'x = Token()', 'require Token', 'my $x = Token;'],
    // A multi-line-string line that begins with the marker is dropped; any other string line is counted.
    falsePasses: ['# Token inside a multi-line string'],
    falseFails: ['x = 1  # Token', '"""Token docstring"""', 'Token inside a multi-line string', '=begin Token'],
  },
  [C_LIKE]: {
    comments: SLASH_COMMENTS,
    code: ['#include "Token.h"', '#define Token 1', 'int Token = 0;', ...DEREF_CODE],
    falsePasses: SLASH_FALSE_PASSES,
    falseFails: SLASH_FALSE_FAILS,
  },
  [SLASH_LANGS]: {
    comments: SLASH_COMMENTS,
    code: ['import a.Token', 'val u = "http://Token"', 'class Token {}', '$Token = 1;', 'let t = Token()', '#[derive(Token)]', ...DEREF_CODE],
    falsePasses: [...SLASH_FALSE_PASSES, '// Token inside a JS template literal'],
    falseFails: [...SLASH_FALSE_FAILS, '# Token php hash comment'],
  },
  [DASH_LANGS]: {
    comments: ['-- Token', '    -- Token indented', '\t-- Token tab-indented', '--[[ Token'],
    code: ['SELECT Token FROM t', 'local x = Token', 'x = Token - 1'],
    falsePasses: [],
    // Inside a Lua block comment every line is counted; only the opening `--[[` line is dropped.
    falseFails: ['Token inside lua block', '{- Token -}', '/* Token */'],
  },
};

describe('#6884 planner grep-gate comment filter: both planner copies', () => {
  const copies = [['agents/gsd-planner.md', PLANNER], ['pi/package-agents/gsd-planner.md', PI_PLANNER]];

  for (const [name, file] of copies) {
    test(`${name} does not present the column-0 # filter as the general comment filter`, () => {
      const paragraph = paragraphOf(file);
      assert.ok(!paragraph.includes("grep -v '^#' | grep -c token"),
        `the recipe must not be prescribed: ${paragraph}`);
      assert.ok(!/Use `grep -v '\^#'/.test(paragraph), `the column-0 filter must not be the prescription: ${paragraph}`);
    });

    test(`${name} points at the per-language section and keeps C/C++ # lines`, () => {
      const sentence = sentenceOf(paragraphOf(file));
      assert.ok(sentence.includes(SECTION));
      assert.ok(sentence.includes('keep C/C++ `#` lines'));
      assert.ok(sentence.includes("file's own comment syntax"));
    });

    test(`${name} prefers the anchored construct and exempts it from the bare-gate ban`, () => {
      const paragraph = paragraphOf(file);
      assert.ok(paragraph.includes('Prefer the anchored code construct'), paragraph);
      assert.ok(paragraph.includes('forbidden, except anchored construct matches'), paragraph);
      assert.ok(paragraph.includes("baseline from the current tree as `[HEAD=<value> EXPECT<op><value>]`"), paragraph);
    });
  }

  test('the two copies carry the identical sentence', () => {
    assert.equal(sentenceOf(paragraphOf(PLANNER)), sentenceOf(paragraphOf(PI_PLANNER)));
  });

  test('the two paragraphs agree after the engine-root token is normalised', () => {
    const norm = (p, root) => p.split(root).join('<ROOT>');
    assert.equal(
      norm(paragraphOf(PLANNER), '@~/.claude/'),
      norm(paragraphOf(PI_PLANNER), '@__GSD_PI_ENGINE_ROOT__/'),
    );
  });
});

describe('#6884 planner-antipatterns.md Comment filter by language', () => {
  test('the section exists, with exactly the rows the fixtures cover', () => {
    const rows = referenceRows();
    assert.deepEqual(rows.map((r) => r.languages), LANGUAGES);
    assert.deepEqual(Object.keys(FIXTURES), LANGUAGES);
  });

  test('the C/C++ row names # lines as code and its pattern never matches a # line', () => {
    const row = referenceRows().find((r) => r.languages.startsWith('C, C++'));
    assert.ok(row, 'a C/C++ row must be present');
    assert.ok(row.note.includes('Never strip `#` lines'), `the C/C++ row must say never strip # lines: ${row.note}`);
    for (const line of ['#include "Token.h"', '#define Token 1', '  #if Token']) {
      assert.deepEqual(keptBy(row.pattern, line), [line], `${row.pattern} must keep the preprocessor line ${line}`);
    }
  });

  test('the shell/Python row allows leading whitespace before #', () => {
    const row = referenceRows().find((r) => r.languages.startsWith('shell'));
    assert.ok(row);
    assert.deepEqual(keptBy(row.pattern, '    # Token'), []);
  });

  test('the section prefers matching the anchored code construct and states the line-filter limit', () => {
    const body = sectionBody();
    assert.ok(body.includes('Prefer the anchored code construct'));
    assert.ok(body.includes('An anchored construct match narrows the count but does not eliminate prose matches'));
    assert.ok(!body.includes('needs no comment filter'));
    assert.ok(body.includes('trailing comment'));
    assert.ok(body.includes('Run every pattern in this section, rule 1 and rule 2, under `LC_ALL=C`'));
    assert.ok(body.includes('Non-ASCII identifiers are therefore not told apart'));
    assert.ok(body.includes('in a `//` language a trailing `// Token` on an import line still counts'));
  });

  test('the section states the SQL/Lua/Haskell row drops only -- lines and counts block comments', () => {
    const body = sectionBody();
    assert.ok(body.includes('The SQL/Lua/Haskell row drops only `--` lines; `/* */` and `{- -}` comments are counted, on one line or many.'));
  });

  test('the section states the limits it cannot filter: HTML/XML, docstrings, spaced dereference', () => {
    const body = sectionBody();
    assert.ok(body.includes('<!-- -->') && body.includes('HTML and XML have no line filter'));
    assert.ok(body.includes('Python docstring'));
    assert.ok(body.includes('`*Token = 0;`'));
  });

  test('the section states the Lua opener, the marker-led string line and the two star false passes', () => {
    const body = sectionBody();
    assert.ok(body.includes('opening `--[[` line is dropped'));
    assert.ok(body.includes('a string line that itself begins with the comment marker'));
    assert.ok(body.includes('`/* x */ Token();`') && body.includes('`    * Token`'));
  });

  test('the star alternative drops only a star followed by space, slash or end of line', () => {
    const row = referenceRows().find((r) => r.languages.startsWith('C, C++'));
    for (const line of [' * x', ' */', ' *', '*/ y']) assert.deepEqual(keptBy(row.pattern, line), [], line);
    for (const line of ['*p = 1;', '    *Token = 0;', '*out = Token(x);']) {
      assert.deepEqual(keptBy(row.pattern, line), [line], line);
    }
  });

  test('the POSIX space class is translated without NBSP or BOM', () => {
    const re = toRegExp('^[[:space:]]*#');
    for (const ch of [' ', '\t', '\v', '\f', '\r']) assert.ok(re.test(`${ch}# x`), JSON.stringify(ch));
    for (const ch of [' ', '﻿']) assert.ok(!re.test(`${ch}# x`), JSON.stringify(ch));
  });

  // Rule 1: an anchored construct match is counted straight, no comment filter. One fixture per
  // example the section gives: comment lines naming the construct (count 0), code lines (count 1),
  // and near misses (count 0). A prose line that itself starts with the construct still counts
  // (the section states this); the comment fixtures hold only marker lines and prose that does not.
  const RULE_ONE = [
    {
      key: 'import',
      comments: [
        '# import Token was removed', '    # from x import Token', '// import Token', ' * import Token',
        '    from this change on, Token is no longer imported', '    the legacy import of Token was removed here',
        'import x # Token removed', 'from a import *  # Token', 'import x  #Token',
      ],
      code: ['import Token', 'from a import Token', '    import a.Token', 'import a.Token', 'from a import (Token)', 'from a import X, Token'],
      misses: ['x = 1', 'important Token', 'import TokenX', 'from a import Tokenizer', 'import a.TokenFactory',
        'import MyToken', 'from a import MyToken', 'import a.SubToken', 'import { MyToken } from "x"', 'import Token$x'],
    },
    {
      key: 'include',
      comments: ['// #include "Token.h" was removed', ' * #include "Token.h"', '/* #include "Token.h" */', '    // #include "Token.h"'],
      code: ['#include "Token.h"', '  #  include"Token.h"', '#include "Token.h" // keep', '#include <Token.h>',
        '#include "sub/Token.h"', '#include <sub/Token.h>', '#import "Token.h"'],
      misses: ['#include "TokenX.h"', '#include <TokenX.h>'],
    },
    {
      key: 'class',
      comments: ['// class Token', ' * class Token was removed', '# class Token', '/* class Token */',
        '    the legacy class Token was removed here', '    an abstract class Token was dropped'],
      code: ['class Token {', 'public final class Token {', '  export abstract class Token', 'export default class Token {',
        'public partial class Token', 'enum class Token {', 'case class Token(x: Int)', 'inner class Token',
        'value class Token(val x: Int)'],
      misses: ['class TokenX {', 'subclass Token', 'class Token_ {', 'class Token$Impl {'],
    },
  ];
  const matchCount = (pattern, lines) => lines.filter((l) => toRegExp(pattern).test(l)).length;
  const grepCount = (pattern, lines) => {
    const r = runHook('-c', ['-E', '-e', pattern], { interpreter: 'grep', input: `${lines.join('\n')}\n`, env: GREP_ENV });
    assert.equal(r.outcome, OUTCOME.EXITED, `grep -cE ${pattern}: ${r.summary}`);
    assert.ok(r.exitCode === 0 || r.exitCode === 1, `grep -cE ${pattern}: exit ${r.exitCode}: ${r.stderr}`);
    return Number(r.stdout.trim());
  };

  describe('rule 1: an anchored construct match skips comment-marker lines and prose that does not start with the construct', () => {
    test('the section gives exactly the examples the fixtures cover, each anchored at line start', () => {
      const examples = ruleOneExamples();
      assert.equal(examples.length, RULE_ONE.length);
      examples.forEach((pattern, i) => {
        assert.ok(pattern.startsWith('^[[:space:]]*'), `example ${i} must be anchored: ${pattern}`);
        assert.ok(pattern.includes(RULE_ONE[i].key), `example ${i} must match the ${RULE_ONE[i].key} fixture: ${pattern}`);
      });
    });

    RULE_ONE.forEach((fixture, i) => {
      test(`example ${fixture.key}: comment lines count 0, code lines count 1, near misses count 0`, () => {
        const pattern = ruleOneExamples()[i];
        assert.equal(matchCount(pattern, fixture.comments), 0, `comments: ${pattern}`);
        for (const line of fixture.code) assert.equal(matchCount(pattern, [line]), 1, `code: ${line}`);
        assert.equal(matchCount(pattern, fixture.misses), 0, `misses: ${pattern}`);
      });

      test(`example ${fixture.key}: the system grep counts the same lines`, { skip: !grepAvailable && 'no grep on PATH' }, () => {
        const pattern = ruleOneExamples()[i];
        assert.equal(grepCount(pattern, fixture.comments), 0, `comments: ${pattern}`);
        assert.equal(grepCount(pattern, fixture.code), fixture.code.length, `code: ${pattern}`);
        assert.equal(grepCount(pattern, fixture.misses), 0, `misses: ${pattern}`);
      });
    });

    test('the unanchored forms the section replaced do count comment lines (why anchoring is required)', () => {
      assert.equal(matchCount('#include "Token\\.h"', ['// #include "Token.h" was removed']), 1);
      assert.equal(matchCount('class Token', ['// class Token', ' * class Token was removed']), 2);
    });
  });

  for (const [languages, fixture] of Object.entries(FIXTURES)) {
    describe(`row: ${languages}`, () => {
      const pattern = () => {
        const row = referenceRows().find((r) => r.languages === languages);
        assert.ok(row, `the reference must carry the row ${languages}`);
        return row.pattern;
      };

      test('a token only in comments is not counted (== 0 passes)', () => {
        assert.equal(countOutsideComments(pattern(), fixture.comments, 'Token'), 0);
      });

      test('a token in code is counted, one line each', () => {
        for (const line of fixture.code) {
          assert.equal(countOutsideComments(pattern(), [line], 'Token'), 1, line);
        }
      });

      test('comments plus one code line count exactly the code line (limit-1, limit, limit+1 comment lines)', () => {
        for (const n of [0, 1, 2]) {
          const lines = [...fixture.comments.slice(0, n), fixture.code[0]];
          assert.equal(countOutsideComments(pattern(), lines, 'Token'), 1, `${n} comment lines`);
        }
      });

      test('the system grep keeps exactly the code lines, and agrees with the in-process filter', {
        skip: !grepAvailable && 'no grep on PATH',
      }, () => {
        const lines = [...fixture.comments, ...fixture.code];
        const kept = grepKeeps(pattern(), lines);
        assert.deepEqual(kept, fixture.code);
        assert.deepEqual(kept, lines.filter((l) => keptBy(pattern(), l).length === 1));
      });

      test('the stated limitations hold: false passes count 0, false fails count 1', () => {
        for (const line of fixture.falsePasses) {
          assert.equal(countOutsideComments(pattern(), [line], 'Token'), 0, `false pass: ${line}`);
        }
        for (const line of fixture.falseFails) {
          assert.equal(countOutsideComments(pattern(), [line], 'Token'), 1, `false fail: ${line}`);
        }
      });

      test('an empty file and a comment-only file count zero', () => {
        assert.equal(countOutsideComments(pattern(), [''], 'Token'), 0);
        assert.equal(countOutsideComments(pattern(), fixture.comments, 'Token'), 0);
      });
    });
  }

  test('the legacy column-0 recipe fails the same fixtures (why the rule changed)', () => {
    const cFixture = FIXTURES[C_LIKE];
    assert.equal(countLegacy(['#include "Token.h"'], 'Token'), 0, 'legacy drops a C include: false pass');
    assert.equal(countLegacy(cFixture.comments.slice(0, 1), 'Token'), 1, 'legacy counts a // comment: false fail');
    assert.equal(countLegacy(['    # Token'], 'Token'), 1, 'legacy counts an indented # comment: false fail');
  });

  test('property: any identifier is counted in code and not in a comment, for every row', () => {
    const rows = referenceRows();
    const slash = ['// ', '/* ', ' * ', '    // '];
    const prefixes = {
      [SHELL]: ['# ', '    # ', '\t# '],
      [C_LIKE]: slash,
      [SLASH_LANGS]: slash,
      [DASH_LANGS]: ['-- ', '    -- ', '--[[ '],
    };
    const deref = [(t) => `    *${t} = 0;`, (t) => `*out = ${t}(x);`, (t) => `\t*${t} = v;`];
    const code = {
      [SHELL]: [(t) => `import ${t}`, (t) => `x = ${t}()`],
      [C_LIKE]: [(t) => `#include "${t}.h"`, ...deref],
      [SLASH_LANGS]: [(t) => `import a.${t}`, ...deref],
      [DASH_LANGS]: [(t) => `SELECT ${t} FROM t`, (t) => `local x = ${t}`],
    };
    fc.assert(fc.property(
      fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{2,8}$/),
      fc.nat(11),
      (token, which) => {
        for (const row of rows) {
          const prefix = prefixes[row.languages][which % prefixes[row.languages].length];
          const make = code[row.languages][which % code[row.languages].length];
          const lines = [`${prefix}${token} is gone`, make(token)];
          if (countOutsideComments(row.pattern, lines, token) !== 1) return false;
        }
        return true;
      },
    ), { numRuns: 40 });
  });
});

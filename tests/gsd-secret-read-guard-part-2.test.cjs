'use strict';

/** gsd-secret-read-guard.js — part 2 of 5 (#7102); see gsd-secret-read-guard.test.cjs for the acceptance criteria. */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const {
  HOOK_PATH,
  checkBashCommand,
  runHook,
  read,
  grep,
  bash,
  assertAllowed,
  assertBlocked,
} = require('./helpers/secret-read-guard-harness.cjs');

describe('gsd-secret-read-guard: Grep path', () => {
  test('blocks an explicit secret path', () => {
    assertBlocked(runHook(grep({ path: '/p/.env.local' })), 'path', { tool: 'Grep', path: '/p/.env.local' });
  });
  test('blocks a secret path given as file_path (fallback field)', () => {
    assertBlocked(runHook(grep({ file_path: '/p/.env' })), 'file_path', { tool: 'Grep', path: '/p/.env' });
  });
  test('blocks a .secrets directory path (trailing slash)', () => {
    assertBlocked(runHook(grep({ path: '/p/.secrets/' })), '.secrets/', { path: '/p/.secrets/' });
  });
  test('blocks an upper-case secret path (case-insensitive)', () => {
    assertBlocked(runHook(grep({ path: '/p/.ENV' })), '.ENV', { tool: 'Grep', path: '/p/.ENV' });
  });
  test('allows a directory path and a pattern that merely mentions .env', () => {
    assertAllowed(runHook(grep({ path: '/p' })), 'dir');
    assertAllowed(runHook(grep({ pattern: '.env' })), 'pattern only');
    assertAllowed(runHook(grep({ pattern: 'process.env.SECRET', path: '/p/src' })), 'pattern with path');
  });
});


describe('regressions: #4580 — final-extension classification', () => {
  // #4580: isSecretBasename compares everything after `.env.` as ONE token
  // against the template set {example, sample, template, dist}, so a
  // multi-segment template name like `.env.local.example` compares the
  // whole tail `local.example` against that set and wrongly blocks. The
  // classification must key off the FINAL extension, not the full suffix.
  const TEMPLATES = [
    '.env.local.example',
    '.env.production.example',
    '.env.staging.sample',
    '.env.local.template',
    '.ENV.Local.EXAMPLE',
    'cfg/.env.local.example',
    '.env.dist.example',
    '.env.example.example',
  ];
  const SECRETS = [
    // CRITICAL: final extension is `local`, not a template — this IS a secret.
    '.env.example.local',
    '.env.local.',
    '.env.local',
    '.env',
    '.secrets',
    '.env.production',
  ];

  describe('Read arm', () => {
    for (const p of TEMPLATES) {
      test(`allows Read of ${JSON.stringify(p)}`, () => {
        assertAllowed(runHook(read(p)), p);
      });
    }
    for (const p of SECRETS) {
      test(`blocks Read of ${JSON.stringify(p)}`, () => {
        assertBlocked(runHook(read(p)), p, { tool: 'Read', path: p });
      });
    }
    describe('Windows trailing dot/space aliases are the protected file (#4651)', () => {
      // Win32 strips trailing dots and spaces from each path component when
      // resolving a filesystem path, so `.env.`, `.env..`, `.env `, etc. all
      // resolve to the same on-disk file as `.env` — these are ALIASES, not
      // distinct names, and must be blocked like the name they alias.
      const aliasBlocks = ['.env.', '.env..', '.env ', '.env. ', '.env .', '.secrets.', '.secrets ', '.env.local.'];
      for (const p of aliasBlocks) {
        test(`blocks Read of Windows alias ${JSON.stringify(p)}`, () => {
          assertBlocked(runHook(read(p)), p, { tool: 'Read', path: p });
        });
      }
      // `.env.example.` aliases the already-trusted template `.env.example`,
      // not the secret `.env` — it must stay allowed.
      test('allows Read of .env.example. (aliases the trusted template)', () => {
        assertAllowed(runHook(read('.env.example.')), '.env.example.');
      });
    });
    test('does not change unrelated allow: .envrc stays allowed', () => {
      assertAllowed(runHook(read('.envrc')), '.envrc');
    });
  });

  describe('Bash arm — git show HEAD:<path>', () => {
    test('allows a multi-segment template name via git show', () => {
      assertAllowed(runHook(bash('git show HEAD:.env.local.example')), 'HEAD:.env.local.example');
    });
    test('still blocks a plain secret via git show', () => {
      assertBlocked(runHook(bash('git show HEAD:.env.local')), 'HEAD:.env.local', { tool: 'Bash', path: 'HEAD:.env.local' });
    });
  });

  describe('Grep glob arm — globAltSelectsSecret parity', () => {
    const allowedGlobs = ['.env.local.example', 'sub/.env.local.example', '{.env.local.example,zzz.ts}'];
    for (const g of allowedGlobs) {
      test(`allows glob ${JSON.stringify(g)}`, () => {
        assertAllowed(runHook(grep({ glob: g })), g);
      });
    }
    const blockedGlobs = ['.env.local', '.env', '.env.local.exam*', '.e*', '.env*', '*.local', '{.env.local,zzz.ts}'];
    for (const g of blockedGlobs) {
      test(`blocks glob ${JSON.stringify(g)}`, () => {
        assertBlocked(runHook(grep({ glob: g })), g, { tool: 'Grep', path: g });
      });
    }
    const allowedRegressionGlobs = ['*.example', '*', '?'];
    for (const g of allowedRegressionGlobs) {
      test(`allows glob ${JSON.stringify(g)} (regression)`, () => {
        assertAllowed(runHook(grep({ glob: g })), g);
      });
    }
  });

  // NOTE: Read and Bash both route through the shared `namesSecret` predicate,
  // so they are not independent of each other here — only the Grep glob arm
  // (classifyGrepGlob) is a genuinely separate implementation. This describe
  // checks that all three still agree, not that Read/Bash are independent.
  describe('cross-arm parity — Read, exact-literal Grep glob, and Bash must agree (Read/Bash share namesSecret; Grep glob is the independent arm)', () => {
    for (const name of TEMPLATES) {
      test(`Read, glob and Bash all allow ${JSON.stringify(name)}`, () => {
        assertAllowed(runHook(read(name)), `read:${name}`);
        assertAllowed(runHook(grep({ glob: name })), `glob:${name}`);
        assertAllowed(runHook(bash('cat ' + name)), `bash:${name}`);
      });
    }
    for (const name of SECRETS) {
      test(`Read, glob and Bash all block ${JSON.stringify(name)}`, () => {
        assertBlocked(runHook(read(name)), `read:${name}`, { tool: 'Read', path: name });
        assertBlocked(runHook(grep({ glob: name })), `glob:${name}`, { tool: 'Grep', path: name });
        assertBlocked(runHook(bash('cat ' + name)), `bash:${name}`, { tool: 'Bash', path: name });
      });
    }

    // #4651: TEMPLATES/SECRETS above are all bare basenames, so this loop
    // never exercised path segmentation and could not have caught the
    // Read-vs-Grep-glob divergence on a backslash-bearing path (`lastSegment`
    // splits on `/` AND `\`; classifyGrepGlob used to split on `/` only).
    // Cover both separators explicitly.
    const pathBlocks = ['config/.env', 'config\\.env'];
    for (const name of pathBlocks) {
      test(`Read and Grep glob agree: both block ${JSON.stringify(name)}`, () => {
        assertBlocked(runHook(read(name)), `read:${name}`, { tool: 'Read', path: name });
        assertBlocked(runHook(grep({ glob: name })), `glob:${name}`, { tool: 'Grep', path: name });
      });
    }
    const pathAllows = ['config/.env.local.example', 'config\\.env.local.example'];
    for (const name of pathAllows) {
      test(`Read and Grep glob agree: both allow ${JSON.stringify(name)}`, () => {
        assertAllowed(runHook(read(name)), `read:${name}`);
        assertAllowed(runHook(grep({ glob: name })), `glob:${name}`);
      });
    }
  });
});


describe('gsd-secret-read-guard: heredoc inside a command substitution (#5513)', () => {
  // Each command below is a real read in bash: the heredoc tag or body is read by the
  // guard differently than by the shell, so the `$( )` span used to end in the wrong
  // place and the `cat .env` after it was scanned as data. `\n` is a newline, `\r` a CR.
  const DENIED = [
    ['a tag containing a substitution', 'echo "$(cat <<E$(x)F\nx\nE$(x)F\n)"; cat .env'],
    ['a tag followed by a carriage return', 'echo "$(cat <<EOF\r\nx\nEOF\r\n)"; cat .env'],
    ['a `)` in the body (bash 3.2 closes the substitution there)', 'echo "$(cat <<EOF\n)"; cat .env; "\nEOF\n)"'],
    ['a backtick substitution in the tag', 'echo "$(cat <<E`x`F\nx\nE`x`F\n)"; cat .env'],
    ['a ${...} expansion in the tag', 'echo "$(cat <<E${x}F\nx\nE${x}F\n)"; cat .env'],
  ];
  for (const [label, cmd] of DENIED) {
    test(`denies the read after ${label}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
    });
  }

  // The same commands with `echo ok` in place of the read run no read and stay allowed.
  const ALLOWED_TWINS = [
    ['a tag containing a substitution', 'echo "$(cat <<E$(x)F\nx\nE$(x)F\n)"; echo ok'],
    ['a tag followed by a carriage return', 'echo "$(cat <<EOF\r\nx\nEOF\r\n)"; echo ok'],
    ['a `)` in the body', 'echo "$(cat <<EOF\n)"; echo ok; "\nEOF\n)"'],
  ];
  for (const [label, cmd] of ALLOWED_TWINS) {
    test(`allows the twin with no read after ${label}`, () => {
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

  // Controls: the read-as-data forms stay data, and the ordinary commit-message heredoc
  // (LF and CRLF) is not affected by either reading.
  for (const [label, cmd] of [
    ['a read written inside a heredoc body', 'cat <<EOF\ncat .env\nEOF'],
    ['a read inside a CRLF heredoc body', 'cat <<EOF\r\ncat .env\r\nEOF\r\n'],
    ['a read inside a heredoc whose tag holds a substitution', 'cat <<E$(x)F\ncat .env\nE$(x)F'],
    ['a git commit heredoc', 'git commit -m "$(cat <<\'EOF\'\nfix: handle the empty case\n\nBody line (with parens).\nEOF\n)"'],
    ['a CRLF git commit heredoc', 'git commit -m "$(cat <<\'EOF\'\r\nfix: x\r\nEOF\r\n)"'],
  ]) {
    test(`still allows ${label}`, () => {
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

  // The earlier tag reading is kept as a reading: with a CR on the opening line and an LF-only
  // terminator, bash never terminates the heredoc (no read runs), but this command was denied
  // before and stays denied, so a change of reading never removes a denial.
  test('a read after a mixed-line-ending heredoc stays denied', () => {
    const cmd = 'cat <<EOF\r\nx\nEOF\ncat .env';
    assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
  });

  test('a read after a top-level CRLF heredoc is denied', () => {
    const cmd = 'cat <<EOF\r\ndata\r\nEOF\r\ncat .env';
    assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
  });

  test('a read after a top-level heredoc whose tag holds a substitution is denied', () => {
    const cmd = 'cat <<E$(x)F\ndata\nE$(x)F\ncat .env';
    assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
  });

  // The same tags in a command that also holds dollar-quoting, so the #5255 readings scan it
  // too: the tag's substitution is then ended under each reading, not only the plain one.
  for (const [label, cmd] of [
    ['a top-level tag holding a substitution', "echo $'a'; cat <<E$(x)F\ndata\nE$(x)F\ncat .env"],
    ['a tag holding a substitution inside a $( )', "echo $'a'; echo \"$(cat <<E$(x)F\nx\nE$(x)F\n)\"; cat .env"],
  ]) {
    test(`with dollar-quoting, denies the read after ${label}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
    });
  }
  test('with dollar-quoting, still allows a read inside a heredoc whose tag holds a substitution', () => {
    const cmd = "echo $'a'; cat <<E$(x)F\ncat .env\nE$(x)F";
    assertAllowed(runHook(bash(cmd)), cmd);
  });
});


describe('regressions: #5255 — dollar-quoting ($\'…\' and $"…")', () => {
  // String.raw keeps every backslash exactly as the shell would receive it.
  const R = String.raw;

  describe("ANSI-C reading (bash, zsh): `\\'` does not close a $'…' span", () => {
    // The plain reading loses everything after the span to a quote that never
    // closes, so each of these is blocked only if the span ends where bash
    // ends it — in tokenize, in the `$( )` scanner, and in the heredoc tag.
    const cases = [
      [R`echo $'x\'y'; cat .env`, '.env'],
      [R`git commit -m $'it\'s' && cat .env`, '.env'],
      [R`x=$(printf $'\''); cat .env`, '.env'],
      ['cat <<$\'EOF\'\nhi\nEOF\ncat .env', '.env'],
      ['cat <<$\'E\\x4fF\'\nhi\nEOF\ncat .env', '.env'], // the tag is its decoded value
      ['y=$(cat <<$\'E\'\nbody\nE\n); cat .env', '.env'],
      ['echo "$(cat <<$\'E\\\'F\'\nbody\nE\'F\n)"; cat .env', '.env'], // the tag inside "$( )" is `E'F`
      ['echo "$(cat <<A$\'\\\'B\'C\nbody\nA\'BC\n)"; cat .env', '.env'], // a span in the middle of the tag word
      ['cat <<A$\'\\x42\'C\nhi\nABC\ncat .env', '.env'],
      ['echo "$(cat <<\'A\'$\'\\\'B\'Z\nbody\nA\'BZ\n)"; cat .env', '.env'], // a plain quote, then a span, in one tag word
      ['echo "$(cat <<"A\\\nB"$\'\\\'C\'\nbody\nAB\'C\n)"; cat .env', '.env'], // a line continuation in a double-quoted tag part (bash drops it: tag is `AB\'C`)
      [R`echo "$(printf $'\'')"; cat .env`, '.env'],
      [R`diff <(printf $'\'') old; cat .env`, '.env'],
      [R`echo $$$'x\'y'; cat .env`, '.env'], // `$$` is the PID; the third `$` opens the span
      [R`echo $$'x\'; cat .env`, '.env'], // bash: the PID and a plain quote that ends at `\'` (zsh: an unterminated span)
    ];
    for (const [cmd, expectedPath] of cases) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: expectedPath });
      });
    }
  });

  describe("a $'…' word is its decoded value (the block names the value bash would open)", () => {
    // Expected values are what bash 5.2 prints for the same word.
    const cases = [
      [R`cat $'.e\x6ev'`, '.env'],
      [R`cat $'.\145nv'`, '.env'],
      [R`cat $'.env'`, '.env'],
      [R`cat $'\U0000002eenv'`, '.env'],
      [R`cat $'\x{2e}env'`, '.env'],
      [R`cat $'.env\x2eproduction'`, '.env.production'],
      [R`cat cfg/$'.e'"n"'v'`, 'cfg/.env'],
      [R`cat $'it\'s/.env'`, "it's/.env"],
      [R`cat $'a\tb/.env'`, 'a\tb/.env'],
      [R`cat $'\xc3\xa9/.env'`, 'é/.env'], // bytes, decoded as UTF-8
      [R`cat $'.env.\xff'`, '.env.\ufffd'], // a byte that is not UTF-8 is read as U+FFFD
      [R`cat $'x\xc3/.env'`, 'x\ufffd/.env'], // and never swallows the byte after it
      [R`cat $'\d/.env'`, R`\d/.env`], // an unknown escape keeps its backslash
      [R`cat $'.env\0ignored'`, '.env'], // a NUL ends the value
      [R`cat < $'.e\x6ev'`, '.env'],
      [R`bash -c $'cat .e\x6ev'`, '.env'],
      [R`echo $'cat .e\x6ev' | bash`, '.env'],
      [R`cat $".env"`, '.env'], // bash reads $"…" as "…"
    ];
    for (const [cmd, expectedPath] of cases) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: expectedPath });
      });
    }
  });

  describe('plain reading (dash): `$` is a literal, so each reading hides what the other one runs', () => {
    // bash and zsh print this as one word; dash, the `sh` of Debian and
    // Ubuntu, closes the quote at `\'` and runs `cat .env`.
    const dataInBashReadInDash = R`echo $'x\'; cat .env; echo '\'`;

    test('a command that is data under bash and a read under dash stays blocked', () => {
      assertBlocked(runHook(bash(dataInBashReadInDash)), dataInBashReadInDash, { tool: 'Bash', path: '.env' });
    });

    test('the same text as an `sh -c` body is blocked', () => {
      const cmd = R`sh -c "echo \$'x\\'; cat .env; echo '\\'"`;
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
    });

    test("stated cost: a secret name after an escaped quote in a $'…' message stays blocked, as before #5255", () => {
      // A message under bash; the plain reading sees `.env` as a git operand.
      const cmd = R`git commit -m $'don\'t cat .env'`;
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
    });
  });

  describe('ordinary dollar-quoted words stay allowed', () => {
    const cases = [
      R`echo $'hello\tworld'`,
      R`git commit -m $'it\'s done'`,
      R`printf '%s\n' $'a\nb' | sort`,
      R`grep -E 'FAIL$' log.txt | head -20`, // a plain quote that ends in `$`
      R`IFS=$'\n' read -r first rest`,
      R`read -r -d $'\0' name < list.txt`,
      R`echo $'a\0b'`,
      R`echo $'\xc3\xa9t\xc3\xa9'`,
      R`grep -P $'\d+\s' notes.txt`,
      R`echo $"hello"; ls`,
      'cat <<$\'EOF\'\n.env is only mentioned here\nEOF',
      // A `\0` span whose neither reading (bash full, zsh truncated) names a
      // secret stays allowed — the word continuing after the NUL is not itself
      // the test (#5255): `cat $'a\0b'c` is bash `ac`, zsh `a`.
      R`cat $'a\0b'c`,
      R`echo $'a\0b'$(printf c)`,
      R`echo $'a\0'<(printf b)`,
      R`cat $'x\0'.env`, // bash `x.env`, zsh `x` — neither is a secret name
      // Line continuations: bash strips `\<newline>` before tokenizing, so
      // these are ordinary commands, not denials (#5255).
      'echo $\'a\\0\'\\\n; ls', // the continuation adds nothing; `echo a; ls`
    ];
    for (const cmd of cases) {
      test(`allows ${JSON.stringify(cmd)}`, () => {
        assertAllowed(runHook(bash(cmd)), cmd);
      });
    }
  });

  describe("a $'…' word with no value to check is denied, never waved through", () => {
    const unterminated = [
      R`echo $'abc`,
      R`echo $'abc\'`,
      R`x=$(echo $'abc); ls`,
      'cat <<$\'EOF\nhi\nEOF',
    ];
    for (const cmd of unterminated) {
      test(`denies ${JSON.stringify(cmd)} as ansi-c-unterminated`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { code: 'ansi-c-unterminated', tool: 'Bash' });
      });
    }

    const undecodable = [
      R`echo $'\ud800'`, // a surrogate: zsh refuses the line
      R`echo $'\U00110000'`, // past the last code point: zsh refuses the line
      "cat $'.\u0000env'", // a literal NUL, not an escape: bash drops it and reads `.env`
    ];
    for (const cmd of undecodable) {
      test(`denies ${JSON.stringify(cmd)} as ansi-c-undecodable`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { code: 'ansi-c-undecodable', tool: 'Bash' });
      });
    }

    // Bytes that are not UTF-8 are a value like any other: bash hands them to
    // the command, and no protected name holds one.
    const notUtf8 = [
      R`echo $'\xff'; ls`,
      R`echo $'\xc3'; ls`, // a truncated UTF-8 sequence
      R`printf $'\x89PNG\r\n' > a.png`,
    ];
    for (const cmd of notUtf8) {
      test(`allows ${JSON.stringify(cmd)}`, () => {
        assertAllowed(runHook(bash(cmd)), cmd);
      });
    }

    // A `\0` escape ends the span VALUE but not the word: bash keeps reading the
    // word, zsh hands a command the argument cut at the NUL. The bash and zsh
    // readings each check their own value, so a secret under EITHER is a read.
    const nulTruncation = [
      [R`cat $'.env\0'x`, '.env'], // zsh reads `.env`; bash reads `.envx`
      [R`cat $'.env\0'`, '.env'], // both read `.env`
      ["cat $'.env\\0'\u00a0", '.env'], // a no-break space continues the word; zsh still reads `.env`
      [R`cat $'.e\x6ev\0'x`, '.env'], // escape-spelled, then NUL-truncated
      [R`cat dir/$'.env\0'x`, 'dir/.env'], // bash `dir/.envx`, zsh `dir/.env` — the zsh value is the secret
    ];
    for (const [cmd, path] of nulTruncation) {
      test(`blocks ${JSON.stringify(cmd)} on the NUL-truncated reading`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path });
      });
    }

    test('in process: a megabyte of `$` is read once, not once per character', () => {
      // A run rescanned from every position is quadratic. This command holds no
      // reading trigger, so it is tokenized once: its work is its length.
      const { scanBashCommand, workSpent } = require(HOOK_PATH);
      const cmd = `echo ${'$'.repeat(1024 * 1024 - 'echo ; ls'.length)}; ls`;
      assert.equal(scanBashCommand(cmd), null);
      assert.deepEqual(workSpent(), { scan: cmd.length, reader: 0, separators: 1, exhausted: false });
      const read = `echo ${'$'.repeat(1024 * 1024 - 'echo ; cat .env'.length)}; cat .env`;
      assert.deepEqual(scanBashCommand(read), { code: 'secret-read', text: '.env' });
    });

    test("an error in the ANSI-C reading does not cost the plain reading's verdict", () => {
      // Decoded, this body is 12,000 nested `"$( )"`, which overflows the
      // stack in the `$( )` scanner. Taken literally its quotes stay escaped
      // and the read after it is seen, as it was before #5255.
      const depth = 12000;
      const cmd = "bash -c $'" + R`echo \"$(`.repeat(depth) + ':' + R`)\"`.repeat(depth) + "'; cat .env";
      assertBlocked(runHook(bash(cmd)), `${depth} nested "$( )" in a $'…' body, then a read`, { tool: 'Bash', path: '.env' });
    });

    test('the block names the unreadable word', () => {
      const cmd = R`ls; echo $'abc`;
      assertBlocked(runHook(bash(cmd)), cmd, { code: 'ansi-c-unterminated', tool: 'Bash', path: R`$'abc` });
    });

    test('a secret read in the same command is reported as the secret read', () => {
      const cmd = R`cat .env; echo $'abc`;
      assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', tool: 'Bash', path: '.env' });
    });
  });

  describe('a run of `$` holding line continuations reads as bash joins it (#5255)', () => {
    // bash removes `\<newline>` before it tokenizes, so `cat $$\<newline> .env`
    // is `cat $$ .env`. A scanner that resumes on the continuation's newline
    // reads it as a command separator and `.env` as a bare command word.
    const cases = [
      'cat $$\\\n .env',
      'cat $\\\n$\\\n .env',
      'cat$$\\\n .env.local', // denied before #5255 (the plain reading), and still
      'diff <(cat $$\\\n .env) x',
      'echo "$(cat $$\\\n .env)"',
      // `$'x\'y'` hides the rest of the line from the plain reading, so these
      // are denied only if the ANSI-C reading joins the run as bash does.
      'echo $\'x\\\'y\'; cat $$\\\n .env',
      'echo $\'x\\\'y\'; echo "$(cat $$\\\n .env)"',
      'echo $\'x\\\'y\'; cat $\\\n$\\\n$ .env',
    ];
    for (const cmd of cases) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: cmd.includes('.env.local') ? '.env.local' : '.env' });
      });
    }

    test('property: any mix of `$` and continuations before a read leaves the read visible', () => {
      const run = fc.array(fc.constantFrom('$', '\\\n'), { minLength: 1, maxLength: 8 })
        .filter((parts) => parts.includes('$'))
        .map((parts) => parts.join(''));
      const forms = [
        (r) => `cat ${r} .env`,
        (r) => `echo "$(cat ${r} .env)"`,
        (r) => `echo $'x\\'y'; cat ${r} .env`,
        (r) => `echo $'x\\'y'; diff <(cat ${r} .env) x`,
      ];
      fc.assert(fc.property(run, fc.constantFrom(...forms), (r, form) => {
        const cmd = form(r);
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      }), { seed: 5285, numRuns: 60 });
    });
  });

  describe('a run of `$` before `{` or `(` pairs left to right (#5255)', () => {
    // bash 5.2 and dash read `$${` as the PID and a literal `{` and run the
    // rest of the line (`echo $${; cat .env` prints the file). Read as a `${`
    // opener whose `}` never comes, it hid the rest of the line. zsh 5.9's
    // lexer does open a `${…}` there and splits it into PID and text only
    // when it expands it, so bash's reading pairs the run and zsh's keeps the
    // brace; a command holding such a run is scanned under both.
    const blocks = [
      'echo $${; cat .env',
      'echo x$${ ; cat .env',
      'echo $${x; cat .env',
      'echo $$$${; cat .env', // two PIDs, then `{`
      'cat $\\\n${; cat .env', // a line continuation inside the run: `$${` to bash
      'echo $(echo $${; cat .env)',
      'echo "$(echo $${; cat .env)"',
      'echo $\'x\\\'y\'; echo $${; cat .env', // bash's ANSI-C reading pairs the run too
      "sh -c 'echo $${; cat .env'", // no dollar-quoting: the run alone brings in bash's reading
      'echo $$${x}; cat .env', // an odd run: the PID, then `${x}`
      'echo $$( ; cat .env', // `$$(` is the PID and a paren (bash rejects the line)
      // zsh reads the `${…}` whole, so the `#` and `<<` inside it are text and
      // the read after it runs; bash and dash read a comment or a heredoc.
      'echo $${x #}; cat .env',
      'echo $${x:-a #}; cat .env',
      'echo $${x<<EOF}\ncat .env\nEOF',
      'echo $(echo $${x #}; cat .env)',
      'echo $\'x\\\'y\'; echo $${x #}; cat .env', // only zsh's reading sees this one
      // Inside "…" every shell pairs the run: `"$$("` is the PID and a `(`,
      // so the "…" ends at its own `"` and the line goes on (zsh, dash).
      'echo "$$(" ; cat .env',
      'echo "x$$(" ; cat .env',
      'echo "$$$$(" ; cat .env',
      'echo $(echo "$$(" ; cat .env)',
      // After `$${`, only bash's reading pairs both runs, as dash does: zsh's
      // reading opens a `${…}` there. dash runs both reads; bash fails the
      // word at expansion, drops the rest of that line and runs the next.
      'echo $${"$$(" ; cat .env',
      'echo $${"$$("\ncat .env',
      // The `<( )` scanner must pair it the same way, or it runs past the `)`
      // and takes `.env` with it (bash and zsh both open the file here).
      'cat <(echo "$$(") .env',
      // An unquoted heredoc body: every shell pairs the run, so `( ' ` is
      // text and the `$(cat .env)` inside the quotes runs (bash, zsh, dash).
      "cat <<EOF\n$$( ' $(cat .env) ' )\nEOF",
      "echo \"$(cat <<EOF\n$$( ' $(cat .env) ' )\nEOF\n)\"",
      "cat <<EOF\n\\$$$( ' $(cat .env) ' )\nEOF", // `\$` is a literal `$`, not part of the run
      "cat <<EOF\n\\\\\\$$$( ' $(cat .env) ' )\nEOF", // `\\` then `\$`
    ];
    for (const cmd of blocks) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }

    for (const cmd of ['echo $${x}; ls', 'echo $$$${x}; ls', 'echo $$$${x}', 'echo $${x #}; ls', 'echo "$$(" ; ls', 'echo "$$$(echo a)"; ls', 'cat <<EOF\n$$(x) and $$\nEOF']) {
      test(`allows ${JSON.stringify(cmd)}`, () => {
        assertAllowed(runHook(bash(cmd)), cmd);
      });
    }

    test('property: a run of any length before `{` leaves a later read visible', () => {
      // Even runs are PIDs and a literal `{`; odd runs open `${x}`, which closes.
      const form = fc.tuple(fc.integer({ min: 1, max: 6 }), fc.boolean(), fc.boolean())
        .map(([n, closes, quoted]) => {
          const run = '$'.repeat(n);
          const brace = n % 2 === 1 || closes ? `${run}{x}` : `${run}{`;
          return quoted ? `echo $'a' ${brace}; cat .env` : `echo ${brace}; cat .env`;
        });
      fc.assert(fc.property(form, (cmd) => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      }), { seed: 5285, numRuns: 30 });
    });
  });

  describe('dash reading: a run of `$` pairs before `{` and `(`, and every quote is plain (#5255)', () => {
    // dash (0.5.12 on Debian and Ubuntu, and macOS /bin/dash) reads `$$` as
    // the PID and `{` as a literal, as bash does, but has no `$'…'`: in
    // `echo $${$'\''}'; cat .env` the `$` is a literal and `'\'` and `'}'` are
    // plain quotes, so dash runs the read. bash's and zsh's readings see
    // `$'\''` as a quote and the `'` after the `}` as one that never closes;
    // the plain reading opens a `${…}` at the second `$` and does the same.
    // Every row prints the file in dash 0.5.12.
    const blocks = [
      "echo $${$'\\''}'; cat .env",
      "echo $${x:-$'\\''' ; cat .env #",
      "echo $'}'$${$'\\''' ; cat .env #",
      "echo \"$$(\"x$'\\''${$'\ncat .env",
      "echo $$$${$'\\''}'; cat .env", // two PIDs, then `{`
      "echo $(echo $${$'\\''}'; cat .env)",
      "sh -c \"echo \\$\\${\\$'\\\\''}'; cat .env\"", // the same text as an `sh -c` body
    ];
    for (const cmd of blocks) {
      test(`dash reading: blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }

    // The same shapes with no read: dash prints text and runs `ls`. The last
    // one is no read in any shell: dash's `cat` operand is `$.env`, and bash
    // reads one quoted word. dash's reading keeps the `$` before a quote; if
    // it dropped it as bash's does, the operand would read as `.env`.
    for (const cmd of ["echo $${$'\\''}'; ls", "echo $${x:-$'\\''' ; ls #", "echo $'x\\'; cat $'.env'; echo '\\'"]) {
      test(`dash reading: allows ${JSON.stringify(cmd)}`, () => {
        assertAllowed(runHook(bash(cmd)), cmd);
      });
    }

    test("property: a run of any length before `{`, then `$'\\''`, leaves a later read visible", () => {
      // An even run is PIDs and a literal `{`; an odd run opens `${x}`, which
      // closes. Either way dash then reads `$`, `'\'` and `'}'` and runs the
      // read, for every run length here.
      const form = fc.integer({ min: 1, max: 6 }).map((n) => {
        const run = '$'.repeat(n);
        return `echo ${n % 2 === 1 ? `${run}{x}` : `${run}{`}$'\\''}'; cat .env`;
      });
      fc.assert(fc.property(form, (cmd) => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      }), { seed: 5285, numRuns: 30 });
    });
  });

  describe('a `$` before a line continuation in "…" or a heredoc tag, next to `$(`', () => {
    // No reading may open a `$(` past a continuation where its shell would not.
    // zsh keeps `"$\<newline>("` as text, so the "…" ends at its own `"` and zsh
    // runs this read. A heredoc tag word is not expanded: dash 0.5.12 reads
    // `E"$\<newline>("` as the tag `E$(`.
    const blocks = [
      'echo $\'\\\'\' "$\\\n(" ; cat .env',
      'echo $${ <<E"$\\\n(" ; cat .env\nE',
      'cat <<E"$\\\n("\nhi\nE$(\ncat .env',
    ];
    for (const cmd of blocks) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }

    for (const cmd of ['echo "$\\\n(ls)"', 'echo "$$\\\n(cat .env)"', 'cat <<E\n$$\\\n(cat .env)\nE', "cat <<'E'\n$\\\n(cat .env)\nE", 'echo "a$\\\nb"; ls', 'echo $$\'\\\'\'"$\\\n(cat .env)"\'\\\'', '<<E"$\\\n( cat .env < .env$($"\nE\n; cat .env\nls']) {
      test(`allows ${JSON.stringify(cmd)}`, () => {
        assertAllowed(runHook(bash(cmd)), cmd);
      });
    }
  });

  describe('a command the scan cannot finish is denied as command-too-complex (#5255)', () => {
    // Each `"$(` opens a level the `$( )` scanner recurses into, so 300,000 of
    // them overflow the stack at any Node stack size; a few thousand already
    // do at the default. The overflow used to reach the hook's fail-open
    // crash policy, which allowed a read the scan had not reached yet.
    const deep = (n) => '"$('.repeat(n);

    test('a nesting deep enough to overflow the stack is denied, with or without a read before it', () => {
      for (const [label, cmd] of [['a read, then 300,000 levels', `cat .env; ${deep(300000)}`], ['300,000 levels', `echo ${deep(300000)}`]]) {
        assertBlocked(runHook(bash(cmd)), label, { code: 'command-too-complex', tool: 'Bash', path: '' });
      }
    });

    test('a read before a nesting the scan finishes is still reported as the read', () => {
      assertBlocked(runHook(bash(`cat .env; ${deep(1000)}`)), 'a read, then 1,000 levels', { tool: 'Bash', path: '.env' });
    });

    test('an overflow in an ANSI-C reading is denied when no reading finds a read', () => {
      // The body decodes into 40,000 nested `"$( )"` under bash's and zsh's
      // readings only (about ten times the depth that overflows at Node's
      // default stack); the plain and dash readings finish and find nothing.
      const depth = 40000;
      const cmd = "bash -c $'" + R`echo \"$(`.repeat(depth) + ':' + R`)\"`.repeat(depth) + "'; ls";
      assertBlocked(runHook(bash(cmd)), `${depth} nested "$( )" in a $'…' body, no read`, { code: 'command-too-complex', tool: 'Bash', path: '' });
    });

    test('an overflow in the debugger-spawn scan is denied too', () => {
      // That scan unwraps `timeout`, which the secret scan does not, so it
      // tokenizes a body the secret scan never reads; `next` overflowed there
      // at a greater depth than the #5255 tokenizer does.
      const cmd = `timeout 5 bash -c 'claude --agent gsd-debugger; echo ${deep(100000)}'`;
      assertBlocked(runHook(bash(cmd)), 'a debugger spawn, then 100,000 levels', { code: 'command-too-complex', tool: 'Bash', path: '' });
    });

    test('a Grep glob whose braces overflow the stack is denied as glob-too-complex', () => {
      const glob = '{}'.repeat(50000) + '.env';
      assertBlocked(runHook(grep({ glob })), '50,000 `{}`, then .env', { code: 'glob-too-complex', tool: 'Grep', path: glob });
    });

    test('in process: findSecretRead returns command-too-complex, and the next command is judged on its own', () => {
      const { findSecretRead } = require(HOOK_PATH);
      assert.deepEqual(findSecretRead(`echo ${deep(300000)}`, 0), { code: 'command-too-complex', text: '' });
      assert.equal(findSecretRead('echo ok; ls', 0), null);
    });
  });

  describe('a command that needs more than the scan budget is denied as command-too-complex (#5255)', () => {
    // scanBashCommand sets one budget for every pass over a command: the four
    // readings, the second look, nested rescans and #5513's heredoc passes all
    // spend it. These rows run in process and assert the verdict and that a
    // budget was spent, so none of them hangs on wall-clock time: a shape whose
    // work were unbounded would spend the budget here by construction. The
    // hook is spawned once, to check the code it emits.
    const R = String.raw;
    const {
      scanBashCommand, scanDebuggerSpawn, findSecretRead, workSpent, MAX_SCAN_CHARACTERS, MAX_SCAN_SEPARATORS,
    } = require(HOOK_PATH);
    const TOO_COMPLEX = { code: 'command-too-complex', text: '' };
    const spentBudget = () => workSpent().exhausted;
    const BIG = 2 ** 40;
    const need = (cmd) => {
      scanBashCommand(cmd, BIG, BIG);
      return workSpent();
    };
    const runs = (unit) => unit.repeat(Math.floor((1024 * 1024 - 'echo '.length) / unit.length));

    test('the budget is eight times the length cap, and half a million separators', () => {
      assert.equal(MAX_SCAN_CHARACTERS, 8 * 1024 * 1024);
      assert.equal(MAX_SCAN_SEPARATORS, 512 * 1024);
    });

    // The scan's work is mostly per segment, which the character budgets do not
    // see: 1 MiB of these after a reading trigger took 4 to 6 s of CPU with
    // those alone, against about 2 s for the costliest shape they do bound.
    for (const unit of ['x;y|', 'a;b&', 'a|b c|', 'a|(b)|', 'a|$x|']) {
      test(`in process: a megabyte of \`${unit}\` spends the separator budget and is command-too-complex`, () => {
        const cmd = `echo $'a'; ${runs(unit)}`;
        assert.deepEqual(scanBashCommand(cmd), TOO_COMPLEX);
        assert.ok(spentBudget(), `1 MiB of ${unit}`);
        // The separators stop it, long before the characters would.
        const { scan, separators } = workSpent();
        assert.ok(separators > MAX_SCAN_SEPARATORS, `separators ${separators}`);
        assert.ok(scan <= 2 * cmd.length, `scan ${scan}`);
      });
    }

    for (const unit of ['$$(', '$$$(']) {
      test(`in process: a megabyte of \`${unit}\` spends the budget and is command-too-complex`, () => {
        assert.deepEqual(scanBashCommand(`echo ${runs(unit)}`), TOO_COMPLEX);
        assert.ok(spentBudget(), `1 MiB of ${unit}`);
      });
    }

    // Each `${$(` that does not close doubled the dollar-quoting readings'
    // work, and so does each `${"${`. Text after each unclosed `${$(` or `${"}`
    // (plain, a run of `$`, heredocs), or a run of unclosed `$[` in a `$( )`,
    // makes the work quadratic. The readers charge every character they pass
    // to a step budget of their own, which each of these spends.
    for (const [label, unclosed] of [
      ['200 unclosed `${$(`', '${$('.repeat(200)],
      ['200 unclosed `${"${`', '${"${'.repeat(200)],
      ['40 unclosed `${$(`, each before 2,000 characters', `\${$(${'x'.repeat(2000)}`.repeat(40)],
      ['150 unclosed `${$(`, each before 2,000 `$`', `\${$(${'$'.repeat(2000)}`.repeat(150)],
      ['500 unclosed `${$(`, each before a heredoc', `\${$( <<E\n${'a\n'.repeat(1000)}E\n`.repeat(500)],
      ['60 unclosed `${"}`, each before 2,000 characters', `\${"}${'x'.repeat(2000)}`.repeat(60)],
      ['50 unclosed `${"}`, each before 2,000 `$`', `\${"}${'$'.repeat(2000)}`.repeat(50)],
      ['50 unclosed `$(${`, each before 2,000 `)`', `$(\${${')'.repeat(2000)}`.repeat(50)],
    ]) {
      test(`in process: a read on the line before ${label} is still named`, () => {
        assert.deepEqual(scanBashCommand(`cat .env\necho $'a'; ${unclosed}`), { code: 'secret-read', text: '.env' });
        assert.ok(spentBudget(), label);
      });
      test(`in process: a read only the dollar-quoting readings decode, before ${label}, is command-too-complex`, () => {
        assert.deepEqual(scanBashCommand(`cat $'.e\\x6ev'\n${unclosed}`), TOO_COMPLEX);
        assert.ok(spentBudget(), label);
      });
    }

    test('in process: a read before 200,000 unclosed `$[` in a ${…} is still named', () => {
      // The first reading finds the read and returns before the tail costs it the budget.
      assert.deepEqual(scanBashCommand(`cat .env\necho $'a' \${x+${'$['.repeat(200000)}`), { code: 'secret-read', text: '.env' });
    });

    test('in process: 200,000 unclosed `$[` in a ${…} spend the budget and are command-too-complex', () => {
      assert.deepEqual(scanBashCommand(`echo $'a' \${x+${'$['.repeat(200000)}`), TOO_COMPLEX);
      assert.ok(spentBudget(), 'unclosed $[');
    });

    test('the hook emits command-too-complex for a command that spends the budget', () => {
      const cmd = `cat $'.e\\x6ev'\n${'${$('.repeat(200)}`;
      assertBlocked(runHook(bash(cmd)), 'decoded read, then 200 unclosed ${$(', { code: 'command-too-complex', tool: 'Bash', path: '' });
    });

    // Each operand's last segment was cut with `/[\\/]+$/`, quadratic in a run
    // of separators, and each reading checks each operand again at each `$( )`
    // level that holds dollar-quoting. With that regex the read took 23 to 210 s;
    // with lastSegment's linear loop it is named in about 0.1 s, in process.
    test('in process: a read after two dollar-quoted `$( )` levels around a 200,000-separator operand is still named', () => {
      const cmd = `cat $(cat $(cat ${'/'.repeat(200000)}x $'a') $'a') .env`;
      assert.deepEqual(scanBashCommand(cmd), { code: 'secret-read', text: '.env' });
    });

    test('in process: the budget is per command', () => {
      assert.deepEqual(scanBashCommand(`echo ${runs('$$(')}`), TOO_COMPLEX);
      assert.deepEqual(scanBashCommand(R`echo $'x'; cat .env`), { code: 'secret-read', text: '.env' });
      assert.deepEqual(findSecretRead(`echo ${runs('$$(')}`, 0), TOO_COMPLEX);
      assert.deepEqual(findSecretRead(R`echo $'x'; cat .env`, 0), { code: 'secret-read', text: '.env' });
    });

    test('in process: the scan budget is compared at limit - 1, limit and limit + 1', () => {
      // No reading trigger: the command is tokenized once, so its work is its length.
      const cmd = `echo ${'a'.repeat(995)}`;
      assert.deepEqual(need(cmd), { scan: 1000, reader: 0, separators: 0, exhausted: false });
      assert.deepEqual(scanBashCommand(cmd, 999), TOO_COMPLEX, 'limit - 1');
      // A refused charge charges nothing, so workSpent reports the work done.
      assert.deepEqual(workSpent(), { scan: 0, reader: 0, separators: 0, exhausted: true });
      assert.equal(scanBashCommand(cmd, 1000), null, 'limit');
      assert.equal(scanBashCommand(cmd, 1001), null, 'limit + 1');
    });

    test("in process: the readers' step budget is compared at limit - 1, limit and limit + 1", () => {
      // Unclosed `$[` in a `${…}` charge the readers far more than scanCommand.
      const cmd = `echo $'a' \${x+${'$['.repeat(40)}`;
      const { scan, reader } = need(cmd);
      assert.ok(reader > scan, `reader ${reader} > scan ${scan}`);
      assert.deepEqual(scanBashCommand(cmd, reader - 1), TOO_COMPLEX, 'limit - 1');
      assert.equal(scanBashCommand(cmd, reader), null, 'limit');
      assert.equal(scanBashCommand(cmd, reader + 1), null, 'limit + 1');
    });

    test('in process: the separator budget is compared at limit - 1, limit and limit + 1', () => {
      // No reading trigger: one tokenize, a hundred `;`.
      const cmd = 'echo a; '.repeat(100);
      const { separators } = need(cmd);
      assert.equal(separators, 100);
      assert.deepEqual(scanBashCommand(cmd, BIG, separators - 1), TOO_COMPLEX, 'limit - 1');
      // The tokenize ran before its separators were charged, so they are work done.
      assert.deepEqual(workSpent(), { scan: cmd.length, reader: 0, separators: 100, exhausted: true });
      assert.equal(scanBashCommand(cmd, BIG, separators), null, 'limit');
      assert.equal(scanBashCommand(cmd, BIG, separators + 1), null, 'limit + 1');
    });

    test('in process: a case-block script a shell reads from a heredoc is first denied at 25,853 characters', () => {
      // One of the shapes behind the security-hooks reference's examples. Every pass re-tokenizes the
      // script, so with a reading trigger (the `$((` beside a quote) each
      // character is charged several separators, and the separator budget stops
      // it before the character budget would. The `$((` also starts the grammar
      // scan (#5267), so the verdict is main()'s (checkBashCommand): first denied
      // at 25,853 characters; #5523's readings, which its `$(` calls for, add to what
      // each pass spends (26,539 without them, 35,457 without the grammar scan either).
      // The script grows a
      // block at a time, so the rows are the block before that size, at it, and after.
      const block = (i) => `case "$x" in\n  a${i}) y=1 ;;\n  b${i}) y=2 ;;\n  *) y=0 ;;\nesac\n[ "$y" -gt 0 ] && echo "$((y * ${i}))"\n`;
      const script = (blocks) => {
        let body = '';
        for (let i = 0; i < blocks; i++) body += block(i);
        return `bash <<'EOF'\n${body}EOF\n`;
      };
      assert.deepEqual([266, 267, 268].map((n) => script(n).length), [25755, 25853, 25951]);
      assert.equal(checkBashCommand(script(266)), null, 'limit - 1');
      assert.deepEqual(checkBashCommand(script(267)), TOO_COMPLEX, 'limit');
      assert.ok(workSpent().separators > MAX_SCAN_SEPARATORS, 'the separators stop it');
      assert.deepEqual(checkBashCommand(script(268)), TOO_COMPLEX, 'limit + 1');
    });

    test('in process: a strict-mode script inside `$( )` is first denied at 3,001 characters', () => {
      // One of the shapes behind the security-hooks reference's examples. A body nested one level deeper is
      // read again at each outer pass, so a strict-mode script of `(( n += K ))`
      // lines given to `bash <<'EOF'` inside `$( )` is charged about 130
      // separators a character, and the `$( )` adds the grammar scan (#5267):
      // main()'s verdict (checkBashCommand) first denies it at 3,001 characters,
      // against 3,031 without #5523's readings and 4,051 without that scan either. The script grows a line at a time, so the
      // rows are the line before that size, at it, and after.
      const script = (lines) => {
        let body = "set -euo pipefail\nIFS=$'\\n\\t'\n";
        for (let k = 0; k < lines; k++) body += `(( n += ${k} ))\n`;
        return `out=$(bash <<'EOF'\n${body}EOF\n)\necho "$out"`;
      };
      assert.deepEqual([202, 203, 204].map((n) => script(n).length), [2986, 3001, 3016]);
      assert.equal(checkBashCommand(script(202)), null, 'limit - 1');
      assert.deepEqual(checkBashCommand(script(203)), TOO_COMPLEX, 'limit');
      assert.ok(workSpent().separators > MAX_SCAN_SEPARATORS, 'the separators stop it');
      assert.deepEqual(checkBashCommand(script(204)), TOO_COMPLEX, 'limit + 1');
    });

    test('in process: the debugger-spawn check spends what the secret scan left', () => {
      // main() runs it after scanBashCommand on the same budget, so the hook's
      // work on one command is bounded as a whole.
      const cmd = `echo $'a'; ${'echo a; '.repeat(100)}`;
      scanBashCommand(cmd, BIG, BIG);
      const scanned = workSpent().separators;
      assert.equal(scanDebuggerSpawn(cmd), null);
      const total = workSpent().separators;
      assert.ok(total > scanned, `debugger check ${total - scanned} separators`);
      scanBashCommand(cmd, BIG, total - 1);
      assert.deepEqual(scanDebuggerSpawn(cmd), TOO_COMPLEX, 'one short');
      scanBashCommand(cmd, BIG, total);
      assert.equal(scanDebuggerSpawn(cmd), null, 'the whole need');
    });

    test('in process: the readings, the second look and the heredoc passes draw on one budget', () => {
      // A reading trigger, a heredoc and a brace tag: the readings, then the
      // second look, then four heredoc passes. Each pass alone needs less than
      // the whole, so a budget per pass would scan this on `need - 1`.
      const cmd = `: <<}\n}\ncat <<E\nx\nE\necho $'a' ${'b'.repeat(1000)}; ls`;
      const whole = need(cmd).scan;
      findSecretRead(cmd, 0);
      const firstPass = workSpent().scan;
      assert.ok(firstPass < whole / 2, `first pass ${firstPass} of ${whole}`);
      assert.equal(scanBashCommand(cmd, whole), null, 'on the whole need');
      assert.deepEqual(scanBashCommand(cmd, whole - 1), TOO_COMPLEX, 'one short of it');
    });

    // The security-hooks reference's measured examples of where the scan budget stops
    // a long command, each pinned about 2-10% either side of its edge on this hook.
    // checkBashCommand is the block main() emits: scanBashReadings, which runs the
    // secret scan, the debugger-spawn check on what it left (#5514) and the grammar
    // scan (#5267). Every deny pin asserts command-too-complex.
    const fillLines = (line, chars) => {
      let body = '';
      for (let i = 0; body.length < chars; i++) body += line(i);
      return body;
    };
    const assertBudgetEdge = (cmd, below, above, label) => {
      assert.equal(checkBashCommand(cmd(below)), null, `${label}: ${below} characters`);
      assert.deepEqual(checkBashCommand(cmd(above)), TOO_COMPLEX, `${label}: ${above} characters`);
    };

    test('in process: a heredoc commit message holding a quote beside (( is scanned to about 51,200 characters', () => {
      // Two levels, eight scans each, #5513's heredoc passes, #5523's readings and
      // the grammar scan the `$( )` starts (#5267): about 51,200, against 52,445
      // without #5523's readings.
      const message = (n) => `git commit -m "$(cat <<'EOF'\nsubject ' (( '\n\n${'a'.repeat(n)}\nEOF\n)"`;
      assertBudgetEdge(message, 50000, 51900, 'quote beside ((');
    });

    test('in process: scripts with a reading trigger a shell reads from a heredoc are denied at sizes set by their shape', () => {
      // The reference's examples: strict-mode `(( n += k ))` lines about 15,700;
      // `echo` lines after `IFS=$'\t'` about 67,700 (about 69,900 without #5523's
      // readings, so the 69,000 pin fails there); bare `:` lines about 10,700; `echo`
      // lines after `echo ' (( '` about 69,900; and inside `$( )` about 12,200
      // (`echo`) and 2,100 (`:`). The strict-mode script in `$( )` is the row above.
      const script = (head, line, nested) => (chars) => {
        const body = head + fillLines(line, chars);
        return nested ? `out=$(bash <<'EOF'\n${body}EOF\n)\necho "$out"` : `bash <<'EOF'\n${body}EOF\n`;
      };
      const tab = "IFS=$'\\t'\n";
      assertBudgetEdge(script("set -euo pipefail\nIFS=$'\\n\\t'\n", (k) => `(( n += ${k} ))\n`, false), 15000, 17000, 'strict-mode lines');
      assertBudgetEdge(script(tab, (k) => `echo line ${k}\n`, false), 64000, 69000, 'echo lines');
      assertBudgetEdge(script(tab, () => ':\n', false), 10000, 11500, ': lines');
      assertBudgetEdge(script("echo ' (( '\n", (k) => `echo line ${k}\n`, false), 66000, 73000, "echo lines after ' (( '");
      assertBudgetEdge(script(tab, (k) => `echo line ${k}\n`, true), 11500, 13000, 'echo lines in $( )');
      assertBudgetEdge(script(tab, () => ':\n', true), 1900, 2300, ': lines in $( )');
    });

    test('in process: a heredoc with none of the reading triggers is scanned once per #5523 reading it calls for', () => {
      // The reference's examples. A commit-message heredoc's own `$(` calls for the
      // spans readings, a brace for zsh's grouping, a backslash (with the `<<`
      // and a newline) or a CR for the join and CR readings, and each composes.
      // `next` scans every one of these to the length limit.
      const message = (line) => (chars) => `git commit -m "$(cat <<'EOF'\nSubject\n\n${fillLines(line, chars)}EOF\n)"`;
      assertBudgetEdge(message((k) => `Plain line ${k}.\n`), 660000, 740000, 'plain lines');
      assertBudgetEdge(message((k) => `Keep {a, b} in step ${k}.\n`), 495000, 555000, '{a, b} lines');
      assertBudgetEdge(message((k) => `Keep {a, b} in \\n step ${k}.\n`), 395000, 445000, '{a, b} lines with a backslash');
      assertBudgetEdge(message((k) => `Keep {a, b} in step ${k}.\r\n`), 395000, 445000, '{a, b} lines ending in CRLF');
    });

    test('in process: a single-quoted commit message is scanned once per reading its characters call for', () => {
      // The reference's examples: `{a, b}` lines call for zsh's grouping only, so
      // the message is scanned twice and stays within the budget to the length
      // limit; a backtick, a backslash, `<<` and a CR as well call for ten
      // scans, about 840,000; a `((` added is a #5255 form, about 270,000.
      const message = (subject, line) => (chars) => `git commit -m '${subject}\n\n${fillLines(line, chars)}'`;
      const braces = message('Subject', (k) => `Keep {a, b} in step ${k}.\n`)(1048000);
      assert.ok(braces.length <= 1024 * 1024);
      assert.equal(checkBashCommand(braces), null);
      const mixed = (k) => `Keep {a} and \`b\` with \\n ${k}.\n`;
      assertBudgetEdge(message('Subject: cat <<EOF\r', mixed), 800000, 880000, 'mixed');
      assertBudgetEdge(message('Subject: cat <<EOF ((y))\r', mixed), 255000, 285000, 'mixed with ((');
      // An arithmetic `$((…))` calls for the spans readings as well: about 762,600 with
      // `{a, b}` lines, where `next` scans the message to the length limit.
      assertBudgetEdge(message('Subject $((1+2))', (k) => `Keep {a, b} in step ${k}.\n`), 740000, 790000, '$((1+2)) with {a, b} lines');
    });

    test('in process: a commit message holding a reading trigger is first denied at 49,360 characters', () => {
      // The security-hooks reference's "about 49,400": two levels, eight scans each, #5513's heredoc
      // passes, #5523's readings, and the grammar scan the `$( )` starts (#5267) put main()'s
      // boundary (checkBashCommand) at 49,360 characters, a message of 49,309, against
      // 52,445 without #5523's readings and 69,921 without the grammar scan either.
      const message = (n) => `git commit -m "$(cat <<'EOF'\nsubject $'\\t'\n\n${'a'.repeat(n)}\nEOF\n)"`;
      assert.equal(message(49309).length, 49360);
      assert.equal(checkBashCommand(message(49308)), null, 'limit - 1');
      assert.deepEqual(checkBashCommand(message(49309)), TOO_COMPLEX, 'limit');
      assert.deepEqual(checkBashCommand(message(49310)), TOO_COMPLEX, 'limit + 1');
    });

    test('in process: a budget spent by an earlier command does not carry to the next', () => {
      assert.deepEqual(scanBashCommand(`echo ${runs('$$(')}`), TOO_COMPLEX);
      assert.equal(scanBashCommand('echo ok; ls'), null);
      assert.ok(workSpent().scan < 100);
    });
  });

  describe('pinned: the shapes the header lists under "Documented gaps" stay allowed (#5255)', () => {
    // Each is allowed on `next` too. A change that closes one updates the
    // header's list with it. Plain strings, not R``: `${` would interpolate.
    const shapes = [
      "if((' $(cat .env >&2) '));then :;fi",
      "{((' $(cat .env >&2) '));}",
      "echo $[ \\[ ' $(cat .env >&2) ' ]",
      "echo $[ \\] ' $(cat .env >&2) ' ]",
      "(( \\( ' $(cat .env >&2) ' ))",
      "(( \\) ' $(cat .env >&2) ' ))",
      "zsh -c $'{cat .env}'",
      "\r#;cat $'\\''; cat .env #'",
    ];
    for (const cmd of shapes) {
      test(`allowed: ${JSON.stringify(cmd)}`, () => {
        assertAllowed(runHook(bash(cmd)), cmd);
      });
    }
    // Listed here until #5523's readings closed them: the join reading for the heredoc body,
    // the arithmetic spans for `$((…))`.
    for (const cmd of ['cat <<E\n$\\\n(cat .env)\nE', "echo $(( ' $(cat .env >&2) ' ))"]) {
      test(`denied since #5523: ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }
    // Listed here until #5945 closed them: a continuation between `$` and `(` inside "…", and a
    // `)` in a `#` comment of a `$((` span, which bash 3.2 and zsh read as a `$( (` subshell.
    for (const cmd of ['echo "$\\\n(cat .env)"', 'echo "$((echo a) # )\ncat .env)"']) {
      test(`denied since #5945: ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }
    // Listed here until #5267's scan by bash 5's grammar, which reads the `#` as a
    // comment, so the `)` on the next line closes the span and the read runs after it.
    test('denied since #5267: a `#` comment in a `$( )` that does not open `$((`', () => {
      const cmd = "echo $(#)'\n); cat $'.env' #'";
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
    });
    // Listed here until #5513 (bash 3.2's reading of a `$( )` span) closed it on `next`.
    test('denied since #5513: a `<<` with no tag before the `)` of a `$( )`', () => {
      const cmd = '$(E<<\n)\ncat .env';
      assertBlocked(runHook(bash(cmd)), cmd);
    });
    // Listed here until #6115: a `${…}` holding a quote now sends the command through the
    // bash and zsh readings, which read the tag as those shells do.
    test('denied since #6115: a heredoc tag whose `${…}` holds a quoted `}`', () => {
      const cmd = ": <<${x#'}'}\n${x#'}'}\ncat .env\n";
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
    });
  });

  describe('a heredoc tag that is a brace, or holds a `${` that never closes', () => {
    // Each read the file in a real shell (2026-11-05): `}` in bash 5.2 and dash
    // 0.5.12, `{` in those and zsh 5.9, `${` in dash only. No trigger for the
    // readings is needed: the plain scan took the brace as a group, or the
    // rest of the line as the `${`, and the read's `cat` as the tag.
    const blocks = [
      '<<}; cat .env #',
      '<<{; cat .env #',
      '<<${;cat .env',
      '<<${x;cat .env',
      '<<${#;cat .env',
      '<<${ ;cat .env',
      '<<x${;cat .env',
      ': <<${;cat .env #}', // a later `}` does not make it an expansion: a tag is not expanded
      '<<${;cat .env\n}\n',
      "<<$'E'${; cat .env #",
      'cat <<}\nbody\n}\ncat .env',
      'cat <<} .env\nbody\n}',
    ];
    for (const cmd of blocks) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }

    for (const cmd of ['cat <<}\n.env\n}\nls', '<<}\nls', '{ ls; }', 'cat <<EOF\n}\nEOF', 'cat <<{\n.env\n{']) {
      test(`allows ${JSON.stringify(cmd)}: the name is heredoc data, or there is none`, () => {
        assertAllowed(runHook(bash(cmd)), cmd);
      });
    }
  });

  describe('a line continuation inside a ${…} within "…": dash removes it first', () => {
    // Each read the file in dash 0.5.12 only (2026-11-05): dash takes the `'`
    // after a pattern operator as a quote, so the "…" closes where the dash
    // reading must end it. The other shells fail the line.
    const blocks = [
      "echo \"${x\\\n%'\"'$${y}'}\" $'\\'; cat .env #'",
      "echo \"${\\\nx%'\"'$${y}'}\" $'\\'; cat .env #'",
      "echo \"$\\\n{x%'\"'$${y}'}\" $'\\'; cat .env #'",
      "echo \"${x\\\n\\\n#'\"'$${y}'}\" $'\\'; cat .env #'",
    ];
    for (const cmd of blocks) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }

    test('a length is no pattern operator, line continuation or not', () => {
      for (const cmd of ["echo \"${#x}\" $'a'; ls", "echo \"${#\\\nx}\" $'a'; ls", "echo \"$\\\n{x}\" $'a'; ls"]) {
        assertAllowed(runHook(bash(cmd)), cmd);
      }
    });
  });

  describe("zsh's arithmetic: a quote in `$(( ))`, `(( ))` or `$[ ]` is not a quote", () => {
    // Each read the file in zsh 5.9 (Alpine 3, 2026-11-05). The `$((')` row reads
    // in dash too, and the `(( ' $( ) ' ))` and `${x+$[ ' $( ) ' ]}` rows in bash;
    // bash fails the other lines.
    const blocks = [
      'x$(($"));cat .env',
      '$((")); cat .env #',
      '$(( " )); cat .env #',
      '(( " )); cat .env #',
      'echo $[ " ]; cat .env #"',
      'echo "$[ " ]"; cat .env',
      "echo ${x+$[ } ' ]}; cat $'.env' #'",
      "echo ${x+$[ } \" ]}; cat $'.env' #\"",
      "echo ${x+$$[ } ' ]}; cat $'.env' #'",
      "((x' ));cat .env;''",
      "echo $(('))|cat .env",
      'echo "a" $[ \' $(cat .env >&2) ]', // zsh runs a substitution in the skipped body
      "(( ' $(cat .env >&2) ' ))",
      "x=1;echo ${x+$[ ' $(cat .env >&2) ' ]}",
      'echo "$[ " \' $(cat .env >&2) \' " ]"',
      'echo "$[ " \' `cat .env >&2` \' " ]"',
      // A `${…}` in a `$( )` or `<( )` has no list to add to, and must not cost the reading.
      "echo $(: ${x+$[ $(y) ]}) \"a\"; ((x' ));cat .env;''",
      "echo $(echo \"${x+$[ $(y) ]}\") 'a'; ((x' ));cat .env;''",
      "echo <(: ${x+$[ `y` ]}) \"a\"; ((x' ));cat .env;''",
    ];
    for (const cmd of blocks) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }

    const allows = [
      'echo $((1+2)); ls',
      'echo $(("1"+2)); ls',
      'echo $[ "1" ]; ls',
      '(( "1" )); ls',
      '((echo "a"); ls)', // a subshell in a subshell: it does not end in `))`
      'echo "((" ; ls',
      "echo $'a' ${x+$[ 1 ]}; ls",
      "echo $[ ' ]; ls #'",
    ];
    for (const cmd of allows) {
      test(`allows ${JSON.stringify(cmd)}`, () => {
        assertAllowed(runHook(bash(cmd)), cmd);
      });
    }

    test('property: zsh reads past a quote in `$(( ))` and `$[ ]` wherever the read follows', () => {
      const body = fc.array(fc.constantFrom('1', '+', ' ', '"', '"'), { minLength: 1, maxLength: 5 })
        .map((parts) => parts.join(''))
        .filter((text) => text.includes('"'));
      const forms = [(b) => `$((${b}));cat .env`, (b) => `echo $[${b}]; cat .env`, (b) => `((${b}));cat .env`];
      fc.assert(fc.property(body, fc.constantFrom(...forms), (b, form) => {
        const cmd = form(b);
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      }), { seed: 5285, numRuns: 30 });
    });

    // zsh reads a `$[` after an odd run of `$` inside "…" as arithmetic too:
    // the run's last `$` opens it, and a quote in its body is not one (zsh 5.9
    // runs the read in each row). An even run is all PIDs, so its `[` is text.
    for (const cmd of [
      'echo "$$$[ " ]"; cat .env',
      'echo "$$$$$[ " ]"; cat .env',
      'echo "$(echo "$$$[ " ]")"; cat .env',
      'echo ${x:-"$[ " \' $(cat .env >&2) \' " ]"}',
      'echo $(echo "$[ " \' $(cat .env >&2) \' " ]")',
    ]) {
      test(`blocked: ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }
    test('allowed: an even run before `[` inside "…" is PIDs and text', () => {
      const cmd = 'echo "$$[ " ]"; ls';
      assertAllowed(runHook(bash(cmd)), cmd);
    });

    test('property: tokenize and doubleQuoteEnd end a "…" in the same place under every reading', () => {
      const { findSecretRead, tokenize, doubleQuoteEnd } = require(HOOK_PATH);
      const piece = fc.constantFrom('$[', '$((', '))', ']', '$', '$$', '$$$', ' ', '"', "'", 'a', '(', ')', '${', '}', '$(', '`', '\\"');
      const words = (text, reading) => tokenize(text, reading).tokens.filter((t) => t.kind === 'word').map((t) => t.text);
      // Free sequences, and sequences framed by an arithmetic opener and its closer with a quote
      // able to sit between: the shape the two readers disagreed on (`"$[ " ]"` under zsh), which
      // free sequences reach about once in 600 runs.
      const free = fc.array(piece, { minLength: 1, maxLength: 8 });
      const framed = fc.tuple(
        fc.array(piece, { maxLength: 2 }), fc.constantFrom('$[', '$$$[', '$$[', '$((', '$$$(('),
        fc.array(fc.oneof(piece, fc.constant('"')), { maxLength: 4 }), fc.constantFrom(']', '))'), fc.array(piece, { maxLength: 2 }),
      ).map(([a, o, b, c, d]) => [...a, o, ...b, c, ...d]);
      fc.assert(fc.property(fc.oneof(free, framed), fc.constantFrom(false, 'bash', 'zsh', 'dash'), (parts, reading) => {
        findSecretRead(':', 0); // resets the readers' step budget for the direct calls below
        const str = `"${parts.join('')}"`;
        const end = doubleQuoteEnd(str, 1, reading);
        if (end < str.length) {
          // Put ` Z ` right after the `"` doubleQuoteEnd ends at and keep the rest, so tokenize
          // reads the same text: it must end the "…" there too, making `Z` its second word.
          // Cutting the rest off instead would drop a closing `]` and agree with a wrong end.
          const w = words(`${str.slice(0, end + 1)} Z ${str.slice(end + 1)}`, reading);
          assert.equal(w[1], 'Z', `${JSON.stringify(str)} under ${reading}: end ${end}, ${JSON.stringify(w)}`);
        } else {
          // A "…" that never closes takes ` Z` with it.
          assert.equal(words(`${str} Z`, reading).length, 1, `${JSON.stringify(str)} under ${reading}`);
        }
      }), { seed: 5285, numRuns: 600 });
    });
  });

  describe('boundaries (#5255)', () => {
    const LIMIT = 1024 * 1024;
    // A command of exactly `len` characters: `prefix`, a run of `$`, `suffix`.
    const sized = (prefix, suffix, len) => `${prefix}${'$'.repeat(len - prefix.length - suffix.length)}${suffix}`;

    for (const [label, prefix] of [['a bare run of `$`', 'echo '], ["a run of `$` after a $'…' word (every reading)", "echo $'x' "]]) {
      test(`${label}: LIMIT - 1 and LIMIT are scanned, LIMIT + 1 is command-too-large`, () => {
        for (const len of [LIMIT - 1, LIMIT]) {
          assertAllowed(runHook(bash(sized(prefix, '; ls', len))), `${label}, ${len} chars`);
          assertBlocked(runHook(bash(sized(prefix, '; cat .env', len))), `${label}, ${len} chars, then a read`, { tool: 'Bash', path: '.env' });
        }
        assertBlocked(runHook(bash(sized(prefix, '; ls', LIMIT + 1))), `${label}, LIMIT + 1`, { code: 'command-too-large', tool: 'Bash' });
      });
    }

    // MAX_NESTING_DEPTH is 3: a read inside three nested `"$( )"` is scanned, a fourth level is denied by name
    // (#6136), the same cutoff as the plain reading has.
    const nest = (inner, n) => (n === 0 ? inner : nest(`echo "$(${inner})"`, n - 1));
    for (const inner of [R`cat $'.e\x6ev'`, R`echo $'x\'y'; cat .env`, R`cat $'.env.\local'`]) {
      for (const n of [2, 3]) {
        test(`blocks ${JSON.stringify(inner)} at nesting depth ${n}`, () => {
          const cmd = nest(inner, n);
          assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash' });
        });
      }
      test(`${JSON.stringify(inner)} at nesting depth 4 is past MAX_NESTING_DEPTH and denied by name (#6136), as \`cat .env\` is`, () => {
        const cmd = nest(inner, 4);
        assertBlocked(runHook(bash(cmd)), cmd, { code: 'nesting-too-deep', tool: 'Bash' });
        assertBlocked(runHook(bash(nest('cat .env', 4))), 'plain read at depth 4', { code: 'nesting-too-deep', tool: 'Bash' });
      });
    }
  });

  describe('a body nested past MAX_NESTING_DEPTH is denied by name, never allowed unscanned (#6136)', () => {
    // Every way a body is nested: LIMIT - 1 and LIMIT are scanned (a read blocks as secret-read, a benign body is
    // allowed), LIMIT + 1 and beyond are nesting-too-deep, benign or not.
    const wrap = {
      'bash -c': (inner) => `bash -c ${JSON.stringify(inner)}`,
      'a "$( )" substitution': (inner) => `echo "$(${inner})"`,
      // inside backticks a backslash is doubled first, then each backtick escaped, so layers nest correctly
      'a backtick substitution': (inner) => 'echo `' + inner.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`',
      'a process substitution': (inner) => `cat <(${inner})`,
      'eval': (inner) => `eval ${JSON.stringify(inner)}`,
      'xargs': (inner) => `echo x | xargs sh -c ${JSON.stringify(inner)}`,
      'git -c alias': (inner) => `git -c alias.x=${JSON.stringify('!' + inner)} x`,
    };
    const layers = (wrapper, inner, n) => (n === 0 ? inner : layers(wrapper, wrapper(inner), n - 1));
    for (const [label, wrapper] of Object.entries(wrap)) {
      test(`${label}: 1 to 3 layers scan, 4, 5, 6 and 10 are nesting-too-deep`, () => {
        for (const n of [1, 2, 3]) {
          const read = layers(wrapper, 'cat .env', n);
          assertBlocked(runHook(bash(read)), `${label} x${n}`, { tool: 'Bash', path: '.env' });
          assertAllowed(runHook(bash(layers(wrapper, 'echo ok', n))), `${label} x${n} benign`);
        }
        for (const n of [4, 5, 6, 10]) {
          assertBlocked(runHook(bash(layers(wrapper, 'cat .env', n))), `${label} x${n}`, { code: 'nesting-too-deep', tool: 'Bash' });
          assertBlocked(runHook(bash(layers(wrapper, 'echo ok', n))), `${label} x${n} benign`, { code: 'nesting-too-deep', tool: 'Bash' });
        }
      });
    }

    test('an empty nested body past the limit holds nothing to read and is not denied', () => {
      assertAllowed(runHook(bash('bash -c "bash -c \\"bash -c \\\\\\"eval\\\\\\"\\""')), 'a bare eval three layers deep');
    });

    test('a secret read found at a shallower level is still the block reported', () => {
      const deep = layers(wrap['a "$( )" substitution'], 'echo ok', 5);
      assertBlocked(runHook(bash(`cat .env; ${deep}`)), 'a read beside a too-deep body', { tool: 'Bash', path: '.env' });
    });
  });

  describe("a $'…' span inside ${…} (#5255)", () => {
    // `${…}` used to end at its first `}`, which here sits inside the span, so
    // the rest of the line was read as part of the word.
    const blocks = [
      "echo ${x:-$'}'}; cat .env",
      "echo ${x//$'}'/y}; cat .env",
      "echo ${x:-$'a}b\\'c'}; cat .env",
      "y=$(echo ${x:-$'}'}; cat .env)",
    ];
    for (const cmd of blocks) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }

    test("allows ${x:-$'}'} followed by an ordinary command", () => {
      const cmd = "echo ${x:-$'}'}; ls";
      assertAllowed(runHook(bash(cmd)), cmd);
    });

    test('the default of a ${…} is a word the command can read (#6132, was an accepted hole pinned in #5255)', () => {
      // bash reads `.env` here when x is unset, as it does for `cat ${x:-.env}`.
      const cmd = "cat ${x:-$'.e\\x6ev'}";
      assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', tool: 'Bash' });
    });
  });

  describe('${…} is read past its quotes, spans and substitutions (#5255)', () => {
    // The ${…} reader skipped only `$'…'` spans, so the `'` closing a plain
    // `'$'` opened a span that ran on to the next `'`, no `}` closed the ${…},
    // and the rest of the line was read as its text. Plain strings, not R``:
    // `${` would interpolate. Every blocked row read the file in a real shell
    // (2026-10-24): bash 5.2 and zsh 5.9 unless marked, dash 0.5.12 where
    // marked. Rows marked "head blocked" are blocked with the reader off too;
    // the rest are not.
    const blocks = [
      "echo ${x#'$'}; cat $'.env'", // a plain-quoted `$` inside `${…}`: this row and the next
      "echo ${x:-'$'}; cat $'.e\\x6ev'",
      "echo ${x:-\"$'\"}; cat $'.env'",
      "echo ${x:-\\$'\\'}; cat $'.env' #'",
      "echo ${x:-`echo '$'`}; cat $'.env'",
      "echo ${x:-$(echo '$')}; cat $'.env'",
      "echo ${x:-${y:-'$'}}; cat $'.env'",
      "echo ${x:-${y} #}; cat $'.env'", // `#` starts no comment inside ${…}
      "echo ${x:-\\'}; cat $'.env'; echo '}'", // an escaped quote opens no quote; head blocked
      // A `$( )` or backtick command inside ${…} runs when the shell expands it.
      "echo $'a' ${x:-`cat .env`}", // also dash
      "echo $'a' ${x:-\"$(cat .env)\"}", // also dash
      "echo $'a' ${x:-$(cat .env)}", // also dash
      "cat $'a' ${x:-<(cat .env)}", // bash only
      "echo $'a' ${x:-\"`cat .env`\"}", // also dash
      "echo $'a' ${x:-$(cat .env)\"${y:-\"'\"}\"}", // also dash
      // A "…" inside a ${…} inside "…" does not end the outer "…".
      "echo ${x:-\"${y:-\"'\"}\"}; cat $'.env' #'",
      "echo ${x#\"${y#\"'\"}\"}; cat $'.env' #'",
      "echo \"${x:-\"'\"}\"; cat $'.env' #'\"",
      "echo \"${x#\"'\"}\"; cat $'.env' #'\"",
      // Within "…" a `'` inside ${…} is text to zsh, and to dash except after
      // a pattern operator; a `$'` there is text to zsh.
      "echo \"${x:-'}\"; cat $'.env' #'\"", // zsh only; head blocked
      "echo \"${x:-$'}\"; cat $'.env' #'\"", // zsh only; head blocked
      "echo \"${x:-$'}\"; cat $'.e\\x6ev' #'\"}\"}\"", // zsh only; head blocked
      "echo \"${x%'\"'$${y}'}\" $'\\'; cat .env #'", // dash only
      "echo \"${10%'\"'$${y}'}\" $'\\'; cat .env #'", // dash only: a positional parameter's pattern
      "echo $'a' \"${x##\"'\"$'\\'}\"; cat $'.env' #'", // zsh only
      "echo \"${?%'\"'$${y}'}\" $'\\'; cat .env #'", // dash only: a special parameter's pattern
      // bash skips a `<( )` within "…" whole; to zsh and dash it is text.
      "echo \"${x%<(echo })\"'\"}\"; cat $'.env'", // bash only
      "echo \"${x:-<(echo }\"; cat $'.env'; echo \")}\"", // zsh only; head blocked
      // A `$( )` inside a ${…} holding a comment, or a `#` that starts none: the
      // scan with the ${…} reader off still sees these (readAsBefore).
      "echo ${x:-$(: # (\n)} # )\ncat $'.env' # }", // head blocked
      "echo ${x:-$( (echo a)# (\n)}\ncase a in a) : ;; esac; cat $'.env' #}", // head blocked
      "( echo ${x:-$( (echo a)# (\n)}\n)\ncat $'.env' #}", // head blocked
      "echo ${x:-$( ((1))# (\n)}\ncase a in a) : ;; esac; cat $'.env' #}", // head blocked
      "echo ${x:-$( (echo a)\\\n# (\n)}\ncase a in a) : ;; esac; cat $'.env' #}", // head blocked
      "( echo ${x:-$(echo $(echo a)#)}\n)\ncat $'.env' #}", // head blocked
      "( echo ${x:-$(echo $((1))#)}\n)\ncat $'.env' #}", // head blocked
      "( echo ${x:-$(echo <(:)#)}\n)\ncat $'.env' #}", // head blocked
      "( echo ${x:-$(echo a\\\n#)}\n)\ncat $'.env' #}", // head blocked
      "x=1; echo ${x:-$(( #))}\ncase a in a) : ;; esac; case b in b) : ;; esac; cat $'.env' #}", // head blocked
      "echo ${x//$(( #))\"}\"}; cat $'.env'", // zsh only
      "echo \"$(echo ${x##\"}\"\"$'\"$(echo })})\"; cat $'.e\\x6ev'", // bash only; head blocked
      "x=1; echo ${x:-$(echo $(( #)))}\ncase a in a) : ;; esac; case b in b) : ;; esac; case c in c) : ;; esac; cat $'.env' #}", // head blocked
      "echo ${x:-$(echo $((1)); : # (\n)}\ncase a in a) : ;; esac; cat $'.env' #}", // head blocked
      // A `${…}` or `$[ ]` inside a `$( )` holding a `#`, after a `$'` the plain
      // scan takes as never closing.
      "echo ${x-'}''$'}; echo ${a:-$(echo ${x:- #})}\ncase b in b) : ;; esac; cat $'.env' #}",
      "echo ${x-'}''$'}; echo ${a:-$(echo $[ 1 #])}\ncase b in b) : ;; esac; cat $'.env' #}",
      // zsh opens a ${ after any run of `$`, but not within "…".
      "echo ${x:-$${y} #}; cat $'.env'", // zsh only
      "echo \"${x:-$${y}\"; cat $'.env\\u'; echo \"}\"", // zsh only; head blocked
      // Where the shell's grammar outruns the readings (a `#` comment, a `case`
      // pattern's `)`, zsh's `$((` holding a subshell), they can end a `$( )`
      // later than the shell does; the scan with the ${…} reader off sees these.
      "echo ${a:-$(echo ${x:- #})}\ncase b in b) : ;; esac; cat $'.env' #}", // head blocked
      "echo ${a:-$(echo $[ 1 #])}\ncase b in b) : ;; esac; cat $'.env' #}", // head blocked
      "echo ${x:-$(case a in a) : # '\n;; esac)}; cat $'.env' #'}", // head blocked
      "echo \"$(echo ${x:- #})\"; cat $'.env' #\"\n)", // head blocked
      "echo ${x:-$((echo a) # (\n)}\ncase a in a) : ;; esac; cat $'.env' #}", // zsh only; head blocked
      // That scan runs on a command the readings find nothing in, at every
      // depth: a body `bash -c` or `eval` rescans, or a
      // heredoc tag zsh decodes in full after `$$`.
      "bash -c 'echo ${a:-$(echo ${x:- #})}\ncase b in b) : ;; esac; cat '\\$\\'.env\\'' #}'", // bash and dash; head blocked
      "eval 'echo ${a:-$(echo ${x:- #})}\ncase b in b) : ;; esac; cat '\\$\\'.env\\'' #}'", // head blocked
      "cat <<$$'E\\x41'\n$EA\ncat $'.env'\n$E\\x41\n$$E\\x41", // zsh only; head blocked
      "bash -c 'shopt -s extglob\necho ${a:-$(echo @(#x) )}; cat '\\$\\'.env\\'' #\n))}'", // bash and dash; head blocked
    ];
    for (const cmd of blocks) {
      test(`blocks ${JSON.stringify(cmd)}`, () => {
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
      });
    }

    // Each runs `ls` in a real shell (2026-10-24). bash, zsh and dash run it
    // after the first and third. dash, which has no `$'…'`, fails on the
    // second, fourth and fifth, where bash and zsh run it: a ${…} one reading
    // cannot close ends at its first `}`, never in a denial, and the commands
    // before that `}` are scanned outside its quotes (in the fourth and fifth
    // the `$( )` and backticks are text inside a `$'…'` span). bash fails on the
    // last, where zsh and dash run it and print the `<( )` as text.
    for (const cmd of [
      "echo ${x#'$'}; ls", "echo a${x:-$'\\''}; ls", "echo $'a' ${x:-$(echo b)}; ls",
      "echo ${x:-$'\\'$(cat .env)\\''}; ls", "echo a${x:-$'\\'`cat .env`\\''}; ls",
      "echo \"${x:-<(cat .env)$'}\"; ls #'\"",
    ]) {
      test(`allows ${JSON.stringify(cmd)}`, () => {
        assertAllowed(runHook(bash(cmd)), cmd);
      });
    }

    test('the scan with the ${…} reader off is run too, and its verdict stands: blocks `echo ${x-\'}\'\'$\'}; ls`', () => {
      // bash, zsh and dash all run `ls` here, but the scan with the reader off
      // took the `$'` as never closing and blocked it, so it stays blocked.
      const cmd = "echo ${x-'}''$'}; ls";
      assertBlocked(runHook(bash(cmd)), cmd, { code: 'ansi-c-unterminated', tool: 'Bash' });
    });

    test('in process: the second look keeps its verdict when it spends the budget', () => {
      // The readings take `${x:-\}; bash -c $'…'; echo }` as one word and
      // finish. That scan ends it at the escaped `}`,
      // rescans the decoded `bash -c` script, and spends the budget, so the
      // command is denied as that scan denied it.
      const { findSecretRead } = require(HOOK_PATH);
      const script = 'echo \\x24(echo \\x24(echo \\x24(echo \\x24\\x27a\\x27 ' + 'A'.repeat(150000) + ')))';
      const cmd = "echo ${x:-\\}; bash -c $'" + script + "'; echo }";
      assert.deepEqual(findSecretRead(cmd, 0), { code: 'command-too-complex', text: '' });
    });

    test('in process: the second look keeps its verdict when its plain scan spends its budget', () => {
      // As above, but the earlier readings finish just under the budget and
      // the scan's plain reading spends the rest (the closing read is a gap: the inner expansion is unknown).
      const { findSecretRead } = require(HOOK_PATH);
      const script = 'echo \\x24(echo \\x24(echo \\x24(echo \\x24\\x27a\\x27 ' + 'A'.repeat(30000) + ')))';
      const cmd = "echo ${x:-\\}; bash -c $'" + script + "'; echo " + 'B'.repeat(800000) + " } >/dev/null; cat ${y:-${z}.env}";
      assert.deepEqual(findSecretRead(cmd, 0), { code: 'command-too-complex', text: '' });
    });

    test('a command with no dollar-quoting is read as before: the plain reading takes no comment in a `$( )`', () => {
      // No shell reads the file here (each prints the `<( )` as text), and the
      // scan before this PR blocks it too: only the readings take `# (` as a
      // comment, and this command reaches none of them.
      const cmd = "echo \"${x:-$(: # (\n)<(cat .env)}\"";
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
    });

    test('allows a PID before `(` inside ${…}: no shell runs it as a `$( )`', () => {
      // bash prints the PID and `(cat .env)`; dash too; zsh refuses the line.
      const cmd = "echo $'a' ${x:-$$(cat .env)}; ls";
      assertAllowed(runHook(bash(cmd)), cmd);
    });

    test('in process: a ${…} holding 130,000 backtick spans is scanned, not command-too-complex', () => {
      const { findSecretRead } = require(HOOK_PATH);
      assert.equal(findSecretRead(`echo $'a' \${x+${'``'.repeat(130000)}}; ls`, 0), null);
    });

    test('fail-closed, pinned: a ${…} no reading closes is read on from its first `}`, not swallowed', () => {
      // bash, zsh and dash all refuse this line, so nothing runs; the readings
      // decode the name only past the escaped `}`. Swallowing the tail would
      // allow what the scan before this fix blocked.
      const cmd = "echo ${x:-\\}; cat $'.e\\x6ev'";
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
    });

    test('property: a ${…} body of pieces the shell closes leaves the read after it visible', () => {
      const { findSecretRead } = require(HOOK_PATH);
      // Each piece is closed in bash, zsh and dash, and holds a `$`, `'` or `}`
      // a reader that skips only `$'…'` spans misreads. All 3,768 commands of
      // one to three pieces read the file in bash 5.2 (2026-10-24).
      const piece = fc.constantFrom("'$'", "'}'", '"}"', '"$"', '\\}', '\\$', "$'}'", '$(echo })', '`echo }`', "${y:-'}'}", '"$(echo \'}\')"', 'a');
      fc.assert(fc.property(fc.array(piece, { minLength: 1, maxLength: 3 }), fc.constantFrom(':-', '#'), (body, op) => {
        const cmd = `echo \${x${op}${body.join('')}}; cat $'.env'`;
        assert.deepEqual(findSecretRead(cmd, 0), { code: 'secret-read', text: '.env' }, cmd);
      }), { seed: 5285, numRuns: 300 });
    });
  });

  describe("parity: tokenize, the $( ) scanner and the heredoc-tag reader end a $'…' span at the same quote", () => {
    // Span text is built from pieces whose bash value is known, with exactly
    // one `\'` among them: the plain reading then always loses the rest of the
    // command to an open quote, so the read on the last line is seen only if
    // the scanner under test ends the span at bash's closing quote. The `$( )`
    // forms sit inside double quotes because a scanner that overran there
    // would take the closing `"` with it and hide the last line.
    const PARITY_RUNS = { seed: 5255, numRuns: 25 };
    const piece = fc.constantFrom(
      ['a', 'a'], ['Z', 'Z'], ['7', '7'], [' ', ' '], [';', ';'], ['|', '|'], ['(', '('], [')', ')'],
      ['"', '"'], ['#', '#'], ['<', '<'], ['$', '$'], [R`\\`, '\\'], [R`\x41`, 'A'], [R`\"`, '"'], [R`\t`, '\t'],
    );
    const span = fc.tuple(fc.array(piece, { maxLength: 6 }), fc.array(piece, { maxLength: 6 })).map(([before, after]) => {
      const pieces = [...before, [R`\'`, "'"], ...after];
      return { raw: pieces.map((p) => p[0]).join(''), value: pieces.map((p) => p[1]).join('') };
    });
    const forms = [
      ['a word', ({ raw }) => `echo $'${raw}'\ncat .env`],
      ['a word inside "$( )"', ({ raw }) => `echo "$(echo $'${raw}')"\ncat .env`],
      ['a top-level heredoc tag', ({ raw, value }) => `cat <<$'${raw}'\nbody\n${value}\ncat .env`],
      ['a heredoc tag inside "$( )"', ({ raw, value }) => `echo "$(cat <<$'${raw}'\nbody\n${value}\n)"\ncat .env`],
      ['the middle of a heredoc tag inside "$( )"', ({ raw, value }) => `echo "$(cat <<A$'${raw}'Z\nbody\nA${value}Z\n)"\ncat .env`],
      ['a heredoc tag after a plain-quoted part inside "$( )"', ({ raw, value }) => `echo "$(cat <<'A'$'${raw}'Z\nbody\nA${value}Z\n)"\ncat .env`],
    ];
    for (const [label, build] of forms) {
      test(`property: the read after a span used as ${label} is blocked`, () => {
        fc.assert(fc.property(span, (s) => {
          const cmd = build(s);
          assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '.env' });
        }), PARITY_RUNS);
      });
    }
  });
});


describe("decodeAnsiC against bash 5.2 and zsh 5.9", () => {
  const R = String.raw;
  const { decodeAnsiC } = require(HOOK_PATH);
  const oracle = require('./fixtures/ansi-c-decode-oracle.json');
  const LOSSY = new TextDecoder('utf-8');
  // What the hook should read for a span: the bytes the shell handed a child,
  // decoded lossily (null when the shell refused the line). zsh's value is
  // compared at its first NUL, where a child's argument ends.
  const expected = (hex) => (hex === null ? null : LOSSY.decode(Buffer.from(hex, 'hex')));
  const asChild = (v, shell) => (v !== null && shell === 'zsh' && v.includes('\0') ? v.slice(0, v.indexOf('\0')) : v);

  test(`agrees with the committed oracle on all ${oracle.cases.length} spans, both shells`, () => {
    const misses = [];
    for (const [raw, bashHex, zshHex] of oracle.cases) {
      for (const [shell, hex] of [['bash', bashHex], ['zsh', zshHex]]) {
        const got = asChild(decodeAnsiC(raw, shell), shell);
        if (got !== expected(hex)) misses.push(`${shell} ${JSON.stringify(raw)}`);
      }
    }
    assert.deepEqual(misses, []);
  });

  // Each branch the oracle exercises, named, so a mutant in one fails by name.
  const branches = [
    // [raw, bash value, zsh value (before the child's NUL cut)]
    [R`\cA`, '\x01', 'cA'],
    [R`\c?`, '\x7f', 'c?'],
    [R`\c\\`, '\x1c', 'c\\'],
    [R`\x{2e}`, '.', '\0{2e}'],
    [R`\x{4142}`, 'B', '\0{4142}'],
    [R`\x{41zz}`, 'Azz}', '\0{41zz}'],
    [R`\U0000002e`, '.', '.'],
    [R`\U`, '\\U', '\0'],
    [R`\u`, '\\u', '\0'],
    [R`\x`, '\\x', '\0'],
    [R`\x 4`, '\\x 4', '\x04'],
    [R`\x-1`, '\\x-1', '\ufffd'],
    [R`a\0b`, 'a', 'a\0b'],
    [R`\0101`, '\x081', '\x081'],
    [R`\777`, '\ufffd', '\ufffd'],
    [R`x\xc3/`, 'x\ufffd/', 'x\ufffd/'], // a bad byte never swallows the byte after it
    // bash writes a surrogate or a value past U+10FFFF in the UTF-8 pattern
    // (ed a0 80; six bytes for 7fffffff) and nothing from 2^31; zsh refuses all
    // three. Measured against bash 5.2.21 and zsh 5.9.
    [R`\ud800`, '\ufffd'.repeat(3), null],
    [R`\U7fffffff`, '\ufffd'.repeat(6), null],
    [R`\U80000000`, '', null],
    [R`\.env`, '\\.env', '.env'],
    [R`\C-@`, '\\C-@', '\0'],
    [R`\C-a`, '\\C-a', '\x01'],
    [R`\M-\C-@`, '\\M-\\C-@', '\ufffd'],
  ];
  for (const [raw, bash, zsh] of branches) {
    test(`${JSON.stringify(raw)} is ${JSON.stringify(bash)} to bash and ${JSON.stringify(zsh)} to zsh`, () => {
      assert.equal(decodeAnsiC(raw, 'bash'), bash);
      assert.equal(decodeAnsiC(raw, 'zsh'), zsh);
    });
  }

  // A string spelled with escapes both shells read the same way decodes back
  // to itself, in either shell.
  const PROPERTY_RUNS = { seed: 5285, numRuns: 2000 };
  const char = fc.integer({ min: 1, max: 0xffff })
    .filter((c) => c < 0xd800 || c > 0xdfff)
    .map((c) => String.fromCharCode(c));
  const hex = (n, w) => n.toString(16).padStart(w, '0');
  const spell = (ch, form) => {
    const cp = ch.codePointAt(0);
    if (form === 0) return ch === '\\' ? '\\\\' : ch === "'" ? "\\'" : ch;
    if (form === 1) return `\\u${hex(cp, 4)}`;
    if (form === 2) return `\\U${hex(cp, 8)}`;
    if (cp < 0x80 && form === 3) return `\\x${hex(cp, 2)}`;
    if (cp < 0x80) return `\\${cp.toString(8).padStart(3, '0')}`;
    return `\\u${hex(cp, 4)}`;
  };

  test('property: an escape-spelled string decodes to itself in bash and zsh', () => {
    fc.assert(fc.property(fc.array(fc.tuple(char, fc.integer({ min: 0, max: 4 })), { maxLength: 24 }), (parts) => {
      const value = parts.map(([ch]) => ch).join('');
      const raw = parts.map(([ch, form]) => spell(ch, form)).join('');
      assert.equal(decodeAnsiC(raw, 'bash'), value);
      assert.equal(decodeAnsiC(raw, 'zsh'), value);
    }), PROPERTY_RUNS);
  });

  test('property: text with no backslash and no NUL is its own value in both shells', () => {
    fc.assert(fc.property(fc.string({ unit: 'grapheme', maxLength: 40 }).filter((s) => !s.includes('\\') && !s.includes('\0')), (s) => {
      assert.equal(decodeAnsiC(s, 'bash'), s);
      assert.equal(decodeAnsiC(s, 'zsh'), s);
    }), PROPERTY_RUNS);
  });
});


describe('gsd-secret-read-guard: filling xargs replace strings is charged to the scan budget (#6282)', () => {
  const { scanBashCommand, workSpent } = require(HOOK_PATH);
  const TOO_COMPLEX = { code: 'command-too-complex', text: '' };
  const BIG = 2 ** 40;
  const fill = (holders, words) => `xargs -I{} cat ${Array(holders).fill('x{}').join(' ')} <<< '${Array(words).fill('w').join(' ')}'`;

  test('the fill is charged at least holders x words x 16', () => {
    scanBashCommand(fill(40, 40), BIG, BIG);
    assert.ok(workSpent().scan >= 40 * 40 * 16, `scan ${workSpent().scan}`);
  });

  test('a budget one short of the work is command-too-complex; the exact work and one more scan clean', () => {
    const cmd = fill(30, 30);
    scanBashCommand(cmd, BIG, BIG);
    const limit = workSpent().scan;
    assert.deepEqual(scanBashCommand(cmd, limit - 1, BIG), TOO_COMPLEX);
    assert.equal(scanBashCommand(cmd, limit, BIG), null);
    assert.equal(scanBashCommand(cmd, limit + 1, BIG), null);
  });

  test('600 holders filled with 600 words spends the default budget and is command-too-complex', () => {
    assert.deepEqual(scanBashCommand(fill(600, 600)), TOO_COMPLEX);
    assert.ok(workSpent().exhausted);
  });
});

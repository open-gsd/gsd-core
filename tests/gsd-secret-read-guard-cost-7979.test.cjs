'use strict';

// #7979: the work of the guard grows in proportion to the command, or is charged to a budget and refused.
// These rows count work (workSpent) and never measure time.

const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { HOOK_PATH } = require('./helpers/secret-read-guard-harness.cjs');

const hook = require(HOOK_PATH);
const RUNS = { seed: 7979, numRuns: 800 };

// The verdict of `cmd` and the work counted for it as written.
const judged = (cmd) => {
  const { block } = hook.judgeBashCommand(cmd);
  const { helper } = hook.workSpent();
  return { code: block === null ? null : block.code, helper };
};

const ACTION = "-exec xargs cat ';' ";

// A tag that starts with a blank is taken as "a line may go on past it" with no look at the lines.
const BLANK_TAGS = [
  ['a heredoc tag of blanks', (k) => `echo a <<'  '\nx${' '.repeat(k)}\n  \n`],
  ['a heredoc tag of tabs', (k) => `echo a <<'\t\t'\nx${'\t'.repeat(k)}\n\t\t\n`],
];

describe('#7979 a heredoc tag that starts with a blank costs no look at the lines', () => {
  for (const [name, command] of BLANK_TAGS) {
    test(name, () => {
      assert.equal(hook.heredocPrefixLineMayExist(command(2000)), true);
      const { helper } = judged(command(4000));
      assert.ok(helper <= 100, `${helper} counted steps`);
    });
    test(`denied: ${name}, then a protected file`, () => {
      assert.notEqual(judged(`${command(2000)}\ncat .env`).code, null);
    });
  }
});

// [name, the command made of k parts]
const LINEAR = [
  ['openers with one tag in a span', (k) => `echo $(cat ${'<<E '.repeat(k / 4)}\n${'Ex\n'.repeat(k / 4)})`],
  ['shell keywords', (k) => `${'do '.repeat(k)}ls`],
  ['negations with assignments between them', (k) => `${'! A=1 '.repeat(k)}ls`],
  ['`set` many times in a text read again', (k) => `A=1; eval :; echo '${'set '.repeat(k)}'`],
  ['`set` with many blanks in a text read again', (k) => `A=1; eval :; echo 'set${' '.repeat(k)}x'`],
  ['a long option word of `set`', (k) => `A=1; set -${'a'.repeat(k)}1`],
  ['a long option word of pnpm', (k) => `pnpm -${'c'.repeat(k)}1 x`],
  ['find actions and words of its own', (k) => `find . ${ACTION.repeat(k / 8)} ${'-name w '.repeat(k / 8)}`],
  ['brace words past the brace budget', (k) => `ls ${'{1..9999} '.repeat(k / 4)}`],
  ['empty commands before many find actions', (k) => `${';'.repeat(k)} find . ${ACTION.repeat(k / 8)}`],
  ['a long blank run before a line that is not a heredoc delimiter', (k) => `cat <<E\n${' '.repeat(k)}x\nE\n`],
];

describe('#7979 the newlines at the end of a printed text are cut by one look from the end', () => {
  test('a long run of newlines that other text follows is not looked at', () => {
    let reads = 0;
    const counted = {
      length: 4001,
      slice: (from, to) => [from, to],
    };
    for (let k = 0; k <= 4000; k++) {
      Object.defineProperty(counted, k, { get: () => { reads++; return k === 4000 ? 'x' : '\n'; } });
    }
    assert.deepEqual(hook.withoutFinalNewlines(counted), [0, 4001]);
    assert.equal(reads, 1);
  });
  test('property: as the pattern it replaces', () => {
    fc.assert(
      fc.property(textOf(['\n', 'x', ' ', '\r']), (text) => {
        assert.equal(hook.withoutFinalNewlines(text), text.replace(/\n+$/, ''), JSON.stringify(text));
      }),
      RUNS,
    );
  });
  test('a printed name with newlines after it is read', () => {
    assert.equal(judged(`cat "$(printf '.env\\n\\n')"`).code, 'secret-read');
  });
});

describe('#7979 the work of a helper grows in proportion to the command', () => {
  for (const [name, command] of LINEAR) {
    test(name, () => {
      const one = judged(command(2000));
      const two = judged(command(4000));
      assert.ok(one.helper > 100, `${one.helper} counted steps: the helper is not counted`);
      assert.ok(two.helper <= 2.2 * one.helper + 100, `${two.helper} counted steps at twice the size of ${one.helper}`);
    });
    test(`denied: ${name}, then a protected file`, () => {
      assert.notEqual(judged(`${command(2000)}\ncat .env`).code, null);
    });
  }
});

const EMPTY_HERE_STRINGS = "<<<'' ".repeat(1365);
const TRUE_COMMANDS = 'true; '.repeat(1365);

// [name, a command whose work grows with the square of its size]
const CHARGED = [
  ['a parallel word with many dots', `parallel echo {.} ::: a${'.a'.repeat(6000)}`],
  ['many commands in a group with many here-strings', `echo a | { ${'cat; '.repeat(3200)} } ${'<<<x '.repeat(3200)} | bash`],
  ['many commands in a compound with many here-strings', `echo a | for i in 1; do ${'cat; '.repeat(3200)} done ${'<<<x '.repeat(3200)} | bash`],
  ['other commands in a group with many empty here-strings', `echo a | { ${TRUE_COMMANDS} } ${EMPTY_HERE_STRINGS} | bash`],
  ['other commands in a compound with many empty here-strings', `echo a | for i in 1; do ${TRUE_COMMANDS} done ${EMPTY_HERE_STRINGS} | bash`],
  ['many commands in a group with many here-documents', `echo a | { ${'cat; '.repeat(2184)} } ${'<<E '.repeat(2730)}| bash\n${'E\n'.repeat(2730)}`],
  ['wrappers between many shell keywords', `${'! env '.repeat(5461)}ls`],
  ['many find actions that run a shell with many empty here-strings', `find . ${"-exec bash ';' ".repeat(1000)} ${"<<<'' ".repeat(2700)}`],
];

// The work is refused while the command is read, before a command in front of it is judged.
const REFUSED_AT_ONCE = [
  ['many words that open with `{(`', (k) => `echo ${'{( '.repeat(k)}`],
  ['many words that open with `{(` and are closed late', (k) => `echo ${'{( '.repeat(k)}${')'.repeat(k)}`],
];

describe('#7979 work that grows with the square is charged and refused', () => {
  for (const [name, cmd] of CHARGED) {
    test(`denied as too complex: ${name}`, () => {
      assert.equal(judged(cmd).code, 'command-too-complex');
    });
  }
  // The guard finds the read before it reaches the work of these commands.
  for (const [name, cmd] of CHARGED) {
    test(`denied for the protected file: ${name}, after it is read`, () => {
      assert.equal(judged(`cat .env; ${cmd}`).code, 'secret-read');
    });
  }
  for (const [name, command] of REFUSED_AT_ONCE) {
    test(`denied as too complex: ${name}`, () => {
      assert.equal(judged(command(4096)).code, 'command-too-complex');
    });
  }
  test('denied for the protected file: a few words that open with `{(`, after it is read', () => {
    assert.equal(judged(`cat .env; echo ${'{( '.repeat(512)}${')'.repeat(512)}`).code, 'secret-read');
  });

  const SHORT = [
    'echo {( x', 'ls {(echo hi); }', 'parallel cat {.} ::: a.b.c', 'echo a | { cat; cat; } <<<x | bash',
    'echo a | for i in 1 2; do cat; done <<<x | grep a',
  ];
  for (const cmd of SHORT) test(`not too complex: ${cmd}`, () => assert.notEqual(judged(cmd).code, 'command-too-complex'));
});

// `k` groups, each in the next one, each piped through `cat`; with `differ`, each level adds a text of its own.
const nestedGroups = (k, differ) => {
  let inner = 'echo a; ';
  for (let level = 1; level < k; level++) inner = `{ ${inner}} | cat; ${differ ? `echo b${level}; ` : ''}`;
  return `{ ${inner}} | xargs cat; `;
};

// Each writer of `APPENDS` must run: without the second `A+=env` the value of `A` is not the one git reads.
const APPENDS = ['echo A+=env', 'echo "A+=\' cat .\'"', 'echo A+=env'];
const PRINTED_APPENDS = APPENDS.map((writer) => writer.replace('echo ', "printf '%s\\n' "));
const ALIAS = 'git --config-env=alias.r=A r';
const intoSource = (writers) => `export A='!'; ${writers} | { . /dev/stdin; ${ALIAS}; }`;

describe('#7979 a text that comes two times is read two times', () => {
  const SHAPES = [
    ['a brace group', intoSource(`{ ${APPENDS.join('; ')}; }`)],
    ['a subshell', intoSource(`(${APPENDS.join('; ')})`)],
    ['an if', intoSource(`if true; then ${APPENDS.join('; ')}; fi`)],
    ['a group and cat', intoSource(`{ ${APPENDS.join('; ')}; } | cat`)],
    ['printf writers', intoSource(`{ ${PRINTED_APPENDS.join('; ')}; }`)],
    ['a sourced process substitution', `export A='!'; source <(${PRINTED_APPENDS.join('; ')}); ${ALIAS}`],
  ];
  for (const [name, cmd] of SHAPES) test(`denied: ${name}`, () => assert.equal(judged(cmd).code, 'secret-read'));

  // The model: no text is left out and the order is kept.
  const texts = fc.array(fc.constantFrom('A+=env', 'A+=x', 'ls', 'true'), { minLength: 2, maxLength: 8 });
  const wordsOf = (line) => hook.tokenize(line, false).tokens.filter((t) => t.kind === 'word');

  test('property: the scripts of piped writers are the list of what each writes', () => {
    fc.assert(
      fc.property(texts, (written) => {
        hook.judgeBashCommand('ls');
        const stages = written.map((text) => {
          const words = wordsOf(`echo ${text}`);
          return { words, cmdWords: words, feeds: { heredocs: [], hereStrings: [] } };
        });
        // Then the bytes of all of them; the stages are given nearest first.
        const bytes = [...written].reverse().map((text) => `${text}\n`).join('');
        assert.deepEqual(hook.stageScripts(stages, { work: 0 }), [...written, bytes]);
      }),
      RUNS,
    );
  });

  test('property: the scripts of a process substitution are each written text, then all as lines and as bytes', () => {
    fc.assert(
      fc.property(texts, (written) => {
        hook.judgeBashCommand('ls');
        const inner = written.map((text) => `echo ${text}`).join('; ');
        const bytes = written.map((text) => `${text}\n`).join('');
        assert.deepEqual(hook.reconstructedProcsubs(inner, false, { work: 0 }), [...written, written.join('\n'), bytes]);
      }),
      RUNS,
    );
  });

  // The same three pieces in each way a text is written. Each one must be read two times where it comes two times.
  const quotedPiece = (piece) => (piece.includes("'") ? `"${piece}"` : `'${piece}'`);
  const FORMS = [
    ['echo', (p) => `echo ${quotedPiece(p)}; `],
    ['printf', (p) => `printf '%s\\n' ${quotedPiece(p)}; `],
    ['cat and a here-string', (p) => `cat <<<${quotedPiece(p)}; `],
    ['tee and a here-string', (p) => `tee f <<<${quotedPiece(p)}; `],
    ['cat and a here-document', (p) => `cat <<E\n${p}\nE\n`],
    ['echo -e', (p) => `echo -e ${quotedPiece(p)}; `],
  ];
  const PIECES = ['A+=env', "A+=' cat .'", 'A+=env'];
  const piped = (writers) => `export A='!'; { ${writers}} | { . /dev/stdin; ${ALIAS}; }`;
  const sourced = (writers) => `export A='!'; source <(${writers}); ${ALIAS}`;
  for (const [name, form] of FORMS) {
    for (const [sinkName, sink] of [['piped', piped], ['sourced', sourced]]) {
      test(`denied: three writers with ${name}, ${sinkName}`, () => {
        assert.equal(judged(sink(PIECES.map(form).join(''))).code, 'secret-read');
      });
    }
  }

  // The writes of all segments are read in written order: the pieces differ and do not read the same backwards, so a
  // reading in any other order does not give the same file name. These forms, for example, are not read in order and
  // belong to #7977: a group with its own redirect, feed or pipe; `&&`, `||`, conditions and functions that do not run;
  // a loop body, which is read once; a chain of pipes without a group; `exec` redirects; `printf %d`; `cat -n`;
  // `builtin echo`.
  const WRITTEN = [
    ['three pieces', ["A+='cat '", 'A+=.', 'A+=env']],
    ['a repeat before a later new text', ["A+='cat '", 'A+=.', 'A+=/', 'A+=.', 'A+=env']],
  ];
  const intoBash = (writers) => `{ ${writers}echo '${ALIAS}'; } | A='!' bash`;
  for (const [pieceName, pieces] of WRITTEN) {
    for (const [name, form] of FORMS) {
      for (const [sinkName, sink] of [['sourced', sourced], ['a piped group', piped], ['a pipe into bash', intoBash]]) {
        test(`denied: ${pieceName} with ${name}, ${sinkName}`, () => {
          assert.equal(judged(sink(pieces.map(form).join(''))).code, 'secret-read');
        });
      }
    }
  }
  // The control: the same pieces written in the reverse order name no file. A piped group is not a row: the guard also
  // reads its stages nearest first, which is the order that names the file.
  for (const [name, form] of FORMS) {
    for (const [sinkName, sink] of [['sourced', sourced], ['a pipe into bash', intoBash]]) {
      test(`permitted: three pieces in the reverse order with ${name}, ${sinkName}`, () => {
        assert.equal(judged(sink(["A+=env", 'A+=.', "A+='cat '"].map(form).join(''))).code, null);
      });
    }
  }

  const JOINED_BYTES = [
    "bash <(printf 'cat .'; printf env)",
    "bash <(printf 'cat .'; cat <<<env)",
    `export A='!'; source <(printf '%s\\n' "A+='cat '"; printf '%s\\n' A+=.; printf '%s\\n' A+=env); ${ALIAS}`,
    `export A='!'; { echo "A+='cat '"; echo A+=.; echo A+=env; echo '${ALIAS}'; } | bash`,
    "{ printf 'cat .'; printf env; } | bash",
  ];
  for (const cmd of JOINED_BYTES) test(`denied: ${JSON.stringify(cmd)}`, () => assert.equal(judged(cmd).code, 'secret-read'));

  // Each row is the two writers after `printf 'cat .'`: one that gives the reader `env`, and a control that does not.
  const NEXT_WRITER = [
    ['a here-document after a here-string is the input', 'cat <<<zzz <<E\nenv\nE\n', 'cat <<E <<<zzz\nenv\nE\n'],
    ['a file after a here-string is the input', 'cat </dev/null <<<env', 'cat <<<env </dev/null'],
    ['a here-string on another descriptor is not the input', 'cat <<<env 3<<<zzz', 'cat <<<zzz 3<<<env'],
    ['a here-document on another descriptor is not the input', 'cat <<<env 3<<E\nzzz\nE\n', 'cat <<<zzz 3<<E\nenv\nE\n'],
    ['`>&2` gives the reader nothing', 'echo zzz >&2; printf env', 'echo zzz; printf env'],
    ['`1>&2` gives the reader nothing', 'echo zzz 1>&2; printf env', 'echo zzz >&1; printf env'],
    ['`>/dev/stderr` gives the reader nothing', 'echo zzz >/dev/stderr; printf env', 'echo zzz >/dev/stdout; printf env'],
    ['`>/dev/fd/2` gives the reader nothing', 'echo zzz >/dev/fd/2; printf env', 'echo zzz >/dev/fd/1; printf env'],
    ['a reserved word before a writer', 'for i in 1; do printf env; done', 'for i in 1; do printf zzz; done'],
  ];
  for (const [name, writer, control] of NEXT_WRITER) {
    const commandFor = (next) => `bash <(printf 'cat .'; ${next})`;
    test(`denied: ${name}`, () => assert.equal(judged(commandFor(writer)).code, 'secret-read'));
    test(`permitted: the control for "${name}"`, () => assert.equal(judged(commandFor(control)).code, null));
  }

  // A writer to standard error can still reach the reader, so both texts are judged: each command gives the reader
  // `env` from its second writer, and its control gives `zzz`.
  const TO_STDERR = [
    ['a group with `2>&1`', (w) => `{ printf 'cat .'; printf ${w} >&2; } 2>&1 | bash`],
    ['a subshell with `2>&1`', (w) => `(printf 'cat .'; printf ${w} >&2) 2>&1 | bash`],
    ['a group piped with `|&`', (w) => `{ printf 'cat .'; printf ${w} >&2; } |& bash`],
    ['after `exec 2>&1`', (w) => `exec 2>&1; bash <(printf 'cat .'; printf ${w} >&2)`],
    ['a group with `2>&1` in a process substitution', (w) => `bash <({ printf 'cat .'; printf ${w} >&2; } 2>&1)`],
  ];
  for (const [name, commandFor] of TO_STDERR) {
    test(`denied: standard error reaches the reader, ${name}`, () => assert.equal(judged(commandFor('env')).code, 'secret-read'));
    test(`permitted: the control for ${name}`, () => assert.equal(judged(commandFor('zzz')).code, null));
  }

  const INPUT_AND_OUTPUT = [
    ['`>& 2` is standard error', 'echo zzz >& 2; printf env', 'echo zzz; printf env'],
    ['`>&2` before `2>/dev/null`', 'echo zzz >&2 2>/dev/null; printf env', 'echo zzz 2>/dev/null; printf env'],
    ['`>&2` after `2>/dev/null`', 'echo zzz 2>/dev/null >&2; printf env', 'echo zzz 2>/dev/null; printf env'],
    ['`<<-` removes the leading tabs', 'cat <<-E\n\tenv\nE\n', 'cat <<E\n\tenv\nE\n'],
    ['`<&0` keeps the input', 'cat <<<env <&0', 'cat <<<zzz <&0'],
    ['`<&3` takes the input of descriptor 3', 'cat 3<<<env <&3', 'cat <<<env 3<<<zzz <&3'],
    ['a descriptor that is not known keeps the input', 'cat <<<env <&3', 'cat <<<zzz <&3'],
    ['a `cat` with an input that is not known may write nothing', "echo -e 'env\\c'; cat <<<zzz <&3", "echo -e 'zzz\\c'; cat <<<env <&3"],
  ];
  for (const [name, writer, control] of INPUT_AND_OUTPUT) {
    const commandFor = (next) => `bash <(printf 'cat .'; ${next})`;
    test(`denied: ${name}`, () => assert.equal(judged(commandFor(writer)).code, 'secret-read'));
    test(`permitted: the control for "${name}"`, () => assert.equal(judged(commandFor(control)).code, null));
  }

  // Of a here-string and a here-document on one descriptor the last one is what `<&3` copies.
  const thirdInput = (body) => `{ printf 'cat .'; cat 3<<<zzz 3<<E <&3\n${body}\nE\n} | bash`;
  test('denied: `<&3` takes a here-document after a here-string', () => assert.equal(judged(thirdInput('env')).code, 'secret-read'));
  test('permitted: the control for the here-document of descriptor 3', () => assert.equal(judged(thirdInput('yyy')).code, null));

  // A here-document in a piped group is its `cat`'s input: without it the other two writes would name the file.
  test('permitted: a here-document between two writers of a piped group', () => {
    assert.equal(judged(intoBash("printf '%s\\n' A+=.; cat <<E\nA+='cat '\nE\necho A+=env; ")).code, null);
  });

  // `\c` ends the output of `echo -e` and of `printf '%b'`, with no line break.
  const ENDED = [
    ['echo -e', "echo -e 'cat .\\czzz'", "echo -e 'cat .zzz\\c'"],
    ["printf '%b'", "printf '%b' 'cat .\\czzz'", "printf '%b' 'cat .zzz\\c'"],
  ];
  for (const [name, writer, control] of ENDED) {
    const commandFor = (first) => `bash <(${first}; printf env)`;
    test(`denied: \`\\c\` ends the output of ${name}`, () => assert.equal(judged(commandFor(writer)).code, 'secret-read'));
    test(`permitted: the control for \`\\c\` with ${name}`, () => assert.equal(judged(commandFor(control)).code, null));
  }

  // Writers of both kinds (`echo` and `printf`, `cat` and `tee`).
  const MIXED = [['printf', 'cat', 'printf'], ['cat', 'printf', 'cat'], ['echo -e', 'tee', 'printf']];
  const formOf = (kind) => FORMS.find(([name]) => name === kind || name === `${kind} and a here-string`)[1];
  const MIXED_SINKS = [
    ['sourced', sourced],
    ['a sourced group with a pipe', (writers) => sourced(`{ ${writers}} | cat`)],
    ['piped', piped],
  ];
  for (const kinds of MIXED) {
    for (const [sinkName, sink] of MIXED_SINKS) {
      const commandFor = (pieces) => sink(pieces.map((piece, k) => formOf(kinds[k])(piece)).join(''));
      test(`denied: ${kinds.join(', ')}, ${sinkName}`, () => assert.equal(judged(commandFor(PIECES)).code, 'secret-read'));
      test(`permitted: ${kinds.join(', ')} with harmless pieces, ${sinkName}`, () => {
        assert.equal(judged(commandFor(['A+=x', 'B+=y', 'C=z'])).code, null);
      });
    }
  }

  test('property: the three pieces with other commands between them are denied', () => {
    const form = fc.nat(FORMS.length - 1);
    const other = fc.array(fc.constantFrom('echo ls; ', 'cat <<<true; ', 'true; '), { maxLength: 2 });
    const spec = fc.record({ forms: fc.tuple(form, form, form), others: fc.tuple(other, other, other, other), isSourced: fc.boolean() });
    fc.assert(
      fc.property(spec, ({ forms, others, isSourced }) => {
        const written = PIECES.map((piece, k) => FORMS[forms[k]][1](piece) + others[k + 1].join(''));
        const command = (isSourced ? sourced : piped)(others[0].join('') + written.join(''));
        assert.equal(judged(command).code, 'secret-read', command);
      }),
      { seed: 7979, numRuns: 300 },
    );
  });

  // A compound's joined output: the choices are made with no copy of the pieces, so work follows the number of pieces.
  const JOINED = [
    ['64 choices', 250, (n) => `{ ${'cat <<<a <<<b; '.repeat(6)}${'echo a; '.repeat(n)}} | xargs cat; cat .env`],
    ['one choice', 4000, (n) => `{ ${'echo a; '.repeat(n)}} | xargs cat; cat .env`],
  ];
  const allWork = () => {
    const { scan, reader, helper } = hook.workSpent();
    return scan + reader + helper;
  };
  for (const [name, n, command] of JOINED) {
    test(`joined outputs with ${name}: the protected read is denied and the work grows with the pieces`, () => {
      assert.equal(judged(command(n)).code, 'secret-read');
      const one = allWork();
      assert.equal(judged(command(2 * n)).code, 'secret-read');
      assert.ok(allWork() <= 2.2 * one, `${allWork()} at twice the size of ${one}`);
    });
  }

  // The characters of one long body are charged for each new string, not for each list that holds it.
  const body = (line) => line.repeat(Math.floor(300000 / line.length));
  for (const [name, head] of [['cat into bash', 'cat <<E | cat | bash'], ['tee into sh', 'tee f <<E | sh']]) {
    test(`permitted: a here-document of 300,000 characters with escaped dollars through ${name}`, () => {
      assert.equal(judged(`${head}\n${body('echo \\$HOME\n')}E\n`).code, null);
    });
  }

  test('permitted: a function with 4,097 here-document writes before an xargs', () => {
    const writes = Array.from({ length: 4097 }, (_, k) => `cat > f${k} <<E\nx${k}\nE\n`).join('');
    assert.equal(judged(`f() {\n${writes}}\nxargs cat <<<a\n`).code, null);
  });

  test('permitted: a group of 4,200 echo lines into bash', () => {
    const lines = Array.from({ length: 4200 }, (_, k) => `echo rm f${k}\n`).join('');
    assert.equal(judged(`{\n${lines}} | bash\n`).code, null);
  });
});

describe('#7979 a list of texts is charged', () => {
  for (const [name, differ] of [['equal texts', false], ['a different text at each level', true]]) {
    for (const k of [12, 14, 20, 26, 30, 60]) {
      test(`denied: ${k} nested groups with ${name}`, () => {
        assert.notEqual(judged(nestedGroups(k, differ)).code, null);
      });
    }
    test(`denied: six times 26 nested groups with ${name}, then a protected file`, () => {
      assert.notEqual(judged(`${nestedGroups(26, differ).repeat(6)}cat .env`).code, null);
    });
  }

  const quoted = (text) => `'${text.replace(/'/g, "'\\''")}'`;
  const WRAPPERS = [
    (s) => `{ ${s}\n}`, (s) => `( ${s}\n)`, (s) => `if true\nthen ${s}\nfi`, (s) => `for i in 1\ndo ${s}\ndone`,
    (s) => `while read i\ndo ${s}\ndone`, (s) => `echo $(${s}\n)`, (s) => `cat <(${s}\n)`,
    (s) => `bash -c ${quoted(s)}`, (s) => `eval ${quoted(s)}`,
  ];
  const PIPES = ['', ' | cat', ' | tee f', ' | xargs cat', ' | bash'];
  const LEAVES = ['cat <<<x', "cat <<<''", 'cat <<E\ny\nE\n', 'echo a', 'printf %s b'];
  const grammar = fc.record({
    leaf: fc.constantFrom(...LEAVES),
    levels: fc.array(fc.record({
      wrap: fc.nat(WRAPPERS.length - 1), pipe: fc.constantFrom(...PIPES), beside: fc.option(fc.constantFrom(...LEAVES)),
    }), { minLength: 1, maxLength: 30 }),
    copies: fc.integer({ min: 8, max: 10 }),
  });
  // At most 500 characters: a level that would make the pattern longer is left out, with those after it.
  const patternOf = ({ leaf, levels }) => {
    let text = leaf;
    for (const { wrap, pipe, beside } of levels) {
      const next = `${WRAPPERS[wrap](text)}${pipe}${beside === null ? '' : `\n${beside}`}`;
      if (next.length > 500) break;
      text = next;
    }
    return text;
  };
  // All counted work for `copies` patterns, or null where the command is refused for its size or depth.
  const workFor = (pattern, copies) => {
    const { code } = judged(Array(copies).fill(pattern).join('\n'));
    if (code === 'command-too-complex' || code === 'nesting-too-deep') return null;
    const { scan, reader, helper } = hook.workSpent();
    return scan + reader + helper;
  };

  // Loops in loops give the largest factor, 2.84 in 1,000 such patterns: the merged stdin lists grow with each copy.
  // This sees work that grows much faster than the number of copies of one pattern. It cannot see work that no counter
  // counts, work that grows with the depth of one pattern (the rows of nested groups above stop the doubling), or a
  // command that is refused.
  test('property: two times the copies of a wrapped, piped and fed command cost at most three times the work, or are refused', () => {
    let compared = 0;
    fc.assert(
      fc.property(grammar, (spec) => {
        const pattern = patternOf(spec);
        const two = workFor(pattern, 2 * spec.copies);
        if (two === null) return;
        const one = workFor(pattern, spec.copies);
        assert.ok(one !== null && two <= 3 * one, `${one} then ${two} for ${JSON.stringify(pattern)}`);
        compared++;
      }),
      { seed: 7979, numRuns: 100 },
    );
    assert.ok(compared >= 50, `${compared} commands compared`);
  });
});

describe('#7979 a short usual command keeps its verdict', () => {
  const ALLOWED = [
    'set -a; ls', 'set -o allexport', 'set -euo pipefail', 'set -ax; npm test', 'pnpm -rc ls', '! ls', 'if true; then ls; fi',
    'parallel cat {.} ::: a::b', 'cat <<E\nEx\nE\n', 'echo $(cat <<E <<E\nx\nE\ny\nE\n)',
  ];
  for (const cmd of ALLOWED) test(`allowed: ${JSON.stringify(cmd)}`, () => assert.equal(judged(cmd).code, null));

  const DENIED = [
    '! cat .env', 'do then ! cat .env', '! A=1 ! cat .env', 'if ! env ! cat .env; then :; fi', '! A=1 gh api x -F k=@.env',
    'echo $(cat <<E <<E\nEx\nE\n); cat .env', "find . -exec xargs cat ';' <<< .env",
  ];
  for (const cmd of DENIED) test(`denied: ${JSON.stringify(cmd)}`, () => assert.equal(judged(cmd).code, 'secret-read'));
});

// The forms that were replaced, kept here as the measure of the new ones.
const OLD_ALLEXPORT_RE = /(?<![\w./-])set\s+(?:[^;&|\n]*\s)?(?:[-+][A-Za-z]*a[A-Za-z]*|[-+]o\s+a\w*)(?![\w./-])/;
const OLD_CLUSTERS = [[/^[-+][A-Za-z]*a[A-Za-z]*$/, '-+', 'a'], [/^-[a-zA-Z]*c[a-zA-Z]*$/, '-', 'c']];
const oldPrefixLineMayExist = (command) => {
  const open = /(?<!<)<<(?!<)-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([A-Za-z0-9_]+)|)/g;
  const seen = new Set();
  let m;
  while ((m = open.exec(command)) !== null) {
    const tag = m[1] ?? m[2] ?? m[3];
    if (tag === undefined || tag === '') return true;
    if (seen.has(tag)) continue;
    seen.add(tag);
    if (seen.size > 16) return true;
    for (let from = 0; ;) {
      const at = command.indexOf(tag, from);
      if (at === -1) break;
      from = at + 1;
      let k = at - 1;
      while (k >= 0 && (command[k] === ' ' || command[k] === '\t')) k--;
      const after = command[at + tag.length];
      if ((k < 0 || command[k] === '\n') && after !== undefined && after !== '\n') return true;
    }
  }
  return false;
};

const textOf = (pieces) => fc.array(fc.constantFrom(...pieces), { maxLength: 14 }).map((parts) => parts.join(''));

describe('#7979 each linear form answers as the form it replaces', () => {
  test('property: allexport in a text read again', () => {
    const PIECES = ['set', 'se', ' ', '\n', '\t', '-', '+', 'a', 'o', 'e', 'x', '_', '1', ';', '&', '|', '.', '/'];
    fc.assert(
      fc.property(textOf(PIECES), (text) => {
        assert.equal(hook.allexportIn(text), OLD_ALLEXPORT_RE.test(text), JSON.stringify(text));
      }),
      RUNS,
    );
  });

  test('property: an option cluster that holds a letter', () => {
    fc.assert(
      fc.property(textOf(['-', '+', 'a', 'c', 'B', '1', '_', ' ', '\n']), (text) => {
        for (const [old, signs, letter] of OLD_CLUSTERS) {
          assert.equal(hook.isOptionCluster(text, signs, letter), old.test(text), JSON.stringify(text));
        }
      }),
      RUNS,
    );
  });

  test('property: a line that may start with a heredoc delimiter; a tag that starts with a blank may', () => {
    const PIECES = ['<<', '-', "'", '"', '\\', 'E', 'F', ' ', '\t', '\n', 'x', '<'];
    fc.assert(
      fc.property(textOf(PIECES), (text) => {
        const got = hook.heredocPrefixLineMayExist(text);
        const old = oldPrefixLineMayExist(text);
        if (/<<-?[ \t]*(['"])[ \t]/.test(text)) assert.ok(got || !old, JSON.stringify(text));
        else assert.equal(got, old, JSON.stringify(text));
      }),
      RUNS,
    );
  });
});

// A word token as resolveCommand reads it.
const word = (text) => ({ kind: 'word', text, quoted: 'none' });

const oldSkipShellKeywords = (cmd) => {
  let current = cmd;
  while (hook.SHELL_KEYWORDS.has(current.base) && current.operands.length > 0) {
    const next = hook.resolveCommand(current.operands);
    if (!next) break;
    current = next;
  }
  return current;
};

const withFlags = (flags, run) => {
  const found = flags.map((name) => hook.stateFlags[name].get());
  for (const name of flags) hook.stateFlags[name].set(true);
  try {
    return run();
  } finally {
    flags.forEach((name, k) => hook.stateFlags[name].set(found[k]));
  }
};

// The queue as it was: a prefix line ends one body and hands the rest of the tags on in a new list.
const oldQueueBodies = (tags, text) => {
  const bodies = [];
  let pending = tags;
  for (let i = 0; pending.length > 0;) {
    let left = [];
    for (let k = 0; k < pending.length; k++) {
      let body = '';
      let terminated = false;
      let prefixEnd = -1;
      while (i < text.length) {
        const newline = text.indexOf('\n', i);
        const line = text.slice(i, newline === -1 ? text.length : newline);
        const next = newline === -1 ? text.length : newline + 1;
        if (line.startsWith(pending[k])) {
          terminated = true;
          if (line.length > pending[k].length) prefixEnd = i + pending[k].length;
          else i = next;
          break;
        }
        i = next;
        body += `${line}\n`;
      }
      bodies.push(body);
      if (prefixEnd !== -1) {
        left = pending.slice(k + 1);
        i = prefixEnd;
        break;
      }
      if (!terminated) break;
    }
    pending = left;
    // The rest of a prefix line is command text; the bodies still waiting start after its newline.
    const newline = text.indexOf('\n', i);
    if (newline === -1) break;
    i = newline + 1;
  }
  return bodies;
};

const oldBraceWordInPlace = (w, cmd) => {
  if (cmd === null || !cmd.operands.includes(w)) return false;
  for (const other of cmd.operands) {
    if (other === w) break;
    if (hook.isLauncherWord(other.text)) return false;
  }
  return cmd.base !== 'echo';
};

const oldHereStringTargets = (tokens) => {
  const out = [];
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind !== 'op' || t.dup || !t.text.endsWith('<<<')) continue;
    const target = tokens[k + 1];
    if (target && target.kind === 'word') out.push(target.text);
  }
  return out;
};

const oldPrecedingOp = (s, bySeg, sepAfter) => {
  let p = s - 1;
  while (p >= 0 && !(bySeg.get(p) || []).some((t) => t.kind === 'word')) p--;
  if (p < 0) return { op: undefined, prevSeg: -1 };
  let op;
  for (let q = p; q < s; q++) {
    const text = sepAfter.get(q);
    if (text === '\n' && q > p && (op === '|' || op === '|&')) continue;
    if (text !== undefined && !hook.GROUPING_SEPS.has(text)) op = text;
  }
  return { op, prevSeg: p };
};

// Words of a small alphabet, each word object possibly there twice.
const POOL = ['!', 'do', 'then', 'if', 'A=1', 'env', 'sudo', 'nice', '-', 'ls', 'cat', 'for', 'x', 'in', '[[', ']]'];
const wordList = fc.array(fc.constantFrom(...POOL), { minLength: 1, maxLength: 9 })
  .map((texts) => texts.map(word))
  .chain((words) => fc.boolean().map((twice) => (twice ? [...words, words[0]] : words)));

describe('#7979 each linear or kept form answers as the form it replaces: words, queue and segments', () => {
  // The helpers charge the budget of the last judged command; a short command gives them a new one.
  beforeEach(() => hook.judgeBashCommand('ls'));

  for (const flags of [[], ['furtherReading']]) {
    test(`property: the command behind shell keywords${flags.length ? ', further reading' : ''}`, () => {
      withFlags(flags, () => {
        fc.assert(
          fc.property(wordList, (words) => {
            const cmd = hook.resolveCommand(words);
            if (cmd === null) return;
            assert.deepEqual(hook.skipShellKeywords(cmd), oldSkipShellKeywords(cmd), words.map((w) => w.text).join(' '));
          }),
          { ...RUNS, numRuns: 3000 },
        );
      });
    });
  }

  test('the command behind two negations and an assignment', () => {
    const cmd = hook.resolveCommand(['!', '!', 'A=1'].map(word));
    assert.deepEqual(hook.skipShellKeywords(cmd), oldSkipShellKeywords(cmd));
  });

  test('property: the bodies of heredocs where a prefix line ends a body', () => {
    const tags = fc.array(fc.constantFrom('A', 'B'), { minLength: 1, maxLength: 4 });
    const lines = fc.array(fc.constantFrom('A', 'B', 'Ax', 'Bx', 'AB', 'x', ''), { maxLength: 9 });
    withFlags(['heredocPrefixEnds', 'tokenizingSpanBody'], () => {
      fc.assert(
        fc.property(tags, lines, fc.boolean(), (open, body, continued) => {
          const text = body.join('\n');
          const openers = open.map((tag) => `<<${tag}`).join(' ');
          // With `continued`, a closed `$( )` leaves the heredocs waiting and a line continuation reads their bodies.
          const command = continued ? `echo $(cat ${openers}) \\\n${text}` : `cat ${openers}\n${text}`;
          const got = hook.tokenize(command, false).tokens.filter((t) => t.kind === 'heredoc').map((t) => t.text);
          assert.deepEqual(got, oldQueueBodies(open, text), JSON.stringify(command));
        }),
        RUNS,
      );
    });
  });

  test('property: a brace word in place, with the first launcher word', () => {
    fc.assert(
      fc.property(wordList, fc.constantFrom('cat', 'echo'), (operands, base) => {
        const cmd = { base, operands };
        for (const w of [...operands, word('cat')]) {
          assert.equal(hook.braceWordInPlace(w, cmd), oldBraceWordInPlace(w, cmd), operands.map((o) => o.text).join(' '));
        }
      }),
      RUNS,
    );
  });

  test('property: here-string targets, asked twice', () => {
    const token = fc.oneof(
      fc.constantFrom('a', 'b', '').map(word),
      fc.record({ kind: fc.constant('op'), text: fc.constantFrom('<<<', '0<<<', '<', '>'), dup: fc.boolean() }),
    );
    fc.assert(
      fc.property(fc.array(token, { maxLength: 8 }), (tokens) => {
        assert.deepEqual(hook.hereStringTargets(tokens), oldHereStringTargets(tokens));
        assert.deepEqual(hook.hereStringTargets(tokens), oldHereStringTargets(tokens));
      }),
      RUNS,
    );
  });

  test('property: the operator before a segment, with empty segments, asked again', () => {
    const segment = fc.record({
      tokens: fc.constantFrom([], [word('a')], [{ kind: 'op', text: '>' }]),
      sep: fc.constantFrom(undefined, '|', '|&', ';', '&&', '\n', '(', ')', '{', '}'),
    });
    fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 8 }), fc.array(fc.nat(8), { maxLength: 8 }), (segments, asked) => {
        const bySeg = new Map();
        const sepAfter = new Map();
        segments.forEach(({ tokens, sep }, k) => {
          if (tokens.length > 0) bySeg.set(k, tokens);
          if (sep !== undefined) sepAfter.set(k, sep);
        });
        for (const s of [...asked, ...asked]) {
          assert.deepEqual(hook.precedingOp(s, bySeg, sepAfter), oldPrecedingOp(s, bySeg, sepAfter), `segment ${s}`);
        }
      }),
      RUNS,
    );
  });
});

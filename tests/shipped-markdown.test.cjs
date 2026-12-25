'use strict';

/**
 * #7473 — the reader behind lint-shipped-contract: which command words a shell
 * fence in shipped markdown really runs (design rows 1-15 and 23).
 *
 * The modules under test are loaded inside each test, so a missing or broken
 * module fails the test that needs it and not the whole file.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const reader = () => require('../scripts/lib/shipped-markdown.cjs');
const lint = () => require('../scripts/lint-shipped-contract.cjs');

const FILE = 'gsd-core/workflows/x.md';
const fenced = (body, lang = 'bash') => `\`\`\`${lang}\n${body}\n\`\`\`\n`;

function calls(text) {
  const { shellFences, commandCalls } = reader();
  return shellFences(text).flatMap((fence) => commandCalls(fence));
}
const names = (text) => calls(text).map((c) => c.name);

function r7(text) {
  const rule = lint().RULES.find((r) => r.id === 'R7');
  return rule.check({ files: [{ file: FILE, text }], gsdFiles: new Map() });
}
const brief = (text) => r7(text).map((f) => `${f.reason}:${f.line}`);

describe('#7473 shell fences (rows 1-4)', () => {
  for (const lang of ['bash', 'sh', 'shell', 'zsh', 'bash title="x"']) {
    test(`row 1: a ${lang} fence is read`, () => {
      assert.deepEqual(brief(fenced('frobnicate', lang)), ['disallowed_command:2']);
    });
  }

  test('row 1: tilde, indented, list-nested and CRLF fences are read with their lines', () => {
    assert.deepEqual(brief('~~~bash\nfrobnicate\n~~~\n'), ['disallowed_command:2']);
    assert.deepEqual(brief('  ```bash\n  frobnicate\n  ```\n'), ['disallowed_command:2']);
    assert.deepEqual(brief('1. step\n\n      ```bash\n      frobnicate\n      ```\n'), ['disallowed_command:4']);
    assert.deepEqual(brief('- ```bash\n  frobnicate\n  ```\n'), ['disallowed_command:2']);
    assert.deepEqual(brief('```bash\r\nfrobnicate\r\n```\r\n'), ['disallowed_command:2']);
  });

  test('row 2: bare find is refused and the message names both replacements', () => {
    const [finding, ...rest] = r7(fenced('find . -name x'));
    assert.deepEqual(rest, []);
    assert.equal(finding.reason, 'disallowed_command');
    assert.equal(finding.file, FILE);
    assert.equal(finding.line, 2);
    assert.ok(finding.detail.startsWith('find'), finding.detail);
    assert.ok(finding.detail.includes('grep --no-color --no-index --exclude-standard'), finding.detail);
    assert.ok(finding.detail.includes('glob loop'), finding.detail);
  });

  test('row 3: timeout and gtimeout are refused', () => {
    assert.deepEqual(brief(fenced('timeout 5 true\ngtimeout 5 true')), ['disallowed_command:2', 'disallowed_command:3']);
  });

  for (const call of ['grep -P x f', "grep -oP 'x' f", 'grep --perl-regexp x f', 'egrep -P x', 'fgrep -Po x', 'ls | xargs grep -P x']) {
    test(`row 4: ${call} is a disallowed flag`, () => {
      assert.deepEqual(brief(fenced(call)), ['disallowed_flag:2']);
    });
  }

  test('row 4: a -P after -- or on another command is not a grep flag', () => {
    assert.deepEqual(brief(fenced('grep -- -P file\nls -P | grep -o x')), []);
  });
});

describe('#7473 what is a command word (rows 5-12)', () => {
  test('row 5: a probe is not a call', () => {
    assert.deepEqual(brief(fenced('command -v timeout\nwhich timeout\ncommand -V find')), []);
    assert.deepEqual(names(fenced('command -v timeout')), ['command']);
  });

  test('row 5: run-with-timeout is a wrapper, and what it wraps is checked', () => {
    assert.deepEqual(names(fenced('gsd_run run-with-timeout 300 -- grep x f')), ['gsd_run', 'grep']);
    assert.deepEqual(names(fenced('gsd_run run-with-timeout "$T" ls')), ['gsd_run', 'ls']);
    assert.deepEqual(brief(fenced('gsd_run run-with-timeout 300 -- bash -c "find ."')), ['disallowed_command:2']);
  });

  const seen = [
    'true; find .', 'true && find .', 'true || find .', 'true | find .', 'true & find .',
    'if true; then find .; fi', 'for x in a; do find .; done', 'if x; then :; else find .; fi',
    '! find .', '{ find .; }', '( find . )', 'A=1 B="2 3" find .', 'env find .', 'env -u X A=1 find .',
    'exec find .', 'nohup find .', 'time find .', 'command find .', 'xargs find', 'xargs -0 -n 1 -I {} find {}',
    'while find .; do :; done', 'case "$x" in a) find . ;; esac', 'case x in\n  (a|b)\n    find .\n    ;;\nesac',
    'f() {\n  find .\n}', 'ls \\\n  && find .', '>/dev/null find .', '2>"$D/a b" find .',
  ];
  for (const body of seen) {
    test(`row 6: find is seen in ${JSON.stringify(body)}`, () => {
      assert.ok(names(fenced(body)).includes('find'), JSON.stringify(names(fenced(body))));
    });
  }

  const substituted = [
    'x=$(find .)', 'x=`find .`', 'echo "$(find .)"', 'echo "`find .`"', 'echo "a $(echo "$(find .)") b"',
    'echo ${X:-$(find .)}', 'echo $(( $(find . | wc -l) + 1 ))', 'arr=( $(find .) )', 'cat < <(find .)',
    'x=$(case y in a) find . ;; esac)', '[[ -n "$(find .)" ]]', 'for f in $(find .); do :; done',
    'cat <<EOF\n$(find .)\nEOF', 'cat <<-EOF\n\t`find .`\n\tEOF',
  ];
  for (const body of substituted) {
    test(`row 7: find is seen in ${JSON.stringify(body)}`, () => {
      assert.equal(names(fenced(body)).filter((n) => n === 'find').length, 1, JSON.stringify(names(fenced(body))));
    });
  }

  const inert = [
    "echo 'find . ; $(find .)'",
    'cat <<\'EOF\'\nfind .\n$(find .)\nEOF',
    'cat <<"EOF"\nfind .\nEOF',
    'cat <<EOF\nfind .\nEOF',
    'ls # find .\n# find .',
    "node -e '\n  find.call();\n  find(1)\n'",
    "awk '\n  find { print }\n' f",
    "jq '\n  find\n' f",
    'echo "a\nfind .\nb"',
    'echo \\$\\(find\\)',
  ];
  for (const body of inert) {
    test(`row 8: no find call in ${JSON.stringify(body)}`, () => {
      assert.ok(!names(fenced(body)).includes('find'), JSON.stringify(names(fenced(body))));
    });
  }

  test('row 8: the command after a heredoc is read, with its line', () => {
    assert.deepEqual(brief(fenced("cat <<'EOF'\nfind .\nEOF\nfind .")), ['disallowed_command:5']);
  });

  for (const body of ['bash -c "find ."', "sh -c 'find .'", 'bash -lc "find ."', "bash -ec 'x=$(find .)'", 'FOO=1 bash -c "find ."', 'xargs sh -c \'find .\'', 'bash -c "echo $(find .)"']) {
    test(`row 9: the -c payload is read in ${JSON.stringify(body)}`, () => {
      assert.equal(names(fenced(body)).filter((n) => n === 'find').length, 1, JSON.stringify(names(fenced(body))));
    });
  }

  test('row 10: a function of the same file and gsd_run pass', () => {
    const text = `${fenced('myfn() { ls; }\nfunction other {\n  ls\n}')}\n${fenced('myfn a; other b\ngsd_run query x')}`;
    assert.deepEqual(brief(text), []);
  });

  test('row 11: a dynamic command name is skipped', () => {
    assert.deepEqual(brief(fenced('$X a\n"$BIN" a\n${BIN:-x} a\n{discovered test command}\n./x.sh\n"$DIR/tool" a\n/usr/bin/env ls\n$(which node) a')), []);
  });

  const words = [
    'case "$x" in find|timeout) ls ;; *) ls ;; esac',
    'for find in timeout frobnicate; do ls; done',
    'for f in a \\\n  find; do ls; done',
    '[[ -n find && ( a < find ) ]]',
    '[[ $x =~ ^(find|b)$ ]] && ls',
    '(( find + 1 ))',
    'for ((i=0; i<find; i++)); do ls; done',
    'x=$((find + 1))',
    'arr=(find timeout "a b")',
    'arr+=(\n  find\n)',
    'echo ${find[@]} ${#find}',
    "x=$'find\\n'",
  ];
  for (const body of words) {
    test(`row 12: no command in ${JSON.stringify(body)}`, () => {
      assert.deepEqual(brief(fenced(body)), []);
    });
  }
});

describe('#7473 what is not shell or not scanned (rows 13-15, 23)', () => {
  test('row 13: a pseudo call is not_shell, once, over several lines', () => {
    assert.deepEqual(brief(fenced('Agent(\n  subagent_type="x",\n  prompt="find (it)"\n)')), ['not_shell:2']);
  });

  test('row 14: other fences, prose and inline code are not scanned', () => {
    const text = `${fenced('find .', 'js')}${fenced('find .', 'json')}${fenced('find .', 'text')}Run \`find .\` now.\nfind .\n\n\`\`\`\`markdown\n\`\`\`bash\nfind .\n\`\`\`\n\`\`\`\`\n`;
    assert.deepEqual(brief(text), []);
  });

  // The exemption of a tracked declaration belongs to the whole lint, not to one
  // rule: tests/lint-shipped-contract.test.cjs drives it through the CLI.
  test('row 15: an untracked declaration is a finding, in a fence and on any other line', () => {
    assert.deepEqual(brief(fenced('find . # gsd-scan-ignore: because')), ['disallowed_command:2', 'untracked_ignore:2']);
    assert.deepEqual(brief(fenced('find . # gsd-scan-ignore: #0')), ['disallowed_command:2', 'untracked_ignore:2']);
    assert.deepEqual(brief('text\n<!-- # gsd-scan-ignore: nope -->\n'), ['untracked_ignore:2']);
    assert.deepEqual(brief(fenced('ls # gsd-scan-ignore: http://', 'js')), ['untracked_ignore:2']);
    assert.deepEqual(brief(fenced('echo "gsd-scan-ignore: #1"; find .')), ['disallowed_command:2']);
  });

  const refused = [
    ['a literal path', fenced('/usr/bin/find .'), 2],
    ['a literal eval string', fenced('eval "find ."'), 2],
    ['a quoted heredoc fed to a shell', fenced("bash <<'EOT'\nfind .\nEOT"), 3],
    ['an unquoted heredoc fed to a shell', fenced('bash <<EOT\nx=$(find .)\nEOT'), 3],
    ['a fence with no language', fenced('find . -name x', ''), 2],
    ['a timed group', fenced('time { find .; }'), 2],
    ['time with an option', fenced('time -p find .'), 2],
    ['time with an assignment', fenced('time A=1 find .'), 2],
    ['time with an option and an assignment', fenced('time -p A=1 find .'), 2],
    ['a fence with no language beside pseudo code', fenced('Agent(x)\nfind src -name x', ''), 3],
    ['a fence with no language, a path with a slash', fenced('Agent(x)\nfind src/api | head', ''), 3],
  ];
  for (const [label, text, line] of refused) {
    test(`a refused command is found once in ${label}`, () => {
      assert.deepEqual(brief(text), [`disallowed_command:${line}`]);
    });
  }

  test('what only looks like a refused command is not one', () => {
    for (const text of [
      fenced('time -p ls'),
      fenced('eval "$CMD"'),
      fenced("cat <<'EOT'\nfind .\nEOT"),
      fenced("bash x.sh <<'EOT'\nfind .\nEOT"),
      fenced('src/\n  find.ts\nAgent(x)', ''),
      fenced("don't find (this)", ''),
      fenced("don't\nfind the file\nAgent(x)", ''),
    ]) {
      assert.deepEqual(brief(text), [], text);
    }
  });

  for (const [label, text, line] of [
    ['fence', 'a\n```bash\nls\n', 2],
    ['fence of another language', '```text\nx\n\n```bash\nfind .\n', 1],
    ['single quote', fenced("ls\necho 'x\nls"), 3],
    ['double quote', fenced('echo "x'), 2],
    ['substitution', fenced('x=$(ls'), 2],
    ['heredoc', fenced('cat <<EOF\nx'), 2],
  ]) {
    test(`row 23: an unterminated ${label} is unparsed_shell`, () => {
      assert.ok(brief(text).includes(`unparsed_shell:${line}`), JSON.stringify(brief(text)));
    });
  }

  test('row 23: an unterminated fence does not hide the calls in it', () => {
    assert.ok(brief('```bash\nfind .\n').includes('disallowed_command:2'));
  });
});

describe('#7473 the reader interface', () => {
  test('commandCalls gives name, args and file line', () => {
    assert.deepEqual(calls(`# t\n\n${fenced('ls -a "b c"')}`), [{ name: 'ls', args: ['-a', 'b c'], line: 4 }]);
  });

  test('logicalLines joins continuations and multi-line quotes and drops heredoc bodies', () => {
    const { shellFences, logicalLines } = reader();
    const [fence] = shellFences(fenced("ls \\\n  -a\necho 'x\ny'\ncat <<'EOF'\nbody\nEOF\nls"));
    assert.deepEqual(logicalLines(fence).map((l) => l.line), [2, 4, 6, 9]);
  });
});

describe('#7473 properties', () => {
  const PREFIXES = ['', 'A=1 ', 'env ', 'exec ', 'nohup ', 'time ', 'command ', '! ', 'xargs '];
  const SEPARATORS = ['', 'ls; ', 'ls && ', 'ls || ', 'ls | ', 'ls\n', '{ ', '( '];
  const CLOSE = { '{ ': '; }', '( ': ' )' };
  // `$( (…) )` needs the space: `$((` opens arithmetic.
  const WRAPPERS = [(s) => `x=$( ${s})`, (s) => `echo "$( ${s})"`, (s) => `echo "\${V:-$( ${s})}"`, (s) => `if true; then ${s}\nfi`];

  const position = fc.record({
    prefix: fc.constantFrom(...PREFIXES),
    separator: fc.constantFrom(...SEPARATORS),
    wraps: fc.array(fc.constantFrom(...WRAPPERS), { maxLength: 3 }),
    before: fc.nat(4),
  });

  test('row 9 property: a command word at any command position is found once, with its line', () => {
    fc.assert(
      fc.property(position, ({ prefix, separator, wraps, before }) => {
        const inner = `${separator}${prefix}frobnicate arg${CLOSE[separator] || ''}`;
        const body = 'ls\n'.repeat(before) + wraps.reduce((acc, wrap) => wrap(acc), inner);
        const found = calls(fenced(body)).filter((c) => c.name === 'frobnicate');
        const expected = 2 + before + (separator === 'ls\n' ? 1 : 0);
        assert.deepEqual(found.map((c) => c.line), [expected], JSON.stringify(body));
      }),
    );
  });

  test('row 10 property: the same word quoted, commented or in a heredoc is never found', () => {
    const HIDE = [
      (s) => `echo '${s}'`,
      (s) => `ls # ${s.replace(/\n/g, ' ')}`,
      (s) => `cat <<'EOF'\n${s}\nEOF`,
    ];
    fc.assert(
      fc.property(position, fc.constantFrom(...HIDE), ({ prefix, separator, wraps }, hide) => {
        const inner = `${separator}${prefix}frobnicate arg${CLOSE[separator] || ''}`;
        const body = hide(wraps.reduce((acc, wrap) => wrap(acc), inner));
        assert.ok(!names(fenced(body)).includes('frobnicate'), JSON.stringify(body));
      }),
    );
  });
});

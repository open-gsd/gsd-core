'use strict';

// #7977: the secret-read guard refuses a shell form that it does not read with certainty, when the command names a
// protected file, with the code `shell-form-unread`. Each row has a control with README.md or .env.example.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const {
  hookApi,
  runHook,
  bash,
  assertBlocked,
  assertBashAllowed,
  assertBashBlocked,
  bashVerdict,
  PROPERTY_RUNS,
} = require('./helpers/secret-read-guard-harness.cjs');

const UNREAD = { code: 'shell-form-unread' };
const BODY_JOIN = 'cat <<E\\nx\\\\\\nE\\ncat <<F\\nE\\ncat .env\\nF';

// Each row is `[matrix row, command]`. A command names `.env`, or writes it in pieces.
const FORM_ROWS = [
  [1, "echo $(( ' ${ cat .env; } ' ))"],
  [1, "echo $(( ' ${| cat .env; } ' ))"],
  [1, "(( ' ${ cat .env; } ' ))"],
  [1, "for (( i=' ${ cat .env; } '; 0; )); do :; done"],
  [1, "echo $[ ' ${ cat .env; } ' ]"],
  [2, "bash >&f -c 'cat .env'"],
  [2, 'xargs >&f cat <<< .env'],
  [2, 'sh <&"0" -c \'cat .env\''],
  [2, 'cat >&ls .env'],
  [2, 'env >&2"" bash -c \'cat .env\''],
  [2, "x=0; sh <&$x -c 'cat .env'"],
  [3, 'env -S \'sh -c "\\r#;cat .env"\''],
  [3, `env -S 'sh -c "${BODY_JOIN}"'`],
  [3, `eval $'${BODY_JOIN}'`],
  [3, `bash -c $'${BODY_JOIN}'`],
  [4, "echo ${x:-$(cat <<A)}\n'\nA\ncat .env"],
  [4, "echo ${x:-$(case x in x) cat <<A;; esac)}\n'\nA\ncat .env"],
  [5, 'echo "$(cat <\\\n<A)"\n"\nA\ncat .env'],
  [5, 'echo "$(cat <\\\n<A)"\n\'\nA\ncat .env'],
  [5, 'echo "$(case x in x) cat <\\\n<A;; esac)"\n"\nA\ncat .env'],
  [6, 'echo hi <<`E \\`x`cat .env`'],
  [6, "sh -c 'echo hi <<`E \\`x`cat .env`'"],
];

// Writers of a command reader that are not read in order (the forms added at the end of the diagnosis).
const WRITER_ROWS = [
  ['a group with its own redirect', "{ { printf 'cat .'; printf env >&2; } 2>&1; echo log >&2; } | bash"],
  ['a list that does not run', "{ printf 'cat .'; false && echo x; printf env; } | sh"],
  ['a function that does not run', "{ printf 'cat .'; f() { echo x; }; printf env; } | bash"],
  ['eval of a substitution', 'eval "$(cat <<<\'cat .\'; echo x >&2; cat <<<env)"'],
  ['/proc/self/fd/2 as output', "{ printf 'cat .'; echo log >/proc/self/fd/2; printf env; } | bash"],
  ['a chain of descriptors', "{ printf 'cat .'; cat 3<<<env 4<&3 <<<junk <&4; } | bash"],
  ['a copied descriptor with a later here-document', "{ printf 'cat .'; cat 3<<E <&3 3<<F\nenv\nE\nx\nF\n} | bash"],
  ['a copied descriptor of a file', "{ printf 'cat .'; cat 3<<E 3</dev/null <&3\nx\nE\nprintf env; } | bash"],
];

// Writer forms that the reading in written order already refuses as a read (#7979).
const READ_ROWS = [
  ['exec redirect', "{ exec 2>&1; printf 'cat .'; printf env >&2; } | bash"],
  ['printf %d', "{ printf 'cat .'; printf '%d' x >/dev/null; printf env; } | bash"],
  ['cat -n', "{ printf 'cat .'; cat -n <<< x >&2; printf env; } | bash"],
  ['builtin echo', "{ builtin echo -n 'cat .'; builtin echo env; } | bash"],
  ['<<- in a cat that a group feeds', "{ printf 'cat .'; { cat <<-E\n\tenv\nE\n}; } | bash"],
  ['a variable built from pieces', "{ { printf 'a=.e\\n'; printf 'b=nv\\n' >&2; } 2>&1; echo 'cat $a$b'; } | bash"],
];

// Each row is `[point, command, control]`: forms that the first change did not find.
const SHORT_LIST = "{ printf 'cat .'; false && echo x; printf env; }";
const SUBSTITUTED = "cat <<<'cat .'; echo x >&2; cat <<<env";
const CONTROL_SUBSTITUTED = "cat <<<'cat .'; echo x >&2; cat <<<txt";
const substituted = (head, tail = '') => [`${head}${SUBSTITUTED}${tail}`, `${head}${CONTROL_SUBSTITUTED}${tail}`];
const NESTED = `bash -c "bash -c \\$'${BODY_JOIN.replace(/\\/g, '\\\\')}'"`;
const ROUND2_REFUSED = [
  ['name without quotes', "bash >&f -c 'cat .e\"\"nv'", "bash >&f -c 'cat READ\"\"ME'"],
  ['name without quotes', "cat >&ls .e''nv", "cat >&ls READ''ME"],
  ['name without backslashes', "bash >&f -c 'cat .e\\nv'", "bash >&f -c 'cat READ\\ME'"],
  ['name without quotes', "echo $(( ' ${ cat .e''nv; } ' ))", "echo $(( ' ${ cat READ''ME; } ' ))"],
  ['second eval', ...substituted('eval "$(ssh-agent)"; eval "$(', ')"')],
  ['eval --', ...substituted('eval -- "$(', ')"')],
  ['eval of a list', ...substituted('eval "true; $(', ')"')],
  ['eval of backquotes', ...substituted('eval `', '`')],
  ['shell -c of a substitution', ...substituted('bash -c "$(', ')"')],
  ['shell here-string of a substitution', ...substituted('bash <<< "$(', ')"')],
  ['here-string that is a name', 'cat "$(cat <<<.env)"', 'cat "$(cat <<<README.md)"'],
  ['braced escape for env', "env -S $'sh -c \"\\x{d}#;cat .env\"'", "env -S $'sh -c \"\\x{d}#;cat README.md\"'"],
  ['after an apostrophe', `cat <<Z\ndon't\nZ\nbash -c $'${BODY_JOIN}'`, "cat <<Z\ndon't\nZ\nbash -c $'ls README.md'"],
  ['escaped $ quote', NESTED, NESTED.replace('.env', 'README.md')],
  ['continued line in >&', "cat >\\\n&ls .env", "cat >\\\n&ls README.md"],
  ['continued line in <&', "sh <\\\n&\"0\" -c 'cat .env'", "sh <\\\n&\"0\" -c 'cat README.md'"],
  ['zsh &>|', "zsh -c 'bash &>|f -c \"cat .env\"'", "zsh -c 'bash &>|f -c \"cat README.md\"'"],
  ['continued line in a tag', 'echo hi <<\\\n`E \\`x`cat .env`', 'echo hi <<\\\n`E \\`x`cat README.md`'],
  ['quoted blank before a backquote', 'echo hi <<"E "`x`\ncat .env', 'echo hi <<"E "`x`\ncat README.md'],
  ['escaped blank before a backquote', 'echo hi <<E\\ `x`\ncat .env', 'echo hi <<E\\ `x`\ncat README.md'],
  ['three pieces', "{ printf 'cat .'; false && echo x; printf e; printf nv; } | bash", "{ printf 'cat .'; false && echo x; printf t; printf xt; } | bash"],
  ['octal escape and %s', "{ printf 'cat %s' '.'; false && echo x; printf '\\145nv'; } | bash", "{ printf 'cat %s' '.'; false && echo x; printf '\\164xt'; } | bash"],
  ['echo with \\c', "{ echo -en 'cat .\\c'; false && echo x; echo env; } | bash", "{ echo -en 'cat .\\c'; false && echo x; echo txt; } | bash"],
  ['glob in the last piece', "{ printf 'cat .e'; false && echo x; printf 'n?'; } | bash", "{ printf 'cat .t'; false && echo x; printf 'x?'; } | bash"],
  ...['mksh', 'fish', 'bash5', '"$SHELL"', "b''ash"].map((reader) => ['reader', `${SHORT_LIST} | ${reader}`, `${SHORT_LIST.replace('env', 'txt')} | ${reader}`]),
  ['env -S with a path', '/usr/bin/env -S \'sh -c "\\r#;cat .env"\'', '/usr/bin/env -S \'sh -c "\\r#;cat README.md"\''],
  ['>& /dev/null before words', "bash >&/dev/null -c 'cat .env'", "bash >&/dev/null -c 'cat README.md'"],
  // `>& word` is certain only for a plain file name at the end of its command.
  ['>& word before words', "bash >& f -c 'cat .env'", "bash >& f -c 'cat README.md'"],
  ['<& word', 'cat <&log; ls .env', 'cat <&log; ls README.md'],
  ['>& variable', 'cmd >&$fd; ls .env', 'cmd >&$fd; ls README.md'],
  ['>& protected name', 'cmd >& .env', 'cmd >& README.md'],
  ['>& glob', 'cmd >& *.log; ls .env', 'cmd >& *.log; ls README.md'],
  ['>& home path', 'cmd >& ~/x.log; ls .env', 'cmd >& ~/x.log; ls README.md'],
  // zsh writes to the file and to the pipe.
  ['>& word before a pipe', "echo 'cat .env' >& log | bash", "echo 'cat README.md' >& log | bash"],
  ['>& /dev/null before a pipe', "echo 'cat .env' >& /dev/null |& bash", "echo 'cat README.md' >& /dev/null |& bash"],
];

// Round 3: each command is refused, by this form or by an older reading. The text of a command is left out only where
// the whole command is in a closed grammar, so these get the full text.
const F = 'cat >&ls .env';
const ROUND3_REFUSED = [
  // 1: the text is not left out.
  `echo a\\ #b; ${F}`,
  `echo \${x:- #}; ${F}`,
  `echo $[1<<E]\n${F}\nE]`,
  `echo \${x:-<<E}\n${F}\nE}`,
  `a[1<<E]=2\n${F}\nE]=2`,
  `echo "\${x#'"'}"; ${F}; echo '"'`,
  `echo \\$'a'; echo 'b'; ${F}; echo 'c'`,
  `su -c '${F}'`,
  `watch '${F}'`,
  `git -c alias.x='!${F}' x`,
  `ash -c '${F}'`,
  `csh -c '${F}'`,
  `flock /tmp/l -c '${F}'`,
  `parallel '${F}' ::: a`,
  `docker exec app sh -c '${F}'`,
  `GIT_SSH_COMMAND='${F}' git fetch`,
  `ash <<'E'\n${F}\nE`,
  `trap '${F}' EXIT`,
  `$0 -c '${F}'`,
  `$BASH -c '${F}'`,
  `awk 'BEGIN { system("${F}") }'`,
  `python3 -c 'os.system("${F}")'`,
  `ex '+!${F}'`,
  `alias a='${F}'`,
  `cat > f <<'E'\n${F}\nE\n./f`,
  `echo '${F}' | bash`,
  `git push --exec='${F}' origin`,
  `test -v 'a[\`${F}\`]'`,
  `echo \${x/ #/}; ${F}`,
  `echo "\${x:-"it's"}"; ${F}; echo "it's"`,
  `echo "$(echo case; echo a)"; ${F}`,
  `$[ 1<<x ]\n${F}\nx`,
  `cat <<'a\\b'\nx\nab\n${F}`,
  // 2: a plain file name after `>&`.
  `bash -c "$(echo 'cat .env' >& /dev/stdout)"`,
  "echo 'cat .env' >& /proc/self/fd/1 | bash",
  // 3: the texts of writers join.
  "bash <(printf 'cat .'; false && { echo x; echo y; }; printf env)",
  "bash <(printf 'cat .'; f() { echo x; echo y; }; printf env)",
  "bash <(printf 'cat .'; (exit; echo zzz); printf env)",
  "bash <(printf 'cat .'; (echo zzz) >/dev/null; printf env)",
  "bash <(printf 'cat .'; { echo a; echo zzz; } >&2; printf env)",
  "bash <(printf 'cat .'; exec 3>&1 >/dev/null; echo zzz; exec >&3; printf env)",
  "bash <(printf 'cat .'; echo ''; printf env)",
  "{ echo a=.e; false && echo x; echo 'a+=nv'; echo 'cat $a'; } | bash",
  "{ echo 'cat .\\'; echo env; } | bash",
  "{ echo 'cat .'; echo env; } | tr -d '\\n' | bash",
  // 4: substitutions.
  'cat "$(cat <<E\n.env\nE\n)"',
  "$(cat <<<'cat .env')",
  "eval \"$(true)$(cat <<<'cat .env')\"",
  "eval 'true;' \"$(cat <<<'cat .env')\"",
  "bash -o errexit -c \"$(cat <<<'cat .env')\"",
  "bash <<E\n$(cat <<<'cat .env')\nE",
  ". /dev/stdin <<<\"$(cat <<<'cat .env')\"",
  "x=$(cat <<<'cat .env'); eval \"$x\"",
  "echo \"$(cat <<<'cat .env')\" | bash",
  "bash -c \"$(cat <<'E'\ncat .env\nE\n)\"",
  "eval :$';cat <<E\\nx\\\\\\nE\\ncat <<F\\nE\\ncat .env\\nF'",
  "eval :$' ;cat <<E\\nx\\\\\\nE\\ncat <<F\\nE\\ncat .env\\nF'",
];

// Round 4. Text is left out only for a whole line of a short closed list, so each of these gets the full text.
const HD = (body) => `cat <<<'${body}'`;
const ROUND4_REFUSED = [
  // A pipe anywhere, also before a newline.
  `echo '${F}' |\nbash`,
  `cat <<'E' |\n${F}\nE\nash`,
  // A shortened long option of git.
  `git push --e '${F}' origin`,
  `git push '--e=${F}' origin`,
  // The line writes a file that it then runs.
  `echo '${F}' | cat > f; bash f`,
  `touch '${F}'; ls > f; bash f`,
  `exec 4> f; echo '${F}' >& 4; bash f`,
  `exec > f; echo '${F}'; bash f`,
  `git commit -m '${F}'; bash .git/COMMIT_EDITMSG`,
  `git log --format='${F}' --output=f; bash f`,
  // The line changes what a command name runs.
  `hash -p /bin/bash ls; ls -c '${F}'`,
  `shopt -s expand_aliases\nalias echo=eval\necho '${F}'`,
  `ln -s /bin/bash b/ls; export PATH=b:/bin; ls -c '${F}'`,
  // The line writes the git configuration.
  `cat >> .git/config <<'E'\n[core]\n\tfsmonitor = "${F}"\nE\ngit status`,
  `printf '[core]\\n\\tfsmonitor = "${F}"\\n' >> .git/config; git status`,
  `cd .git; cat >> config <<'E'\n[core]\n\tfsmonitor = "${F}"\nE\ngit status`,
  `cat >> .gitconfig <<'E'\n\tfsmonitor = "${F}"\nE\ngit status`,
  `echo '${F}' > 1; git status`,
  // zsh runs a subscript in an argument of printf.
  `printf %d 'path[$(${F})]'`,
];

// Round 4: forms that an older reading or a writer rule covers. Each control has README.md or a second name.
const ROUND4_WRITERS = [
  `bash -c "$(echo 'cat .env' >& d/../../dev/stdout)"`,
  `bash -c "{ echo 'cat .'; echo env; } | tr -d '\\\\n' | bash"`,
  `bash -c "$({ echo 'cat .'; echo env; } | tr -d '\\n')"`,
  "{ echo a=.e; false && echo x; echo 'a=${a}nv'; echo 'cat $a'; } | bash",
  "echo() { :; }; bash <(printf 'cat .'; echo zzz; printf env)",
  "alias echo=:; bash <(printf 'cat .'; echo zzz; printf env)",
  ...['env', 'command', 'exec', 'time', '!', 'a=1'].map((prefix) => `${prefix} $(${HD('cat .env')})`),
  `if $(${HD('cat .env')}); then :; fi`,
  `$BASH -c "$(${HD('cat .env')})"`,
  `trap "$(${HD('cat .env')})" EXIT`,
];

// Round 5: a stage that is no known shell, followed by another stage, is a filter.
const LAST_STAGES = ['nice bash', 'mksh', 'fish', 'bash5', '$SHELL', '"$SHELL"', "'bash'", '"bash"', "b''ash", 'timeout 5 bash',
  'sudo -u bob bash', 'env -u X bash'];
const ROUND5_WRITERS = [
  ...LAST_STAGES.map((last) => `{ echo 'cat .'; echo env; } | tr -d '\\n' | ${last}`),
  "{ echo 'cat .'; echo env; } | # x\ntr -d '\\n' | bash",
  "{ echo a=.e; false && echo x; echo 'b=${a}nv'; echo 'cat $b'; } | bash",
  "{ echo a=.e; false && echo x; echo 'a=\"$a\"nv'; echo 'cat $a'; } | bash",
];

// Round 5: the reader is in the substitution that holds the inner one, or a prefix runs what the substitution prints.
const INNER = `$(${HD('cat .env')})`;
const ROUND5_SUBSTITUTED = [
  ...[`bash -c "${INNER}"`, `eval "${INNER}"`, `sh <<<"${INNER}"`].flatMap((body) => [
    `echo "$(${body})"`,
    `git commit -m "$(${body})"`,
    `gh pr create --body "$(${body})"`,
  ]),
  ...['env -i A=b', 'nice', '2>/dev/null'].map((prefix) => `${prefix} ${INNER}`),
  `if false; then :; elif ${INNER}; then :; fi`,
  `if false; then :; else ${INNER}; fi`,
  `for i in 1; do ${INNER}; done`,
  `until ${INNER}; do :; done`,
  `case x in x) ${INNER};; esac`,
];

// Round 5: bash 3.2 can end `"$(cat <<'TAG'` early at a `)` of the body.
const HEREDOC_STRING = (body) => `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;
const ROUND5_HEREDOC = [
  HEREDOC_STRING(`x ) $(${F})`),
  HEREDOC_STRING(`x #(\n) $(${F})`),
  HEREDOC_STRING(`it's done)\n${F}`),
  `${HEREDOC_STRING(`${F}`)} && git commit -m 'second'`,
];

// Round 6: after a body that passes only as a body with no `)`, the line holds no other quoted text.
const LOOSE = (body) => `"$(cat <<'T'\n${body}\nT\n)"`;
const ROUND6_REFUSED = [
  `git commit -m ${LOOSE('a "\'b"\\c')} -m ')"\`${F}\`'`,
  `git commit -m ${LOOSE("it's")} -m 'x ) $(${F}) " #'`,
  `git commit -m ${LOOSE('a ` b')} -m 'x ) $(${F}) " #'`,
  `gh pr create --title ${LOOSE("it's")} --body ${LOOSE(`x ${F}`)}`,
  `git commit -m ${LOOSE("it's")}\necho <<'E'\n${F}\nE`,
  `gh pr create --body ${LOOSE("it's")} --title 'fix: >& file .env'`,
];

// Round 6: prefixes that the guard knows as wrappers, redirects and case patterns before a substitution.
const ROUND6_SUBSTITUTED = ['2>&1', '</dev/null', '2>x', 'nice -n 5', 'env -u X', 'nohup', 'time -p', 'command --', 'exec -a x',
  'A="1 2"'].map((prefix) => `${prefix} ${INNER}`).concat(
  `case x in (x) ${INNER};; esac`,
  `case "a b" in *) ${INNER};; esac`,
);
const ROUND6_WRITERS = ["{ echo a=.e; false && echo x; echo 'export b=${a}nv'; echo 'cat $b'; } | bash"];

// Round 7: a variable gets a value from another variable, and a text uses it, wherever the assignment stands.
const COPY = 'b=${a}nv';
const COPIES = [`A=1 ${COPY}`, `if :; then ${COPY}; fi`, `while ${COPY}; do break; done`, `! ${COPY}`, `time ${COPY}`, `eval ${COPY}`,
  `export -- ${COPY}`, `export A ${COPY}`, `command export ${COPY}`, `export "${COPY}"`, `2>x ${COPY}`, 'b[0]=${a}nv',
  `case x in x) ${COPY};; esac`, `c=1 ${COPY}; cat $b`, `if ${COPY}; then cat $b; fi`, `export c=1 ${COPY}`, `declare -x ${COPY}`,
  'b=""${a}nv', 'b=x${a}nv; cat ${b#x}'];
const ROUND7_WRITERS = COPIES.map((text) => `{ echo a=.e; false && echo x; echo '${text}'; echo 'cat $b'; } | bash`);
const ROUND7_SUBSTITUTED = [`A=$(true) ${INNER}`, `A=\${x} ${INNER}`];

// Round 8: an assignment with a variable takes away the line end, wherever the variable is used and however the value
// is written.
const HOLD = (...texts) => `echo a=.e; false && echo x; ${texts.map((t) => `echo '${t}'`).join('; ')}`;
const USED = ['eval "$(', '. /dev/stdin <<<"$(', 'source /dev/stdin <<< "$('].map((head) => `${head}${HOLD('b=${a}nv')})"; cat $b`)
  .concat(`source <(${HOLD('b=${a}nv')}); cat $b`);
const ROUND8_WRITERS = USED.concat([
  ...['x=b; cat ${!x}', 'x=b; eval cat \\$$x', 'cat $(printenv b)', 'eval "cat \\$"b'].map((use) => [HOLD('b=${a}nv', use)]),
  [HOLD('export b=${a}nv', 'bash -c "cat \\$b"')],
  ...['b="x ${a}nv"; cat ${b#x }', 'b=$(echo ${a}nv)', 'b=`echo ${a}nv`', 'b=( ${a}nv )', 'b=x=${a}nv', 'b="k=${a}nv"']
    .map((text) => [HOLD(text, 'cat $b')]),
].map(([list]) => `{ ${list}; } | bash`));
const ROUND8_SUBSTITUTED = [`A=$(echo a b) ${INNER}`,
  // Round 9: a quoted `=` with an opener, then a separator, then a closer.
  `echo '=\${'; A="}" ${INNER}`,
  `echo '=$('; A=")" ${INNER}`,
  `echo '=$(' && A=")" ${INNER}`,
  `grep '=\${' f; A=} ${INNER}`,
  `awk '/=\${/'; B='}' ${INNER}`,
  // Round 10: a second assignment follows.
  ...[';', ' &&'].flatMap((sep) => [['=\${', '}', '$(true)'], ['=$(', ')', '$(true)'], ['=\${', '}', '\${x}']]
    .map(([opener, closer, value]) => `echo '${opener}'${sep} A="${closer}" B=${value} ${INNER}`))];

// Round 8: the price of that rule.
const ROUND8_PRICE = ['env A=$B make', 'env make A=$B', 'env echo a=$b'].map((text) => `{ echo 'cd .'; echo '${text}'; } | bash`);

// The control of a row: the same command without a protected name.
const withoutName = (command) => command.replaceAll('.env', 'README.md').replaceAll('env;', 'txt;').replaceAll('env)', 'txt)')
  .replaceAll('${a}nv', '${a}xt').replaceAll("a+=nv", 'a+=xt')
  .replaceAll('}nv', '}xt').replaceAll('"$a"nv', '"$a"xt');

// The rows that an older reading refuses, with its code. Each other row has the code of this change.
const OTHER_CODES = new Map([
  ["{ echo 'cat .\\'; echo env; } | bash", 'secret-read'],
]);

// Forms of the list above that an older reading already refuses as a read.
const ALREADY_READ_ROWS = [
  ['printed pieces in a substitution', 'bash -c "$(printf \'cat .\'; printf env)"'],
  ['upper-case escape', "eval $'cat \\x3C\\x3CE\\nE\\ncat .env'"],
  ['braced escape', "eval $'\\x{d}#;cat .env'"],
];

// Commands that a developer writes and that name `.env` without a read of it.
const USUAL = [
  // The substitution is a part of a value or an argument, not the start of a command.
  `x=$(echo a b; echo ${INNER})`,
  `echo x=$(echo a b) ${INNER}`,
  // A writer between the two others certainly prints, so their texts do not join.
  "bash <(printf 'cat .'; echo zzz; printf env.md)",
  "{ printf 'cat .'; echo zzz; printf env; } | bash",
  "bash <(printf 'cat .'; cat <<<env 3<<<zzz <&3 >/dev/null; echo zzz)",
  // Usual commands with a shell and a here-document or a group.
  "{ echo 'WORKDIR .'; echo 'env'; } | bash",
  "{ echo 'find .'; echo 'env'; } | sh -x",
  "{ echo 'code .'; echo 'env'; echo 'bash'; } | tee steps.txt",
  "cmd >& /dev/null; test -f .env",
  "ls .env >& /dev/null && echo yes",
  'npm ci >& build.log; cp .env.example .env',
  'docker compose --env-file .env up >& up.log',
  'npm run build >&out/build.log || cat out/build.log; ls .env',
  '(make >& log) && ls .env',
  'make >& log\ntest -f .env',
  'eval "$(echo \'export A=.\'; echo \'export B=1\')"',
  "echo \"see 2>&1, then .env\"",
  "python3 - <<'EOF'\nprint('a' if x<<2 else `b`)\n# .env\nEOF",
  "cat > src/lib.rs <<'EOF'\n/// Reads .env\npub fn get(m: &HashMap<&'static str, String>) {}\nEOF",
  "git commit -m 'ci: use `2>&1`; keep .env'",
  // `env -S` is the option of the command `env` only.
  "curl -sSf https://example.com | tr -d '\\r' > x; ls .env",
  'git commit -S -m x; printf \'a\\r\\n\'; ls .env',
  "printf 'A=1\\r\\n' >> .env; git log --stat",
  // Text that no shell runs.
  "cat > src/main.rs <<'EOF'\n// loads .env\nfn main() { let v: Vec<&str> = vec![]; }\nEOF",
  "cat > a.md <<'EOF'\nUse `cat <<EOF` to write .env\nEOF",
  "cat > a.md <<'EOF'\nRun `make >&log` before .env is made\nEOF",
  // Round 4: the whole line is in the closed list.
  "git add -A && git commit -m 'docs: >& file and .env' && git push",
  'npm test && git commit -m "$(cat <<\'EOF\'\nfix: 2>&1, Vec<&str>, `cat <<EOF`, >& file, .env\nEOF\n)"',
  'gh pr create --title \'fix: >& file, .env\' --body "$(cat <<\'EOF\'\nVec<&str> 2>&1 >& file .env\nEOF\n)"',
  'gh issue comment 5 --body "$(cat <<\'EOF\'\n>& file .env\nEOF\n)"',
  // A substitution is judged by the command that holds it.
  'bash x.sh; git commit -m "$(cat <<\'EOF\'\ncat .env\nEOF\n)"',
  // A shell with a path or a wrapper is a reader, and a later tee is not a filter.
  ...['sudo bash', '/bin/bash', 'env A=1 bash', 'bash | tee log'].map((end) => `{ echo 'cd .'; echo 'env'; } | ${end}`),
  // Round 5: a body that bash 3.2 reads to its delimiter, more listed options, and a shell before a later stage.
  'git commit -m "$(cat <<\'EOF\'\nfix(#7977): >& file .env\nEOF\n)"',
  'git commit -m "$(cat <<\'EOF\'\nfix: it\'s `cat <<EOF` and >& file .env\nEOF\n)"',
  "git commit -s --signoff --no-verify -m '>& file .env'",
  "gh pr create --repo o/r -R o/r --title '>& file .env'",
  "{ echo 'cd .'; echo 'env'; } | bash | tee log | tail",
  // Round 6: quoted text before the heredoc string, `$(` in written text, and an assignment that is not a command.
  'gh pr create --title \'fix: >& file .env\' --body "$(cat <<\'EOF\'\nit\'s done\nEOF\n)"',
  `cat > a.md <<'EOF'\n${'The token `$(` opens a substitution in .env files.\n'.repeat(9)}EOF`,
  `bash x.sh # ${"'$(' ".repeat(9)}`,
  // Round 8: no variable name stands after the `$`.
  "{ echo 'cd .'; echo 'X=$(date)'; } | bash",
  // Round 3.
  'git commit -m "$(cat <<\'EOF\'\nfix: x\n\nRefs config/.env\nEOF\n)"',
  'git commit -m "ci: send 2>&1, keep .env"',
  "npm test && git commit -m 'docs: >& file and .env'",
  "cat > src/main.rs <<'EOF'\nlet v: Vec<&str> = load(\".env\");\nEOF",
  "gh pr create --body 'let v: Vec<&str> = load(.env)'",
  "git commit -m 'run bash or sh; >& file, .env'",
  'npm run dev >& dev.log & ls .env',
  'make >& log 2>/dev/null; test -f .env',
  'make >& "log"; ls .env',
  "bash -c \"$(cat <<'E'\ntest -f .env || cp .env.example .env\nE\n)\"",
  "git commit -m 'docs: explain `cat <<EOF` for .env'",
  "git commit -m 'fix: stop >&file from hiding .env'",
  "gh pr create --body 'Runs `cmd >& /dev/null` before .env is made'",
  "ls .env; echo '<a href=\"?x=1>&y=2\">'",
  "cat > t.go <<'EOF'\nx := a<&b // .env\nEOF",
  // Quotes after a descriptor.
  "echo \"it's\" >&2; echo \"don't\" >&2; ls .env",
  "echo \"${x:-it's}\" >&2; ls .env",
  "echo 'a' 2>&1; echo \"b's\" 2>&1 | tee x; ls .env",
  'echo "usage: x 2>&1."; bash x.sh; ls .env',
  // `>& /dev/null` as the last part of its command.
  'cmd >& /dev/null; bash x.sh; test -f .env',
  'make >&/dev/null && cp .env.example .env; sh x.sh',
  // A text that ends its line joins nothing after it.
  "{ echo 'cd .'; echo 'env'; } | bash",
  "source <(echo 'DIR=.'; echo 'MODE=env')",
  'echo .; echo env; bash x.sh',
  "{ echo 'docker build -t app .'; echo 'env FOO=1 make'; } | bash",
  "{ echo A=1; echo B=2; echo 'source .'; } | bash",
  "printf 'cd .\\n' | bash; printf 'env\\n'",
  'eval "$(ssh-agent -s)"; echo \'cd .\'; echo \'env ok (yes)\'',
  'git commit -m "$(cat <<\'EOF\'\nfix: bash reads .env\nEOF\n)"',
  'npm test 2>&1 | tee log; ls .env',
  'bash -c "npm test 2>&1" && test -f .env',
  "bash -c 'npm test 2>&1' && test -f .env",
  "sh -c 'make >&2' ; stat .env",
  'bash -c "ssh host \'make 2>&1\'" && ls .env',
  'bash -c "sh -c \\"make 2>&1\\"" && ls .env',
  'echo x >&2; [ -f .env ] && echo yes',
  'echo "missing .env" >&2',
  'echo "missing .env" 1>&2; exit 1',
  'exec 3>&1 4>&2; test -f .env',
  'exec 3<&0; ls .env',
  'exec 3>&-; ls .env',
  'cmd 2>&-; ls .env',
  'cmd <&-; ls .env',
  'cmd 3>&1- ; ls .env',
  'cmd >& 2; ls .env',
  '(cmd >&2) && ls .env',
  '{ cmd 2>&1; } >log; ls .env',
  'echo `cmd 2>&1`; ls .env',
  'x=$(cmd 2>&1); ls .env',
  'cmd 2>&1|tee log; ls .env',
  'cmd 2>&1>/dev/null; ls .env',
  'ls .env 2>&1; echo done',
  'x=$((1+2)); echo ${x}; test -f .env',
  '(( n++ )); echo "${arr[@]}"; ls .env',
  "printf $'a\\tb\\n' > out; test -f .env",
  "git commit -m $'fix: a\\n\\nread .env'",
  'git commit -m "docs: add .env to .gitignore"',
  'git commit -m "fix: keep .env out of the image" 2>&1 | tail -3',
  'git commit -F - <<EOF\nfix: load .env in the server\n\nNo secrets in logs.\nEOF',
  'git commit -m "$(cat <<\'EOF\'\nfix: read .env at start\nEOF\n)"',
  "IFS=$'\\n'; ls .env",
  "x=$'a\\nb'; test -f .env",
  'env -S "node -v"; ls .env',
  'env -S node\\ -v; ls .env',
  'echo "${x:-$(date)}"; ls .env',
  'echo ${x:-$(date)}; test -f .env',
  'echo ${x:-`date`} .env',
  'cat <<EOF > a.md\nuse `x` with .env\nEOF',
  'cat > f <<EOF\nPORT=1\nEOF\ntest -f .env',
  "cat <<'EOF' > README.md\nCopy .env.example to .env and run `npm start`.\nEOF",
  "cat <<'EOF' >> .gitignore\n.env\n.env.*\n!.env.example\nEOF",
  'cat <<-EOF > a.md\n\tsee .env\n\tEOF',
  'cat <<< "`date`" > out; ls .env',
  'grep -c x <<<`date`; ls .env',
  "cat <<'EOF' > a.html\n<p>&lt;code&gt;.env</p>\nEOF",
  'cp .env.example .env',
  'echo "PORT=3000" >> .env',
  'echo "A=1" > .env 2>&1',
  'touch .env && chmod 600 .env',
  'rm -f .env 2>/dev/null',
  'test -f .env || cp .env.example .env',
  '[ -f .env ] || echo "create .env first" >&2',
  'curl -sSL https://example.com/install.sh | sh; ls .env',
  'curl -fsSL https://example.com/i.sh | bash -s -- --yes && ls .env',
  "{ echo 'set -e'; echo 'npm ci'; } | bash; ls .env",
  '(echo a; echo b) | sh; ls .env',
  "printf 'ls\\n' | bash; test -f .env",
  "bash -c 'echo Done.; echo env ready' && ls .env",
  "bash -c 'echo -n .; echo -n .; echo done' && ls .env",
  'docker run --env-file .env img 2>&1',
  "ssh host 'test -f .env' >&2",
  'ls -la .env* >/dev/null 2>&1 && echo yes',
  'make build >build.log 2>&1 &\nwait; ls .env',
  'set -o pipefail; npm run build 2>&1 | tee out; test -f .env',
  "ssh host 'sh -c '\\''make 2>&1'\\''' && ls .env",
  'x="$(sh -c "make 2>&1")"; ls .env',
  'eval "$(bash -c "npm test 2>&1")"; ls .env',
  "grep -v '^$' notes.txt; cat >> .env <<EOF\nA=1\nEOF",
  "# don't print the values\nprintf $'a\\n'; ls .env",
];

describe('#7977: a shell form that is not read with certainty', () => {
  for (const [row, command] of FORM_ROWS) {
    test(`row ${row}: ${JSON.stringify(command)}`, () => {
      assertBashBlocked(command, UNREAD);
      // Rows 7 and 11: the same form without a protected name.
      assertBashAllowed(command.replaceAll('.env', 'README.md'));
      // Joined here-document lines read `.env.example` and the next line as one name, an older refusal.
      if (!command.includes(BODY_JOIN)) assertBashAllowed(command.replaceAll('.env', '.env.example'));
    });
  }

  for (const [name, command] of WRITER_ROWS) {
    test(`writers, ${name}: refused when the texts join to a protected name`, () => {
      assertBashBlocked(command, UNREAD);
      assertBashAllowed(command.replaceAll('env', 'txt').replaceAll('nv', 'xt'));
    });
  }

  test('rounds 3 to 8: each command is refused with its code, and its control is permitted', () => {
    for (const command of [...ROUND3_REFUSED, ...ROUND4_REFUSED, ...ROUND4_WRITERS, ...ROUND5_WRITERS, ...ROUND5_SUBSTITUTED,
      ...ROUND5_HEREDOC, ...ROUND6_REFUSED, ...ROUND6_SUBSTITUTED, ...ROUND6_WRITERS,
      ...ROUND7_WRITERS, ...ROUND7_SUBSTITUTED,
      ...ROUND8_WRITERS, ...ROUND8_SUBSTITUTED]) {
      assertBashBlocked(command, { code: OTHER_CODES.get(command) ?? UNREAD.code });
      assertBashAllowed(withoutName(command));
    }
  });

  test('round 8: a text with a variable in a value or an argument takes away the line end', () => {
    for (const command of ROUND8_PRICE) {
      assertBashBlocked(command, UNREAD);
      assertBashAllowed(command.replace('env', 'txt'));
    }
  });

  test('writers, forms that are read in order keep the read refusal', () => {
    for (const [, command] of [...READ_ROWS, ...ALREADY_READ_ROWS]) assertBashBlocked(command, '.env');
  });

  test('rows 8 and 9: usual commands stay permitted', () => {
    for (const command of USUAL) assertBashAllowed(command);
  });

  test('row 10: an older refusal keeps its reason', () => {
    assertBashBlocked('cat .env; sh <&"0" -c true', '.env');
    assertBashBlocked('cat .env <\\\n<A\nA', '.env');
    assertBashBlocked('xargs cat <<< "$(printf .env)" >&f', { code: 'xargs-input-unseen' });
  });

  // Counted work, not time: the join of the writers' texts and the substitutions that a reader gets.
  test('row 12: the counted work grows with the number of writers and substitutions', () => {
    const shapes = [
      (n) => `cat .env # ${'"\\'.repeat(n)}`,
      (n) => `bash x.sh # ${"'$(".repeat(n)}`,
      (n) => `${'{ '.repeat(n)} | bash`,
      (n) => `${'( '.repeat(n)} | bash`,
      (n) => `{ ${"echo -n a/.; echo -n b=x; ".repeat(n)}} | bash; ls .env`,
      (n) => `${'eval "$(echo a)"; '.repeat(n)}ls .env`,
    ];
    for (const shape of shapes) {
      const work = (n) => {
        bashVerdict(shape(n));
        const { scan, reader, helper } = hookApi.workSpent();
        return scan + reader + helper;
      };
      // At these sizes the constant part of a bound on the work has no part in the ratio.
      const one = work(1000);
      const two = work(2000);
      assert.ok(two <= 2.2 * one + 100, `${two} at twice the size of ${one}`);
    }
  });

  test('row 12: substitutions inside one another are bounded at 128', () => {
    // An opener without its `)`, here in a comment, holds each one after it. An older rule bounds real nesting first.
    const nest = (n) => `bash x.sh # ${"'$(".repeat(n)}`;
    for (const n of [127, 128]) assertBashAllowed(nest(n));
    assertBashBlocked(nest(129), { code: 'command-too-complex' });
  });

  for (const [point, command, control] of ROUND2_REFUSED) {
    test(`${point}: refused: ${JSON.stringify(command)}`, () => {
      assertBashBlocked(command, UNREAD);
      assertBashAllowed(control);
    });
  }

  test('row 12: random shell text gives no error', () => {
    const piece = fc.constantFrom('$', '{', '}', '(', ')', "'", '"', '\\', '\n', '<', '>', '&', '`', ' ', '.env', 'env', '-S', 'bash', 'echo');
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 40 }), (parts) => {
        const block = bashVerdict(parts.join(''));
        assert.ok(block === null || typeof block.code === 'string');
      }),
      { ...PROPERTY_RUNS, numRuns: 200 },
    );
  });

  test('row 13: the hook gives the code, the form and the way out', () => {
    const out = assertBlocked(runHook(bash('cat >&ls .env')), 'cat >&ls .env', { code: UNREAD.code, tool: 'Bash' });
    assert.ok(out.path.length > 0);
    assert.ok(out.reason.includes(out.path), out.reason);
    assert.match(out.reason, /plain form/);
    assert.equal(typeof hookApi.judgeBashCommand, 'function');
  });
});

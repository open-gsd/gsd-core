'use strict';

/**
 * #4767, #6216 (ADR-6216 §5): step 0c, the `<automated>` command guard, as the single command
 * `query executor.automated --plan-file <PLAN.md>`. The first table is the shell block's own: each
 * command it halted or passed, now judged by `scanCommand` against a real linked worktree.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const { runGsdTools, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const grounding = require('../gsd-core/bin/lib/verify-command-grounding.cjs');
const { ExitError } = require('../gsd-core/bin/lib/cli-exit.cjs');
const { GUARD_EXIT_CODE } = require('../gsd-core/bin/lib/executor-guard.cjs');
const {
  scanCommand, cmdExecutorAutomated, MAX_NESTING, PLAN_MAX_BYTES, PATH_MAX_CHARS, READ_MAX_CHARS,
} = require('../gsd-core/bin/lib/executor-automated.cjs');

const REFERENCE = path.join(__dirname, '..', 'gsd-core', 'references', 'worktree-path-safety.md');
const WINDOWS = process.platform === 'win32';

/** A main checkout beside its linked worktree, with links from the worktree into the main checkout. */
const fx = {};
before(() => {
  fx.tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-4767-')));
  fx.main = path.join(fx.tmp, 'main');
  fx.wt = path.join(fx.tmp, 'wt');
  const git = (args, cwd) => gitOrThrow(['-c', 'user.name=gsd-test', '-c', 'user.email=gsd-test@example.invalid', ...args], { cwd });
  git(['init', '-q', fx.main], fx.tmp);
  git(['commit', '-q', '--allow-empty', '-m', 'init'], fx.main);
  git(['worktree', 'add', '-q', '-b', 'agent-a1', fx.wt], fx.main);
  for (const dir of [path.join(fx.wt, 'scripts'), path.join(fx.wt, 'scripts dir'), path.join(fx.main, 'scripts')]) fs.mkdirSync(dir);
  fs.mkdirSync(path.join(fx.wt, 'a', 'b', 'c'), { recursive: true });
  fs.writeFileSync(path.join(fx.wt, 'README.md'), 'x\n');
  fs.writeFileSync(path.join(fx.main, 'secret.txt'), 'x\n');
  if (!WINDOWS) {
    for (const name of ['main-link', 'scripts copy', "O'Reilly", 'a"b', 'release=main', 'é']) fs.symlinkSync(fx.main, path.join(fx.wt, name));
    fs.symlinkSync(path.join(fx.main, '.git', 'HEAD'), path.join(fx.wt, 'main-head'));
    fs.symlinkSync(path.join(fx.main, 'not-yet'), path.join(fx.wt, 'dangling'));
    fs.symlinkSync(path.join(fx.wt, 'loop'), path.join(fx.wt, 'loop'));
    fs.symlinkSync(path.join(fx.main, 'scripts'), path.join(fx.wt, 'scripts-link'));
    fs.symlinkSync(path.join(fx.wt, 'a', 'b', 'c'), path.join(fx.wt, 'deep'));
    fs.symlinkSync(path.join(fx.wt, 'scripts'), path.join(fx.wt, 'a', 'b', 'up'));
  }
});
after(() => { if (fx.tmp) cleanup(fx.tmp); });

const roots = () => ({ worktree: fx.wt, main: fx.main });
const text = (cmd) => (typeof cmd === 'function' ? cmd() : cmd);

function halts(rows, re) {
  for (const [label, cmd] of rows) {
    test(`halts on ${label}`, () => {
      const reason = scanCommand(text(cmd), roots());
      assert.match(String(reason), re, `expected a halt for: ${text(cmd)}`);
    });
  }
}

function passes(rows) {
  for (const [label, cmd] of rows) {
    test(`passes ${label}`, () => assert.equal(scanCommand(text(cmd), roots()), null, `expected a pass for: ${text(cmd)}`));
  }
}

const LEAVES = /^(names .* inside the main checkout, outside the worktree|relocates to .* outside the worktree)/;
const POSIX_ONLY = { skip: WINDOWS && 'the rows name POSIX paths and need symbolic links' };

describe('#4767: the commands the step 0c shell block judged', POSIX_ONLY, () => {
  halts([
    ['a cd into the main checkout (the #4767 shape)', () => `cd ${fx.main}/scripts/verify && python3 -m pytest -q`],
    ['npm --prefix <outside>', 'npm --prefix /srv/other run lint'],
    ['npm --prefix=<outside>', 'npm --prefix=/srv/other run lint'],
    ['npm run … --prefix <outside>', 'npm run lint --prefix /srv/other'],
    ['a subshell-wrapped cd', '(cd /srv/other && make)'],
    ['a path carrying ERE metacharacters', 'cd /srv/c++/a(b)/[1] && make'],
    ['a backslash-escaped space', 'cd /srv/other/path\\ with\\ space && ls'],
    ['cd followed by `;`', 'cd /srv/other; B=x; test -f "$B"'],
    ['builtin cd', 'builtin cd /srv/other && ls'],
    ['command cd', 'command cd /srv/other && ls'],
    ['pushd', 'pushd /srv/other && ls'],
    ['cd --', 'cd -- /srv/other && ls'],
    ['an env-prefixed cd', 'FOO=1 cd /srv/other && ls'],
    ['a target containing `=`', 'cd /srv/other/a=/x && ls'],
    ['a relative hop out of the worktree', 'cd ../main && ls'],
    ['a symlink inside the worktree that resolves to main', () => `cd ${fx.wt}/main-link && ls`],
    ['an in-worktree `..` path that resolves to main', () => `cd ${fx.wt}/../main && ls`],
    ['a bare absolute file argument under main', () => `python3 -m pytest ${fx.main}/scripts -q`],
    ['a double-quoted target with a space that resolves to main', () => `cd "${fx.wt}/scripts copy" && ls`],
    ['a single-quoted outside target with a space', "cd '/srv/other/my dir' && ls"],
    ['a file read through an in-worktree symlink into main', () => `cat ${fx.wt}/main-link/.git/HEAD`],
    ['a relative cd through the symlink', 'cd main-link && ls'],
    ['a quoted prefix with an unquoted suffix', () => `cd "${fx.wt}"/main-link && ls`],
    ['an escaped single quote in the path', () => `cd ${fx.wt}/O\\'Reilly && ls`],
    ['an escaped double quote in the path', () => `cd ${fx.wt}/a\\"b && ls`],
    ['a symlinked FILE whose target is in main', () => `cat ${fx.wt}/main-head`],
    ['a chained cd whose second hop leaves the worktree', 'cd scripts && cd ../.. && ls'],
    ['a chained cd that reaches main relatively', 'cd scripts && cd ../../main && ls'],
    ['an interpreter after a backgrounded cd starts from the parent cwd', "cd scripts & bash -c 'cd ..'"],
    ['an interpreter after a piped cd starts from the parent cwd', "cd scripts | bash -c 'cd ..'"],
    ['an unrecognized command after a backgrounded cd does not consume the cwd reset', "cd scripts & echo x && bash -c 'cd ..'"],
    ['an unrecognized command after a piped cd does not consume the cwd reset', "cd scripts | cat && bash -c 'cd ..'"],
    ['an earlier interpreter payload is not contaminated by a later outer cd', "cd scripts && bash -c 'cd ../.. && test -d main' && cd deeper"],
    ['a subprocess interpreter cannot relocate its parent shell', "bash -c 'cd scripts' && cd .."],
    ['a launcher cannot turn eval into a cwd-persistent shell builtin', "env eval 'cd scripts'; cd .."],
    ['env -C outside is not hidden by its wrapped interpreter', "env -C ../main bash -c 'echo ok'"],
    ['env --chdir= outside is not hidden by its wrapped interpreter', "env --chdir=../main sh -c 'echo ok'"],
    ['a timeout wrapper cannot hide env -C outside', "timeout 5 env -C ../main bash -c 'echo ok'"],
    ['a later env -C cannot hide an earlier outside launcher relocation', "env -C ../main env -C ../wt bash -c 'echo ok'"],
    ['a quoted env -C launcher target still exposes its payload', "env -C 'scripts dir' bash -c 'cd ../..'"],
    ['a quoted env --chdir launcher target still exposes its payload', "env --chdir 'scripts dir' sh -c 'cd ../..'"],
    ['an equals-form quoted env --chdir target still exposes its payload', "env --chdir='scripts dir' sh -c 'cd ../..'"],
    ['npm --prefix ../.. after a cd (resolved from the reached cwd)', 'cd scripts && npm --prefix ../.. test'],
    ['a double-quoted name containing an apostrophe', `cd "O'Reilly" && ls`],
    ['a path containing a literal =', () => `cd ${fx.wt}/release=main && ls`],
    ['a hop out through a directory that does not exist', 'cd nope/../../main'],
    ['a hop out after a backgrounded cd', 'cd scripts & cd ../..'],
    ['a hop out in one target', 'cd ./scripts/../..'],
    ['an env assignment whose value is a main-checkout path', () => `FOO=${fx.main}/x env | cat`],
    ['eval wrapping a cd into main', () => `eval "cd ${fx.main} && ls"`],
    ['eval wrapping a RELATIVE cd out of the worktree', "eval 'cd ../main && ls'"],
    ['sh -c wrapping a cd into main', () => `sh -c "cd ${fx.main} && ls"`],
    ['bash -c wrapping a cd into main', () => `bash -c 'cd ${fx.main} && ls'`],
    ['eval wrapping an absolute FILE argument under main', () => `eval "cat ${fx.main}/secret.txt"`],
    ['sh -c wrapping an absolute FILE argument under main', () => `sh -c "cat ${fx.main}/secret.txt"`],
    ['zsh -c wrapping a cd into main', () => `zsh -c "cd ${fx.main} && ls"`],
    ['a clustered short flag (sh -ec)', () => `sh -ec "cd ${fx.main} && ls"`],
    ['python3 -c relocating via os.chdir', () => `python3 -c "import os;os.chdir('${fx.main}')"`],
    ['node -e relocating via process.chdir', () => `node -e "process.chdir('${fx.main}')"`],
    ['perl -e relocating via chdir', () => `perl -e 'chdir "${fx.main}"'`],
    ['ksh -c wrapping a cd into main', () => `ksh -c "cd ${fx.main} && ls"`],
    ['a digit-less python -c relocating via os.chdir', () => `python -c "import os;os.chdir('${fx.main}')"`],
    ['a wrapper nested inside a wrapper', () => `eval "sh -c 'cd ${fx.main} && ls'"`],
    ['an interpreter reached after &&', () => `echo hi && eval "cd ${fx.main} && ls"`],
    ['a launcher (timeout) ahead of the interpreter', () => `timeout 60 bash -c "cd ${fx.main} && ls"`],
    ['env ahead of the interpreter', () => `env bash -c "cd ${fx.main} && ls"`],
    ['nohup ahead of the interpreter', () => `nohup sh -c "cd ${fx.main} && ls"`],
    ['an interpreter named by absolute path', () => `/bin/bash -c 'cd ${fx.main} && ls'`],
    ['an interpreter carrying its own long option', () => `bash --noprofile -c 'cd ${fx.main} && ls'`],
    ['a recognised tool behind a launcher', 'env npm --prefix ../main test'],
    ['a launcher named by absolute path', () => `/usr/bin/env bash -c "cd ${fx.main} && ls"`],
    ['a launcher option with a separate operand', () => `env -u FOO bash -c "cd ${fx.main} && ls"`],
    ['a long launcher option with an operand', () => `timeout --signal TERM 60 bash -c "cd ${fx.main} && ls"`],
    ['stdbuf with an operand', () => `stdbuf -o L sh -c "cd ${fx.main} && ls"`],
    ['env --chdir, which relocates env itself', 'env --chdir=../main npm test'],
    ['env -C, the same flag spelled short', 'env -C ../main npm test'],
    ['env -C reached through a launcher', 'timeout 60 env -C ../main npm test'],
    ['env -u before -C, which used to hide the flag', 'env -u FOO -C ../main npm test'],
    ['the same, behind a launcher', 'timeout 60 env -u FOO -C ../main npm test'],
    ['the long spellings of both', 'env --unset FOO --chdir=../main npm test'],
    ['a payload behind a relocating launcher', "env -C scripts bash -c 'cd ../../main && ls'"],
    ['interleaved env options hiding a -C', 'env -u FOO --debug -u BAR -C ../main npm test'],
    ['interleaved env options before an interpreter', "env -u FOO --debug -u BAR bash -c 'cd ../main && ls'"],
    ['interleaved timeout options', () => `timeout -k 5 --signal TERM 60 bash -c "cd ${fx.main} && ls"`],
    ['interleaved stdbuf options', () => `stdbuf -o L -e L sh -c "cd ${fx.main} && ls"`],
    ['make -C relative, out of the worktree', 'make -C ../main/scripts test'],
    ['git -C relative, out of the worktree', 'git -C ../main status'],
    ['yarn --cwd relative, out of the worktree', 'yarn --cwd ../main test'],
    ['pnpm -C relative, out of the worktree', 'pnpm -C ../main test'],
    ['npx --prefix relative, out of the worktree', 'npx --prefix ../main tsc'],
    ['a relative cd after a background operator', 'ls & cd ../main && ls'],
    ['a python option cluster that holds c', () => `python -abc "cd ${fx.main} && ls"`],
  ], LEAVES);

  passes([
    ['a relative cd', 'cd scripts && ls 2>/dev/null'],
    ['a command that names no path', 'echo hi'],
    ['a cd and a test run', 'cd src && npm test'],
    ['a quoted directory with a space', 'cd "has space"'],
    ['npm --prefix ./<inside>', 'npm --prefix ./src'],
    ['eval by absolute path, which is not the builtin', () => `/bin/eval "cd ${fx.main} && ls"`],
    ['a relative cd into a directory that does not exist yet (Wave-0 scaffold)', 'cd future-scaffold && npm test'],
    ['a relative cd into a nested not-yet-existing directory', 'cd scripts/new/deep && ls'],
    ['a relative hop that lands back inside the worktree', 'cd ../wt/scripts && ls'],
    ['absolute arguments under /tmp and $HOME that are not under main', 'ls /tmp /home 2>/dev/null; cd scripts'],
    ['a trailing slash and a ./ prefix', 'cd scripts/ && cd ./scripts && ls'],
    ['a cd onto an existing FILE inside the worktree', 'cd README.md'],
    ['a glob in an absolute argument (no expansion during normalization)', 'ls /missing/*/deep; cd scripts'],
    ['a quoted apostrophe in an ordinary argument', `grep -q 'x' README.md && echo "it's fine"`],
    ['a chained cd that returns to the worktree root', 'cd scripts && cd .. && ls'],
    ['a chained cd through not-yet-existing directories', 'cd future && cd deeper && ls'],
    ['a chained cd followed by npm --prefix .', 'cd scripts && npm --prefix . test'],
    ['a dynamic target the shell would expand (the probe owns these as dynamic_path)', 'cd "$(git rev-parse --show-toplevel)/scripts" && ls'],
    ['an ordinary argument containing =', 'echo a=b=c && cd scripts'],
    ['npm --prefix . and make -C inside the worktree', 'npm --prefix . run test && make -C scripts'],
    ['npm --prefix .. after a cd (npm does not move the cwd)', 'cd scripts && npm --prefix .. test && cd .. && ls'],
    ['an absolute cd inside the worktree', () => `cd ${fx.wt}/scripts && ls`],
    ['--prefix= inside the worktree', () => `npm run lint --prefix=${fx.wt}/scripts`],
    ['a system path that is not a relocating target', 'cat /etc/hosts | grep -c x'],
    ['an absolute file argument outside both checkouts', 'ls /srv/other/plain && cd scripts'],
    ['a redirect to /dev/null', 'test -f /usr/bin/env && echo ok'],
    ['bash -c wrapping an in-worktree command', "bash -c 'npm test'"],
    ['sh -c wrapping a relative cd that stays inside', "sh -c 'cd scripts && ls'"],
    ['an eval payload whose cd relocates the current shell', "eval 'cd scripts' && cd .."],
    ['nested in-worktree env -C launchers resolve sequentially', "env -C scripts env -C .. bash -c 'echo ok'"],
    ['a quoted in-worktree env -C target with a safe payload', "env -C 'scripts dir' bash -c 'cd ..'"],
    ['make -C inside the worktree', 'make -C scripts test'],
    ['git -C inside the worktree', 'git -C scripts status'],
    ['an interpreter payload the shell would build at run time (dynamic_path)', 'eval "cd $TARGET && ls"'],
    ['node -e naming no path at all', "node -e 'console.log(1)'"],
    ['a launcher ahead of an interpreter whose payload stays inside', "timeout 60 bash -c 'npm test'"],
    ['git archive --prefix, which is not a directory flag', 'git archive --prefix=../main/ HEAD'],
    ['interpreter text passed as an argument, not executed', "echo bash -c 'cd ../main && ls'"],
    ['a control keyword inside a quoted grep argument', "grep -F 'if cd ../main; then' README.md"],
    ['command -v, a name probe that executes nothing', "command -v bash -c 'cd ../main && ls'"],
    ['an operandless launcher option before a harmless command', "env -i echo bash -c 'cd ../main && ls'"],
    ['a launcher -- separator before a harmless command', "nohup -- echo bash -c 'cd ../main && ls'"],
    ['a directory-flag spelling that is pass-through data', 'env printf -C ../main'],
  ]);
});

describe('#6216: what reading the command as shell adds', POSIX_ONLY, () => {
  halts([
    ['a verb after a control keyword', 'if cd ../main; then ls; fi'],
    ['a verb in a loop body', 'for f in a b; do cd ../main; done'],
    ['a verb in a case arm', 'case x in a) cd ../main ;; esac'],
    ['a verb in a function body', 'f() { cd ../main; }; f'],
    ['a verb after `function`', 'function f { cd ../main; }; f'],
    ['a verb in a command substitution', 'test "$(cd ../main && ls)" = x'],
    ['a verb in backticks', 'echo `cd ../main && ls`'],
    ['a verb in a process substitution', 'diff <(cd ../main && ls) x'],
    ['a verb in a substitution inside arithmetic', 'echo $(( $(cd ../main && ls | wc -l) + 1 ))'],
    ['a verb on a later line', 'npm test\ncd ../main'],
    ['a verb after a line continuation', 'cd \\\n  ../main'],
    ['command and exec ahead of an interpreter', "command bash -c 'cd ../main'"],
    ['exec ahead of an interpreter', "exec bash -c 'cd ../main'"],
    ['shell options with operands before -c', "bash -O extglob -eo pipefail -c 'cd ../main'"],
    ['a heredoc a shell runs', "bash <<'EOF'\ncd ../main\nEOF"],
    ['a here-string a shell runs', "bash -s <<< 'cd ../main'"],
    ['a heredoc body naming the main checkout', () => `cat <<EOF\n${fx.main}/secret.txt\nEOF`],
    ['a redirect into the main checkout', () => `npm test > ${fx.main}/out.log`],
    ['a joined short option naming the main checkout', () => `cc -I${fx.main}/include x.c`],
    ['a path list naming the main checkout', () => `PYTHONPATH=lib:${fx.main}/lib pytest`],
    ['a joined -C', 'make -C../main'],
    ['repeated git -C, each from the last', 'git -C scripts -C ../../main status'],
    ['cd -P through a link', 'cd -P main-link && ls'],
    ['cd -P .. after a link, which the link is followed for first', 'cd -P scripts-link/.. && ls'],
    ['a hop back out of a link, counted from where the link stands', 'cd deep && cd ../..'],
    ['the same hop in a shell the command starts', "cd deep && bash -c 'cd ../..'"],
    ['a hop out of a link that cd -P follows first', 'cd a/b/up && cd -P ../..'],
    ['make -C out of a linked directory, which is counted from its target', 'cd a/b/up && make -C ../..'],
    ['a folded path that does not exist, which bash tries as written', 'cd a/b/up/../../main'],
    ['a hop after bash went to the path as written', 'cd a/b/up && cd ../scripts && cd ../..'],
    ['popd back out of a directory, then a hop', 'pushd scripts && popd && cd ..'],
    ['cd - back to the root, then a hop', 'cd scripts && cd - && cd ..'],
    ['a cd in a subshell, which moves nothing after it', '(cd scripts) && cd ..'],
    ['a cd in a piped group, which moves nothing after it', '{ cd scripts; ls; } | cat; cd ..'],
    ['a redirected group in a pipe, which moves nothing after it', '{ ls; cd scripts; } 2>&1 | cat; cd ..'],
    ['a redirected loop in a pipe', 'for f in a; do cd scripts; done 2>&1 | tee log; cd ..'],
    ['a loop at the end of a pipe', 'ls | for f in a; do cd scripts; done; cd ..'],
    ['a function body, which runs nothing where it is defined', 'f() { cd scripts; }; cd ..'],
    ['a function body after `function`', 'function f { cd scripts; }; cd ..'],
    ['a redirect after a group, into the main checkout', () => `{ ls; } > ${fx.main}/out.log`],
    ['a heredoc piped to a shell', "cat <<'EOF' | bash\ncd ../main\nEOF"],
    ['a tab-indented heredoc a shell runs', "if true; then\n\tbash <<-'EOF'\n\t\tcd ../main\n\tEOF\nfi"],
    ['a substitution in an unquoted heredoc', 'cat <<EOF\n$(cd ../main && ls)\nEOF'],
    ['backticks in an unquoted heredoc', 'cat <<EOF\n`cd ../main && ls`\nEOF'],
    ['a payload a heredoc in a substitution prints', `bash -c "$(cat <<'EOF'\ncd ../main\nEOF\n)"`],
    ['echo piped to a shell', "echo 'cd ../main' | bash"],
    ['printf piped to a shell', "printf 'ls\\ncd ../main\\n' | sh -s"],
    ['a path printf formats', "printf 'cd %s\\n' scripts ../../main | bash"],
    ['a payload printf formats', `bash -c "$(printf '100%% %s' '; cd ../main')"`],
    ['a substitution read by a redirect', 'while read -r f; do ls "$f"; done < <(cd ../main && ls)'],
    ['make -C joined to other short options', 'make -sC ../main'],
    ['make --directory', 'make --directory ../main'],
    ['pnpm --dir', 'pnpm --dir ../main test'],
    ['yarn --cwd=', 'yarn --cwd=../main test'],
    ['git -C after an option with an operand', 'git -c a.b=c --git-dir x -C ../main status'],
    ['each other launcher', 'nice -n 5 setsid ionice -c 2 bash -c "cd ../main"'],
    ['shell --rcfile with its operand', "bash --rcfile x -c 'cd ../main'"],
    ['an ANSI-C quoted payload', "bash -c $'cd ../main'"],
    ['pushd with no argument, which swaps back', 'pushd scripts && pushd && cd ..'],
    ['a joined python -c', () => `python3 -c"import os;os.chdir('${fx.main}')"`],
    ['node --eval=', () => `node --eval="process.chdir('${fx.main}')"`],
    ['node -p', () => `node -p "process.chdir('${fx.main}')"`],
    ['ruby -e after an option that ends in e', () => `ruby -rdate -e 'Dir.chdir("${fx.main}")'`],
    ['a link to a path in the main checkout that does not exist yet', () => `cat ${fx.wt}/dangling`],
    ['a newline escape in an ANSI-C payload', "bash -c $'npm ci\\ncd ../main'"],
    ['a tab escape in an ANSI-C payload', "bash -c $'cd\\t../main'"],
    ['a hex escape in a path', "cd $'..\\x2fmain'"],
    ['a hex escape in braces in a path', "cd $'..\\x{2f}main'"],
    ['an octal escape in a path', "cd $'..\\057main'"],
    ['a four-digit Unicode escape in a path', "cd $'..\\u002fmain'"],
    ['an eight-digit Unicode escape in a path', "cd $'..\\U0000002fmain'"],
    ['a control-character escape in an ANSI-C payload', "bash -c $'npm ci\\cJcd ../main'"],
    ['an ANSI-C text, which ends at a NUL', "cd $'../main\\0/../wt'"],
    ['an escaped absolute path in the main checkout', () => `cat $'\\x2f${fx.main.slice(1)}/secret.txt'`],
    ['a hex escape in text echo pipes to a shell', "echo 'cd ..\\x2fmain' | bash"],
    ['an octal escape in text echo pipes to a shell', "echo 'cd ..\\0057main' | sh"],
    ['echo text that ends at an escaped c', "echo 'cd ..\\c/wt' | bash"],
    ['echo text that bash prints past an escaped c', "echo 'ls \\c; cd ../main' | bash"],
    ['echo text whose escaped # bash prints as written', "echo 'true \\x23; cd ../main' | bash"],
    ['echo -E text, whose escapes are printed as written', "echo -E 'ls C:\\code; cd ../main' | bash"],
    ['echo text behind a --, which echo prints', "echo -- -e 'ls \\c; cd ../main' | bash"],
    ['echo -E -e text, where the last flag counts', "echo -E -e 'cd ..\\x2fmain' | bash"],
    ['echo -E text, whose escapes sh decodes', "echo -E 'true\\ncd ../main' | sh"],
    ['an octal escape without a leading 0, which sh decodes', "echo 'cd ..\\57main' | sh"],
    ['an octal escape without a leading 0, which echo -e prints as written', "echo -e 'true \\43; cd ..\\x2fmain' | bash"],
    ['a hex escape of a #, which sh prints as written', "echo 'true \\x23; cd ..\\57main' | sh"],
    ['echo text with an escaped NUL, which the shell drops', "echo -e 'cd ..\\0/main' | bash"],
    ['a doubled backslash after an escaped c', "bash -c $'true \\c\\\\\ncd ../main'"],
    ['the bytes of one character, escaped', "cd $'\\xc3\\xa9'"],
    ['a printf width taken from an operand', "printf '%*s' 2 'cd ../main' | bash"],
    ['a printf conversion with a length', "printf 'cd .%ls/main' . | bash"],
    ['a printf %b operand that ends at an escaped c', "printf '%b%s' 'cd ..\\c' /wt | bash"],
    ['a hex escape in a printf format', "printf 'cd ..\\x2fmain' | bash"],
    ['an octal escape in a printf format', "printf 'cd ..\\057main' | bash"],
    ['an escape in a printf %b operand', "printf '%b' 'cd ..\\057main' | bash"],
    ['env - ahead of an interpreter', "env - bash -c 'cd ../main'"],
    ['env - ahead of a tool', 'env - npm --prefix ../main test'],
    ['env - after another option', "env -u X - bash -c 'cd ../main'"],
    ['env - after --', "env -- - bash -c 'cd ../main'"],
    ['env - behind a launcher', "timeout 5 env - bash -c 'cd ../main'"],
    ['env - before a variable', "env - FOO=1 bash -c 'cd ../main'"],
    ["options after env -, which BSD's env reads", 'env - -C ../main npm test'],
    ['env with a variable no shell could set', "env a.b=1 bash -c 'cd ../main'"],
    ['env with a dash in the name of a variable', "env FOO-BAR=1 bash -c 'cd ../main'"],
    ["the operand of BSD env's -P", "env -P /usr/bin bash -c 'cd ../main'"],
    ["a second env -, which BSD's env reads", "env - -u X - bash -c 'cd ../main'"],
    ['env --chdir with its name shortened', 'env --chd=../main npm test'],
    ['another long option with its name shortened', "env --uns FOO bash -c 'cd ../main'"],
  ], LEAVES);

  passes([
    ['a relocation inside quoted prose', `echo 'note; bash -c "cd ../main"'`],
    ['a comment', 'npm test # then cd ../main'],
    ['a comment holding an apostrophe', "npm test # don't"],
    ['a cd kept across a pipeline later in the list', 'cd scripts && ls | cat && cd ..'],
    ['a multi-line script', 'cd scripts\nnpm test\ncd ..'],
    ['a heredoc whose body is not shell', "python3 - <<'EOF'\nprint(\"it's\")\nEOF"],
    ['git commit -C, which names a commit', 'git commit -C ../main'],
    ['a pass-through flag after --', 'npm run package -- --prefix=../main/'],
    ['arithmetic holding a shift', 'test $((1 << 2)) -eq 4 && (( 1 < 2 ))'],
    ['a parameter default holding quotes and braces', `echo "\${X:-it's}" \${Y:-'}'}`],
    ['an array', 'files=(a b) && ls "${files[@]}"'],
    ['redirects that name descriptors', 'npm test >/dev/null 2>&1'],
    ['redirects from and to a process substitution', 'while read -r f; do test -f "$f"; done < <(git ls-files) > >(tee log) 2> >(cat >&2)'],
    ['a redirected group whose cd stays in the pipe', '{ cd scripts; ls; } 2>&1 | cat; cd scripts'],
    ['a heredoc whose quoted delimiter keeps its text', "cat <<'EOF'\n$(cd ../main) `it's\nEOF"],
    ['a substitution inside a payload, whose text is not a script', `bash -c "test \\"$(echo "it's")\\" = x"`],
    ['a single-dash option behind npx', 'npx tsc -noEmitC ../x'],
    ['many groups side by side', '(ls); '.repeat(MAX_NESTING * 2)],
    ['a test expression', '[[ -f README.md && "$X" =~ ^(a|b)$ ]]'],
    ['cd link/.., which cd folds before it follows the link', 'cd scripts-link/.. && ls'],
    ['a hop out of a link, counted from where the link stands', 'cd a/b/up && cd ../../..'],
    ['cd -P out of a link, counted from its target', 'cd -P deep && cd ../../..'],
    ['popd with nothing pushed', 'popd; ls'],
    ['a bare cd, which goes home like cd ~', 'cd; ls'],
    ['escapes that name nothing in the main checkout', "bash -c $'cd scripts\\nls -l\\t\\x2e\\n'"],
    ['an escaped backslash, which starts no other escape', "echo $'\\\\ncd ../main'"],
    ['an escape bash does not know, which keeps its backslash', "cd $'..\\/main'"],
    ['echo -E text whose escape is no path', "echo -E 'cd ..\\x2fmain' | bash"],
    ['echo -e -E text, where the last flag counts', "echo -e -E 'cd ..\\x2fmain' | bash"],
    ['echo -e text that ends at an escaped c', "echo -e 'ls \\c; cd ../main' | bash"],
    ['a hex escape in braces, which echo does not know', "echo -e 'cd \\x{2e}./main' | bash"],
    ['escaped quotes, which echo -e leaves escaped', "echo -e 'cd \\\"../main\\\"' | bash"],
    ['an escape past the last character', "echo $'\\U00110000'"],
    ['a printf %s operand, whose escapes are not decoded', "printf 'echo %s' '\\ncd ../main' | bash"],
    ['a command that stays inside behind env -', 'env - npm test'],
    ['env - ahead of a relative path inside', "env - FOO=1 bash -c 'cd scripts && cd ..'"],
    ['a loop that leaves on a later turn, which step 0c says it does not see', 'cd a/b; for i in 1 2 3; do cd ..; done'],
    ['an empty command', ''],
  ]);

  halts([
    ['an unclosed single quote', "echo 'x"],
    ['an unclosed double quote', 'echo "x'],
    ['an unclosed ANSI-C quote', "echo $'x"],
    ['an unclosed backtick', 'echo `x'],
    ['an unclosed substitution', 'echo $(ls'],
    ['an unclosed parameter expansion', 'echo ${x'],
    ['an unclosed arithmetic expansion', 'echo $(((1)'],
    ['an unclosed subshell', '(ls'],
    ['an if with no fi', 'if true; then ls'],
    ['a stray closing parenthesis', 'ls )'],
    ['a redirect with no target', 'ls >'],
    ['a value the plan leaves to fill in', 'S=<commit sha>; git show $S'],
    ['payloads that read each other again', () => {
      let cmd = 'ls';
      for (let i = 0; i < 24; i++) cmd = `cat <<E${i} | bash\n$(${cmd}\n)\nE${i}`;
      return cmd;
    }],
  ], /^cannot be read as shell: /);

  test('a worktree inside the main checkout may name its own paths, and no other path there', () => {
    const nested = { worktree: fx.wt, main: fx.tmp };
    assert.equal(scanCommand(`cat ${fx.wt}/README.md && cd ${fx.wt}/scripts`, nested), null);
    assert.match(String(scanCommand(`cat ${fx.main}/secret.txt`, nested)), LEAVES);
    assert.match(String(scanCommand('cd ..', nested)), LEAVES);
  });

  test('a command the check fails on is refused, not passed', () => {
    assert.match(String(scanCommand('ls', null)), /^cannot be checked: /);
  });

  test('a chain of links that does not end is refused', () => {
    assert.match(String(scanCommand('cd loop', roots())), /^cannot be read as shell: .*chain of links/);
  });

  test('property: a cd is judged by where its path lands (#6153)', () => {
    const segment = fc.constantFrom('a', 'scripts', '..', '.', '', 'c d', 'x*', '...', 'wt', 'main');
    fc.assert(fc.property(fc.array(segment, { maxLength: 8 }), (segments) => {
      const target = `./${segments.join('/')}`;
      const landing = path.posix.join(fx.wt, target).replace(/\/$/, '');
      const inside = landing === fx.wt || landing.startsWith(`${fx.wt}/`);
      assert.equal(scanCommand(`cd "${target}"`, roots()) === null, inside, target);
    }));
  });

  test('property: a path is judged alike however its characters are written', () => {
    const byte = (c, base, width) => c.charCodeAt(0).toString(base).padStart(width, '0');
    const spellings = [
      (c) => c,
      (c) => `\\x${byte(c, 16, 2)}`,
      (c) => `\\${byte(c, 8, 3)}`,
      (c) => `\\u${byte(c, 16, 4)}`,
      (c) => `\\U${byte(c, 16, 8)}`,
    ];
    const target = fc.constantFrom('scripts', './a/b', '../wt/scripts', '../main', 'scripts/../..', '/srv/other');
    fc.assert(fc.property(target, fc.array(fc.constantFrom(...spellings), { minLength: 13, maxLength: 13 }), (plain, spell) => {
      const spelled = [...plain].map((c, i) => spell[i](c)).join('');
      const verdict = (command) => scanCommand(command, roots()) === null;
      const expected = verdict(`cd ${plain}`);
      for (const command of [`cd $'${spelled}'`, `printf 'cd ${spelled}' | bash`]) assert.equal(verdict(command), expected, command);
    }));
  });

  describe('each limit, one below it, at it and one above it', () => {
    const TOO_DEEP = /^cannot be read as shell: nested more than 64 deep/;
    const TOO_LONG = /^cannot be read as shell: a path of over 32768 characters/;
    const TOO_MUCH = /^cannot be read as shell: its payloads add up to over 33554432 characters/;
    const ENDLESS = /^cannot be read as shell: .* is a chain of links that does not end/;
    // Each text read costs its length and 64 more, so many short payloads add up too.
    const PER_TEXT = 64;
    const chain = (n) => {
      const dir = fs.mkdtempSync(path.join(fx.wt, 'chain-'));
      for (let i = 0; i < n; i++) fs.symlinkSync(path.join(dir, i + 1 === n ? 'end' : `l${i + 1}`), path.join(dir, `l${i}`));
      return `cat ${dir}/l0`;
    };
    for (const [label, limit, command, re] of [
      ['nested groups', MAX_NESTING, (n) => `${'( '.repeat(n)}ls${' )'.repeat(n)}`, TOO_DEEP],
      ['nested substitutions', MAX_NESTING, (n) => `echo ${'$( echo '.repeat(n)}${' )'.repeat(n)}`, TOO_DEEP],
      ['nested payloads', MAX_NESTING, (n) => `${'eval '.repeat(n)}ls`, TOO_DEEP],
      ['the length of a path', PATH_MAX_CHARS, (n) => `cat /${'a/'.repeat(n).slice(0, n - 1)}`, TOO_LONG],
      ['the text read', READ_MAX_CHARS - PER_TEXT, (n) => `#${'x'.repeat(n - 1)}`, TOO_MUCH],
      ['links to a path that does not exist', 40, chain, ENDLESS],
    ]) {
      test(`[boundary] ${label}`, () => {
        assert.equal(scanCommand(command(limit - 1), roots()), null, 'one below the limit');
        assert.equal(scanCommand(command(limit), roots()), null, 'at the limit');
        assert.match(String(scanCommand(command(limit + 1), roots())), re, 'one above the limit');
      });
    }
  });

  test('[boundary] the text printf writes is refused above the limit before it is read', () => {
    const piped = (n) => scanCommand(`printf '${'x'.repeat(1022)}%s' ${'ab '.repeat(n)}| bash`, roots());
    const limit = READ_MAX_CHARS / 1024;
    assert.match(String(piped(limit)), /: its payloads add up to over 33554432 characters/, 'at the limit');
    assert.match(String(piped(limit + 1)), /: printf writes over 33554432 characters/, 'one above the limit');
  });

  passes([
    ['a long run of words', 'a '.repeat(5000)],
    ['a long run of quoted words', '"a" '.repeat(5000)],
    ['a long run of quotes', "'/".repeat(5000)],
    ['a long run of backticks', '`a` '.repeat(5000)],
    ['a long run of assignments', 'x=/a:'.repeat(5000)],
    ['a long run of launchers', 'env '.repeat(5000)],
    ['a long run of short options', '-C'.repeat(5000)],
    ['a long pipeline', 'a|'.repeat(5000)],
    ['a long run of escapes', '\\'.repeat(5000)],
  ]);

  halts([
    ['a long run of open groups', '(('.repeat(5000)],
    ['a long run of open arithmetic', '$(('.repeat(5000)],
  ], /^cannot be read as shell: nested more than 64 deep/);
});

describe('#6216: Windows paths, in the spelling Git Bash uses and with a drive letter', { skip: !WINDOWS && 'the rows name Windows paths' }, () => {
  const drive = (p) => p.split(path.sep).join('/');
  const gitBash = (p) => drive(p).replace(/^([A-Za-z]):/, (_, letter) => `/${letter.toLowerCase()}`);
  const upper = (p) => gitBash(p).toUpperCase();
  const otherDrive = (p) => drive(p).replace(/^[A-Za-z]/, (letter) => (letter.toUpperCase() === 'Q' ? 'R' : 'Q'));

  halts([
    ['a cd to /c/<main>', () => `cd '${gitBash(fx.main)}' && ls`],
    ['a file argument under /c/<main>', () => `cat '${gitBash(fx.main)}/secret.txt'`],
    ['a cd to /c/<main> in another letter case', () => `cd '${upper(fx.main)}' && ls`],
    ['a file argument under /c/<main> in another letter case', () => `cat '${upper(fx.main)}/SECRET.TXT'`],
    ['a cd to C:/<main>', () => `cd '${drive(fx.main)}' && ls`],
    ['a file argument with backslashes', () => `cat '${fx.main}\\secret.txt'`],
    ['npm --prefix /c/<main>', () => `npm --prefix '${gitBash(fx.main)}' test`],
    ['a `:` list naming /c/<main>', () => `PYTHONPATH='lib:${gitBash(fx.main)}/lib' pytest`],
    ['the same behind an entry that ends in one letter', () => `PYTHONPATH='src/a:lib-x:${gitBash(fx.main)}/lib' pytest`],
    ['a `:` list naming C:/<main> behind an entry of one letter', () => `PYTHONPATH='l:${drive(fx.main)}/lib' pytest`],
    ['a `:` list naming /c/<main> behind an entry of one letter', () => `PYTHONPATH='a:${gitBash(fx.main)}/lib' pytest`],
    ['the same with entries ahead of it and behind it', () => `PYTHONPATH='lib:a:${gitBash(fx.main)}/lib:b' pytest`],
    ['the same behind two entries of one letter, one a path', () => `PYTHONPATH='a:/b:${gitBash(fx.main)}/lib' pytest`],
    ['the same in a `;` list', () => `PYTHONPATH='lib;a:${gitBash(fx.main)}/lib' pytest`],
    ['the same with three slashes ahead of the drive', () => `PYTHONPATH='a://${gitBash(fx.main)}/lib' pytest`],
    ['a `;` list naming C:/<main>', () => `PYTHONPATH='lib;${drive(fx.main)}/lib' pytest`],
    ['a file URL of C:/<main>', () => `curl 'file:///${drive(fx.main)}/secret.txt'`],
    ['/c/<main> with more slashes ahead of it', () => `cat '//${gitBash(fx.main)}/secret.txt'`],
    ['the long form of C:\\<main>', () => `cat '\\\\?\\${fx.main}\\secret.txt'`],
    ['a relative hop out of the worktree', 'cd ../main && ls'],
    ['a cd to a network share', 'cd //gsd-test.invalid/share && ls'],
  ], LEAVES);

  passes([
    ['a cd to /c/<worktree>', () => `cd '${gitBash(fx.wt)}/scripts' && ls`],
    ['a file argument under /c/<worktree>', () => `cat '${gitBash(fx.wt)}/README.md'`],
    ['a cd to /c/<worktree> in another letter case', () => `cd '${upper(fx.wt)}/SCRIPTS' && ls`],
    ['a cd to C:/<worktree>', () => `cd '${drive(fx.wt)}/scripts' && ls`],
    ['a list naming the worktree only', () => `PYTHONPATH='${gitBash(fx.wt)}/lib:${drive(fx.wt)}/scripts' pytest`],
    ['a file argument outside both checkouts', "cat '/c/srv/other/plain'"],
    ['a list naming /c/<worktree> behind an entry of one letter', () => `PYTHONPATH='a:${gitBash(fx.wt)}/lib' pytest`],
    ['a list naming a path outside both checkouts behind an entry of one letter', "PYTHONPATH='a:/c/srv/other/lib' pytest"],
    ['a path under a directory of one letter', "cat 'C:/c/srv/other/plain'"],
    ['a path of the same name on another drive', () => `PYTHONPATH='${otherDrive(fx.main)}/lib' pytest`],
    ['the same behind a short and a long option', () => `cc '-L${otherDrive(fx.main)}/lib' '--out=${otherDrive(fx.main)}/lib' x.c`],
  ]);

  test('looks up no path of a network share, which a URL leaves behind its `:`', (t) => {
    const looked = [];
    const { native } = fs.realpathSync;
    t.mock.method(fs.realpathSync, 'native', (p) => { looked.push(String(p)); return native(p); });
    for (const command of [
      'curl https://gsd-test.invalid/share/file', 'BASE_URL=https://gsd-test.invalid/share/x npm test',
      'cat //gsd-test.invalid/share/x', "cat '\\\\?\\UNC\\gsd-test.invalid\\share\\x'", "node -e 'fetch(\"//gsd-test.invalid/share/x\")'",
    ]) assert.equal(scanCommand(command, roots()), null, command);
    for (const flag of ['', '-P ']) assert.match(String(scanCommand(`cd ${flag}//gsd-test.invalid/share && ls`, roots())), LEAVES);
    scanCommand('ls && cd scripts', roots());
    assert.ok(looked.length > 0, 'the lookups are seen');
    assert.deepEqual(looked.filter((p) => p.toLowerCase().includes('gsd-test.invalid')), []);
  });

  test('judges the checkouts’ own shares, in any letter case', (t) => {
    const [main, worktree] = ['\\\\gsd-test.invalid\\m\\main', '\\\\gsd-test.invalid\\w\\wt'];
    // The network answers from here, in any letter case as a share does: a link in the worktree to the main checkout, and nothing else.
    const link = `${worktree}\\link`.toLowerCase();
    t.mock.method(fs.realpathSync, 'native', (p) => {
      if (path.normalize(p).toLowerCase() === link) return main;
      throw new Error('ENOENT');
    });
    t.mock.method(fs, 'readlinkSync', () => { throw new Error('ENOENT'); });
    const judged = (command) => scanCommand(command, { main, worktree });
    for (const host of ['//gsd-test.invalid', '//GSD-TEST.INVALID', '\\\\?\\UNC\\gsd-test.invalid', '\\\\?\\UNC\\GSD-TEST.INVALID']) {
      assert.match(String(judged(`cat '${host}/m/main/x'`)), LEAVES, host);
      assert.match(String(judged(`cat '${host}/M/MAIN/x'`)), LEAVES, host);
      assert.match(String(judged(`cd '${host}/w/wt/link' && ls`)), LEAVES, host);
      assert.match(String(judged(`cd '${host}/W/WT/LINK' && ls`)), LEAVES, host);
      assert.equal(judged(`cd '${host}/w/wt/scripts' && ls`), null, host);
      assert.equal(judged(`cat '${host}/other/main/x'`), null, host);
    }
  });
});

describe('#4785: the boundary section’s interpreter lists say what the guard does', POSIX_ONLY, () => {
  const reference = fs.readFileSync(REFERENCE, 'utf8');
  const names = (from, to) => {
    const start = reference.indexOf(from);
    const end = reference.indexOf(to, start);
    assert.ok(start !== -1 && end > start, `the boundary section no longer holds ${from} … ${to}`);
    return reference.slice(start, end).split('`').filter((_, i) => i % 2 === 1);
  };
  const run = (name) => scanCommand(name === 'eval' ? `eval "cd ${fx.main} && ls"` : `${name} -c "cd ${fx.main} && ls"`, roots());

  test('each name listed as recognized halts, by bare word and by absolute path', () => {
    const listed = names('Recognized interpreters:', 'Not recognized:');
    assert.deepEqual(listed, ['sh', 'bash', 'zsh', 'dash', 'ksh', 'python3', 'python', 'node', 'perl', 'ruby', 'eval']);
    for (const name of listed) {
      assert.match(String(run(name)), LEAVES, name);
      if (name !== 'eval') assert.match(String(run(`/usr/bin/${name}`)), LEAVES, `/usr/bin/${name}`);
    }
  });

  test('each name listed as not recognized passes', () => {
    const listed = names('Not recognized:', '\n- ');
    assert.deepEqual(listed, ['awk', 'php']);
    for (const name of listed) assert.equal(run(name), null, name);
  });
});

describe('#6216: query executor.automated', () => {
  const plan = (t, body) => {
    const file = path.join(fx.tmp, `${t.name.replace(/\W+/g, '-').slice(0, 60)}-PLAN.md`);
    fs.writeFileSync(file, body);
    return file;
  };
  const task = (name, command) => `<task type="auto">\n<name>${name}</name>\n<verify>\n<automated>${command}</automated>\n</verify>\n</task>\n`;
  const verb = (file, cwd = fx.wt) => runGsdTools(['query', 'executor.automated', '--plan-file', file], cwd);
  const posix = (p) => p.split(path.sep).join('/');

  test('passes a plan whose commands stay inside, and lists them', (t) => {
    const r = verb(plan(t, task('One', 'npm test') + task('Two', 'cd scripts &amp;&amp; cd ..') + task('Three', 'MISSING — Wave 0 doesn\'t have it')));
    assert.equal(r.success, true, r.error);
    const out = JSON.parse(r.output);
    assert.equal(out.ok, true);
    assert.equal(out.worktree_root, fx.wt);
    assert.equal(out.main_checkout, fx.main);
    assert.deepEqual(out.commands.map((c) => [c.task, c.command, c.ok]), [
      ['One', 'npm test', true], ['Two', 'cd scripts &amp;&amp; cd ..', true], ['Three', 'MISSING — Wave 0 doesn\'t have it', true],
    ]);
  });

  test('exits 42 naming each refused command, whichever directory of the worktree it runs in', (t) => {
    const file = plan(t, task('One', 'npm test') + task('Two', `cd '${posix(fx.main)}' && ls`) + task('Three', 'cd ../main &amp;&amp; ls'));
    for (const cwd of [fx.wt, path.join(fx.wt, 'scripts')]) {
      const r = verb(file, cwd);
      assert.equal(r.exitCode, GUARD_EXIT_CODE, r.error);
      const lines = r.error.split('\n').filter((l) => l.startsWith('FATAL:'));
      assert.equal(lines.length, 2, r.error);
      assert.match(lines[0], /^FATAL: <automated> command relocates to .* outside the worktree .*Task: Two\. Command: "cd /);
      assert.match(lines[1], /Task: Three\./);
      assert.match(r.error, /do not rewrite one in place \(#3050\)/);
      assert.deepEqual(JSON.parse(r.output).commands.map((c) => c.ok), [true, false, false]);
    }
  });

  test('reads a command through its entities and code fence, and leaves prose that mentions the tag', (t) => {
    const fenced = "```bash\n# see `x`: it's (a) case\nnpm test\n```";
    const quoted = 'test &quot;$(ls | wc -l)&quot; -gt 1 &amp;&amp; echo &apos;a;b&apos; 2&gt;&amp;1 &lt;README.md';
    const r = verb(plan(t, `Every <automated> block, or \`<verify><automated>\`, is one command.\n${task('One', fenced)}${task('Two', quoted)}`));
    assert.equal(r.success, true, r.error);
    assert.deepEqual(JSON.parse(r.output).commands.map((c) => c.ok), [true, true]);
  });

  test('takes a plan path relative to the directory it runs in, and passes a plan with no command', () => {
    fs.writeFileSync(path.join(fx.wt, '01-PLAN.md'), '# nothing\n');
    const out = JSON.parse(verb('01-PLAN.md').output);
    assert.deepEqual([out.ok, out.commands, out.plan_file], [true, [], path.join(fx.wt, '01-PLAN.md')]);
  });

  const UNREAD = /holds an <automated> tag whose command cannot be read/;
  for (const [label, file, re] of [
    ['a missing plan', () => path.join(fx.tmp, 'nope.md'), /cannot read the plan .*ENOENT/],
    ['a plan that is a directory', () => fx.wt, /cannot read the plan .*not a regular file/],
    ['a plan over the size limit', (t) => plan(t, 'x'.repeat(PLAN_MAX_BYTES + 1)), /cannot read the plan .*exceeds the maximum of 8388608 bytes/],
    ['a verify block with an unclosed command', (t) => plan(t, '<task><verify><automated>cd ../main</verify></task>'), UNREAD],
    ['an unclosed command in an unclosed verify block', (t) => plan(t, '<task>\n<verify>\n  <automated>cd ../main\n</task>'), UNREAD],
    ['an unclosed command outside a verify block', (t) => plan(t, '<task><automated>cd ../main</task>'), UNREAD],
    ['an unclosed command after a stray closing tag', (t) => plan(t, '<verify><automated>ls</automated></automated><automated>cd ../main</verify>'), UNREAD],
    ['an unclosed command after other tags on its line', (t) => plan(t, '<task><name>A</name> <automated>cd ../main</task>'), UNREAD],
    ['an unclosed command in a list item', (t) => plan(t, '- <automated>cd ../main\n'), UNREAD],
    ['a command that holds a task tag', (t) => plan(t, task('One', "grep -c '<task>' x && cd ../main")), UNREAD],
    ['a tag in capitals', (t) => plan(t, '<verify><Automated>cd ../main</Automated></verify>'), UNREAD],
    ['a plan that is not UTF-8 text', (t) => plan(t, Buffer.from(task('One', 'cd ../main'), 'utf16le')), /cannot read the plan .*not UTF-8 text/],
    ['a MISSING note with a command under it', (t) => plan(t, task('One', 'MISSING — write it, then run:\ncd ../main')), /relocates to \.\.\/main/],
    ['a command behind a numeric entity', (t) => plan(t, task('One', 'grep -q &#39;x&#x27; f &amp;&amp; cd ../main')), /relocates to \.\.\/main/],
  ]) {
    test(`exits 42 on ${label}`, (t) => {
      const r = verb(file(t));
      assert.equal(r.exitCode, GUARD_EXIT_CODE);
      assert.match(r.error, re);
      const out = JSON.parse(r.output);
      assert.equal(out.ok, false);
      // The plan is at fault only when one of its commands was refused.
      assert.equal(/report the plan defect/.test(r.error), out.commands.some((c) => !c.ok));
    });
  }

  test('[boundary] reads a plan one byte below the size limit, and one at it', (t) => {
    const body = task('One', 'npm test');
    for (const size of [PLAN_MAX_BYTES - 1, PLAN_MAX_BYTES]) {
      const r = verb(plan(t, body + ' '.repeat(size - body.length)));
      assert.equal(r.success, true, `${size} bytes: ${r.error}`);
      assert.deepEqual(JSON.parse(r.output).commands.map((c) => c.ok), [true]);
    }
  });

  test('refuses a plan that is a pipe without waiting for a writer', { skip: WINDOWS && 'Windows has no mkfifo' }, () => {
    const fifo = path.join(fx.tmp, 'pipe-PLAN.md');
    assert.equal(runNode(['-e', "require('node:child_process').execFileSync('mkfifo', [process.argv[1]])", fifo]).exitCode, 0);
    const r = verb(fifo);
    assert.equal(r.exitCode, GUARD_EXIT_CODE, r.error);
    assert.match(r.error, /cannot read the plan .*not a regular file/);
  });

  test('exits 42 outside a worktree, where the layout cannot be read, and on more commands than the extractor walks', (t) => {
    const file = plan(t, task('One', 'npm test'));
    assert.match(verb(file, fx.tmp).error, /the worktree of .* could not be read/);
    const call = (planFile, deps) => {
      const lines = [];
      const spy = { ...deps, writeDiagnostic: (s) => lines.push(s) };
      let code = 0;
      try {
        t.mock.method(process.stdout, 'write', () => true);
        cmdExecutorAutomated(fx.wt, planFile, false, spy);
      } catch (err) {
        if (!(err instanceof ExitError)) throw err;
        code = err.code;
      } finally {
        t.mock.restoreAll();
      }
      return { code, text: lines.join('') };
    };
    const noLayout = call(file, {
      execGit: (args) => args.includes('--git-common-dir')
        ? { exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true }
        : { exitCode: 0, stdout: fx.wt, stderr: '', signal: null, error: null, timedOut: false },
    });
    assert.equal(noLayout.code, GUARD_EXIT_CODE);
    assert.match(noLayout.text, /the git layout of .* could not be read: .*timed out/);
    const threw = call(file, { execGit: () => { throw new Error('no git'); } });
    assert.equal(threw.code, GUARD_EXIT_CODE);
    t.mock.method(grounding, 'extractAutomatedCommands', () => { throw new Error('unexpected'); });
    const failed = call(file);
    assert.equal(failed.code, GUARD_EXIT_CODE);
    assert.match(failed.text, /the check could not run: unexpected/);
    const plans = (n) => call(plan(t, '<automated>ls</automated>'.repeat(n)));
    for (const n of [grounding.MAX_BLOCK_WALK - 1, grounding.MAX_BLOCK_WALK]) assert.deepEqual(plans(n), { code: 0, text: '' }, `${n} commands`);
    const many = plans(grounding.MAX_BLOCK_WALK + 1);
    assert.equal(many.code, GUARD_EXIT_CODE);
    assert.match(many.text, /more than 20000 <automated> commands/);
  });

  test('refuses a missing or empty --plan-file as a usage error', () => {
    for (const args of [[], ['--plan-file'], ['--plan-file', '']]) {
      const r = runGsdTools(['query', 'executor.automated', ...args], fx.wt);
      assert.equal(r.success, false);
      assert.notEqual(r.exitCode, GUARD_EXIT_CODE);
      assert.match(r.error, /--plan-file/);
    }
  });

  test('reads and writes nothing else: the worktree and the plan are unchanged, and no command runs', (t) => {
    const file = plan(t, task('One', 'touch ran.txt'));
    const before = [fs.readFileSync(file, 'utf8'), fs.readdirSync(fx.wt).sort()];
    assert.equal(verb(file).success, true);
    assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readdirSync(fx.wt).sort()], before);
  });
});
